/**
 * Session routing (ROUTING=session, README §3.6): one Feishu topic = one Orca
 * chat session.
 *
 * A message in a BOUND conversation goes straight into its Orca chat:
 *
 *   emoji ack + "正在回复…" card (the same instant surfaces as the webhook path)
 *   → orca agent send <sessionId> <text>          (no caller identity needed)
 *   → poll orca agent read <sessionId> --limit 100 (no cursor: diffSessionEntries
 *     dedupes incrementally, only this turn's entries are rendered; when the
 *     window no longer aligns, realignAccept anchors on the sent user echo /
 *     the previous window's turn tail / front-anchored history runs — never on
 *     content-key membership, which collides across history and turn)
 *   → orca agent wait <request-id>                (the turn's end is authoritative)
 *   → card final done/failed + reaction settle    (like the run mirror's end)
 *
 * An UNBOUND conversation gets a prompt card (选一条已有会话 / 新建一条) —
 * never a silent reuse of the old shared conversation. Creating a chat is the
 * automation run's job (chats-panel.ts's new_session button), because the
 * launchd bridge has no Orca caller identity.
 *
 * Turns in the same session are serialized (a FIFO per session id): agent send
 * would queue them anyway, and two streamers on one chat would double-render.
 * The stop button still wins: the streamer sees the card finalized externally
 * and stands down without touching it.
 */
import type { CardFinalStatus } from "./card.ts";
import type { CardService } from "./card-kit.ts";
import { buildUnboundCard } from "./chats-card.ts";
import {
  diffSessionEntries,
  entryKey,
  readAgentSession,
  refreshToolStates,
  sendAgentMessage,
  waitAgentTurn,
  MAX_READ_LIMIT,
  type AgentWaitResult,
  type SessionEntry,
} from "./orca-session.ts";
import { OrcaCliError, type OrcaRunner } from "./orca-cli.ts";
import type { MentionPayload } from "./payload.ts";
import { renderMirrorBody, type MirrorStep } from "./run-mirror.ts";
import { bindingKeyFor, type SessionBindingStore } from "./session-bindings.ts";

/** Default poll interval: one read + render pass every 1.5s (same as mirror). */
export const DEFAULT_SESSION_POLL_MS = 1_500;
/** Hard cap for one turn; afterwards the card is finalized from what was read. */
export const DEFAULT_SESSION_TURN_TIMEOUT_MS = 30 * 60_000;
/** One `agent wait` chunk; timed_out just loops again until the deadline. */
const WAIT_CHUNK_SECONDS = 10;
/** Bounded turn transcript; the card only shows the tail anyway. */
const MAX_TURN_ENTRIES = 300;
/** Newest tool steps rendered while working (same default as the mirror). */
const DEFAULT_SESSION_MAX_STEPS = 12;

/**
 * The routing decision, pure so tests can assert it: session mode routes
 * ordinary mentions into their bound chat; the synthetic /new (rotate) and
 * 新建一条 (new_session) payloads ALWAYS take the webhook path — only the
 * automation run has the Orca identity to create chats. Webhook mode (the
 * default) routes nothing, so the existing automation keeps working.
 */
export function routesToSession(
  routing: "webhook" | "session",
  payload: { rotate?: true; new_session?: true },
): boolean {
  return routing === "session" && !payload.rotate && !payload.new_session;
}

/**
 * The plain text `agent send` delivers: the webhook payload's structured
 * fields (sender, quote, attachments) folded into one readable message, so
 * the session agent sees what the webhook run would have seen.
 */
export function buildSessionText(payload: MentionPayload): string {
  const lines = [
    `[飞书${payload.chat_type === "p2p" ? "私聊" : "群聊"}] ${payload.sender_name}（${payload.sender_open_id}）:`,
    payload.text || "（这条消息没有文字，见引用/附件）",
  ];
  if (payload.quote) lines.push("", `引用：${payload.quote}`);
  if (payload.attachments?.length) {
    lines.push("", "附件（已下载到本机）：");
    for (const attachment of payload.attachments) {
      lines.push(`- ${attachment.kind} ${attachment.name}: ${attachment.path}`);
    }
  }
  return lines.join("\n");
}

export type SessionRouterDeps = {
  run: OrcaRunner;
  bindings: SessionBindingStore;
  cards: CardService;
  /** The same pre-created streaming card the webhook path uses. */
  createCard: (input: { chatId: string; replyToMessageId: string }) => Promise<{ cardId: string; messageId?: string }>;
  replyCard: (messageId: string, card: object) => Promise<unknown>;
  replyText: (messageId: string, text: string) => Promise<unknown>;
  /** Instant emoji ack (fire and forget) and the end-of-turn settle. */
  ack?: (messageId: string) => void;
  settle?: (messageId: string, outcome: "done" | "failed") => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  pollMs?: number;
  turnTimeoutMs?: number;
  maxSteps?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export function createSessionRouter(deps: SessionRouterDeps) {
  const streams = new Set<SessionTurnStream>();
  const queues = new Map<string, Promise<void>>();

  /** Serialize turns per session; a failed turn never blocks the next one. */
  function enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
    const prev = queues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const guarded = next.catch(() => {});
    queues.set(sessionId, guarded);
    void guarded.then(() => {
      if (queues.get(sessionId) === guarded) queues.delete(sessionId);
    });
    return next;
  }

  async function runTurn(payload: MentionPayload, sessionId: string, key: string): Promise<void> {
    deps.ack?.(payload.message_id);
    let cardId: string;
    try {
      const card = await deps.createCard({ chatId: payload.chat_id, replyToMessageId: payload.message_id });
      cardId = card.cardId;
    } catch (error) {
      // Without the card there is no streaming surface; say so in the thread.
      deps.log("bridge.session_card_failed", { sessionId, error: errorMessage(error) });
      await deps.replyText(payload.message_id, `❌ 回复卡片创建失败：${errorMessage(error)}`).catch(() => {});
      return;
    }
    const stream = new SessionTurnStream({
      run: deps.run,
      sessionId,
      text: buildSessionText(payload),
      cardId,
      messageId: payload.message_id,
      cards: deps.cards,
      log: deps.log,
      pollMs: deps.pollMs ?? DEFAULT_SESSION_POLL_MS,
      turnTimeoutMs: deps.turnTimeoutMs ?? DEFAULT_SESSION_TURN_TIMEOUT_MS,
      maxSteps: deps.maxSteps ?? DEFAULT_SESSION_MAX_STEPS,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      onFinal: (outcome) => deps.settle?.(payload.message_id, outcome),
    });
    streams.add(stream);
    deps.log("bridge.session_turn_started", { key, sessionId, cardId, messageId: payload.message_id });
    try {
      await stream.start();
    } catch (error) {
      deps.log("bridge.session_turn_error", { sessionId, cardId, error: errorMessage(error) });
    } finally {
      streams.delete(stream);
    }
  }

  return {
    /**
     * Route one mention payload. Bound → a session turn (queued per session);
     * unbound → the prompt card. Never throws: failures are logged and answered.
     */
    async route(payload: MentionPayload): Promise<void> {
      const key = bindingKeyFor({
        chatId: payload.chat_id,
        chatType: payload.chat_type,
        rootId: payload.root_id,
        messageId: payload.message_id,
      });
      const binding = deps.bindings.get(key);
      if (!binding) {
        deps.log("bridge.session_unbound_prompt", { key, chatId: payload.chat_id, messageId: payload.message_id });
        try {
          await deps.replyCard(payload.message_id, buildUnboundCard({ key }));
        } catch (error) {
          deps.log("bridge.session_unbound_prompt_failed", { key, error: errorMessage(error) });
          await deps.replyText(payload.message_id, "本话题尚未绑定 Orca 会话。发 /chats 选一条接入。").catch(() => {});
        }
        return;
      }
      await enqueue(binding.sessionId, () => runTurn(payload, binding.sessionId, key));
    },

    /** Bridge shutdown: stop polling; the cards are left as they are. */
    stopAll(): void {
      for (const stream of streams) stream.stop();
    },

    get activeTurns(): number {
      return streams.size;
    },
  };
}

export type SessionRouter = ReturnType<typeof createSessionRouter>;

// ---------------------------------------------------------------------------
// One turn: send → poll/read/diff/render → wait → final
// ---------------------------------------------------------------------------

type TurnStreamOptions = {
  run: OrcaRunner;
  sessionId: string;
  text: string;
  cardId: string;
  messageId: string;
  cards: CardService;
  log: (event: string, data?: Record<string, unknown>) => void;
  pollMs: number;
  turnTimeoutMs: number;
  maxSteps: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onFinal?: (outcome: "done" | "failed") => void;
};

export class SessionTurnStream {
  private readonly options: TurnStreamOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private stopped = false;
  /** The previous poll's raw window (the baseline before the send). */
  private lastRead: SessionEntry[] = [];
  private lastState: string | undefined;
  /** Only this turn's entries — old history is never rendered. */
  private turnEntries: SessionEntry[] = [];
  /** The pre-send window, kept as a SEQUENCE: positional proof, not key membership. */
  private baseline: SessionEntry[] = [];
  private baselineEstablished = false;
  /** A rewritten window left nothing provably this turn's: end honestly. */
  private unalignable = false;
  /** Stand the waiter down early (unalignable) without faking a shutdown. */
  private endEarly = false;

  constructor(options: TurnStreamOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    options.cards.claimMirror(options.cardId);
  }

  stop(): void {
    this.stopped = true;
  }

  /** Run the whole turn. Never throws: every failure ends in a final card. */
  async start(): Promise<void> {
    const { run, sessionId, cardId } = this.options;
    try {
      // Baseline BEFORE the send: everything already in the chat is history.
      // One retry — and if neither read lands, do NOT send: without a baseline
      // the first poll would treat the whole window as fresh and replay old
      // answers into the card (and into the final "done" text).
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const baseline = await readAgentSession(run, sessionId, { limit: MAX_READ_LIMIT });
          this.lastRead = baseline.entries;
          this.lastState = baseline.state;
          this.baseline = baseline.entries;
          this.baselineEstablished = true;
          break;
        } catch (error) {
          this.log("bridge.session_baseline_failed", { attempt, error: errorMessage(error) });
        }
      }
      if (!this.baselineEstablished) {
        await this.finish("failed", "无法读取会话基线（agent read 两次失败），消息未发送；请稍后重试");
        return;
      }

      let requestId: string;
      try {
        const sent = await sendAgentMessage(run, sessionId, this.options.text);
        requestId = sent.requestId;
        this.log("bridge.session_sent", { requestId });
      } catch (error) {
        const hint = error instanceof OrcaCliError && error.cliCode === "agent_unknown"
          ? "（会话不存在或已关闭：用 /chats 重新接入）"
          : "";
        await this.finish("failed", `发送失败：${errorMessage(error)}${hint}`);
        return;
      }

      const deadline = this.now() + this.options.turnTimeoutMs;
      let waitOutcome: AgentWaitResult | undefined;
      // The wait loop runs beside the render loop; `done` (or a refusal) ends
      // the turn, `timed_out` just waits again until the deadline.
      const waiter = (async () => {
        while (!this.stopped && !this.endEarly && this.now() < deadline) {
          try {
            const result = await waitAgentTurn(run, requestId, { timeoutSeconds: WAIT_CHUNK_SECONDS });
            if (result.status !== "timed_out") {
              waitOutcome = result;
              return;
            }
          } catch (error) {
            waitOutcome = { status: "unproven", reason: errorMessage(error) };
            return;
          }
          // A wait that returns instantly (queued, or a fast CLI) must not
          // busy-spin the microtask queue: breathe between chunks.
          await this.sleep(this.options.pollMs);
        }
        waitOutcome ??= { status: "timed_out", reason: "turn deadline reached" };
      })();

      while (!this.stopped) {
        if (!this.cardRunning()) {
          this.stopped = true; // let the waiter stand down too
          return; // stop button / external final wins
        }
        await this.pollOnce();
        if (waitOutcome || this.unalignable || this.now() >= deadline) break;
        await this.sleep(this.options.pollMs);
      }
      await waiter;
      if (this.stopped || !this.cardRunning()) {
        this.stopped = true;
        return;
      }

      // One last read so the final assistant text is in before the card freezes
      // (skipped when unalignable: the window was rewritten, reading it again
      // cannot prove anything new).
      if (!this.unalignable) await this.pollOnce();
      const { status, reason } = this.decideEnd(waitOutcome);
      await this.finish(status, reason);
    } finally {
      this.options.cards.releaseMirror(cardId);
    }
  }

  /** One read + diff + render pass. Public so tests can drive it directly. */
  async pollOnce(): Promise<void> {
    let read;
    try {
      read = await readAgentSession(this.options.run, this.options.sessionId, { limit: MAX_READ_LIMIT });
    } catch (error) {
      this.log("bridge.session_read_failed", { error: errorMessage(error) });
      return;
    }
    const prevWindow = this.lastRead;
    const diff = diffSessionEntries(prevWindow, read.entries);
    this.lastRead = read.entries;
    this.lastState = read.state;

    // A replaceTail longer than the rendered turn means the "updated" entries
    // reach into pre-turn history (splice would clamp and inject it): treat
    // that as a realignment too.
    if (diff.realigned || diff.replaceTail.length > this.turnEntries.length) {
      // The window no longer aligns (compaction, a non-prefix rewrite, or a
      // >100-entry burst). Anchor on what is PROVABLE, never on content-key
      // membership (tool names and short texts collide across history/turn).
      const { accepted, anchor } = this.realignAccept(read.entries, prevWindow);
      this.log("bridge.session_realigned", { entries: read.entries.length, accepted: accepted.length, anchor });
      if (anchor === "history" && accepted.length === 0) {
        // Provable pre-turn history with no turn content after it: end honestly
        // NOW (stand the waiter down too, R6) instead of rendering a rewrite.
        this.unalignable = true;
        this.endEarly = true;
      } else if (anchor === "turn-tail" || anchor === "burst") {
        // Provably NEW since the last poll: append, keeping turn text that
        // already slid out of the 100-entry window.
        this.turnEntries.push(...accepted);
      } else if (accepted.length > 0) {
        if (anchor === "history" && this.lastEchoIndex(prevWindow) >= 0) {
          // The turn provably started and the window's post-history tail
          // continues it: append beyond the overlap so turn text that slid out
          // of the window (or was compacted away) is not silently truncated.
          const cont = diffSessionEntries(this.turnEntries, accepted);
          if (cont.replaceTail.length > 0 && cont.replaceTail.length <= this.turnEntries.length) {
            this.turnEntries.splice(-cont.replaceTail.length, cont.replaceTail.length, ...cont.replaceTail);
          }
          this.turnEntries.push(...cont.fresh);
        } else {
          // echo/history anchor: the window is authoritative for the turn tail.
          this.turnEntries = accepted;
        }
      }
    } else {
      if (diff.replaceTail.length > 0) {
        this.turnEntries.splice(-diff.replaceTail.length, diff.replaceTail.length, ...diff.replaceTail);
      }
      this.turnEntries.push(...diff.fresh);
    }
    while (this.turnEntries.length > MAX_TURN_ENTRIES) this.turnEntries.shift();
    // Identity keys ignore tool state, so a lone running → completed change
    // yields no diff entries: refresh states from the newest window.
    refreshToolStates(this.turnEntries, this.lastRead);
    await this.pushRender();
  }

  /**
   * Realignment boundary, anchored on identity we actually know:
   *
   *  1. echo — the LAST occurrence of the exact user message we sent: entries
   *     strictly after it are provably this turn's (history and any compaction
   *     summary precede it; the turn's own colliding tool names follow it).
   *  2. turn-tail — the echo slid out of the window but the previous poll still
   *     had it (the turn PROVABLY started): align the new window's prefix
   *     against the known turn tail positionally; the continuation is the
   *     boundary. Tried BEFORE any history anchor so a turn-internal colliding
   *     tool run can never veto a healthy turn (R7/R7c).
   *  3. history (front-anchored) — with the turn provably started, a baseline
   *     run is history ONLY when it heads the window: a front prefix equal to a
   *     baseline SUFFIX (history precedes the turn), optionally behind a
   *     compaction-summary prefix. Nothing after it = unalignable. A run in the
   *     middle/end of the window is turn content, never a boundary.
   *  4. history (pre-turn) — no echo now AND none in the previous window: the
   *     window is provably pre-turn, so the longest contiguous baseline run
   *     anywhere marks the history boundary (compaction rewrote the window).
   *  5. burst — nothing provably old: the whole window is new since the last
   *     poll (>100 entries), accept all.
   */
  private realignAccept(next: SessionEntry[], prevWindow: SessionEntry[]): { accepted: SessionEntry[]; anchor: string } {
    const echoIdx = this.lastEchoIndex(next);
    if (echoIdx >= 0) return { accepted: next.slice(echoIdx + 1), anchor: "echo" };

    const prevEcho = this.lastEchoIndex(prevWindow);
    if (prevEcho >= 0) {
      // The turn provably started: positional turn-tail alignment FIRST.
      const tail = prevWindow.slice(prevEcho + 1);
      const k = prefixMatchLen(next, tail);
      if (k > 0) return { accepted: next.slice(k), anchor: "turn-tail" };
      // A baseline run is history only when FRONT-anchored (a baseline suffix
      // heading the window); a turn-internal colliding run never vetoes.
      const frontEnd = this.frontHistoryEnd(next);
      if (frontEnd >= 0) return { accepted: next.slice(frontEnd), anchor: "history" };
      return { accepted: [...next], anchor: "burst" };
    }
    // Provably pre-turn: no echo now and none in the previous window either.
    const runEnd = this.longestBaselineRunEnd(next);
    if (runEnd >= 0) return { accepted: next.slice(runEnd), anchor: "history" };
    return { accepted: [...next], anchor: "burst" };
  }

  /** Last position of the exact user echo of the sent text (-1 when absent). */
  private lastEchoIndex(entries: SessionEntry[]): number {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      if (entry.kind === "message" && entry.role === "user" && entry.text === this.options.text) return i;
    }
    return -1;
  }

  /**
   * End of a FRONT-anchored history run, or -1: the longest baseline SUFFIX
   * (≥2 entries — a lone colliding tool name proves nothing) that heads the
   * window, optionally behind a compaction-summary prefix (leading entries
   * whose keys match NO baseline entry). History precedes the turn, so only a
   * front prefix can be history. The longest-run-anywhere heuristic is NOT
   * used here: a turn-internal contiguous tool pair (bash,read) also occurs in
   * the baseline and would fake a boundary, failing/truncating a healthy turn
   * whose echo slid out (R7/R7c).
   */
  private frontHistoryEnd(next: SessionEntry[]): number {
    const baseKeys = this.baseline.map(entryKey);
    if (baseKeys.length < 2 || next.length < 2) return -1;
    const baseSet = new Set(baseKeys);
    const nextKeys = next.map(entryKey);
    for (let len = Math.min(baseKeys.length, nextKeys.length); len >= 2; len -= 1) {
      const suffix = baseKeys.slice(baseKeys.length - len);
      for (let start = 0; start + len <= nextKeys.length; start += 1) {
        // Everything before the run must be summary-like (no baseline key);
        // otherwise the run is not front-anchored. Later starts only lengthen
        // a non-summary prefix, so stop once one contains a baseline key.
        let front = true;
        for (let p = 0; p < start; p += 1) {
          if (baseSet.has(nextKeys[p]!)) { front = false; break; }
        }
        if (!front) break;
        let match = true;
        for (let i = 0; i < len; i += 1) {
          if (nextKeys[start + i] !== suffix[i]) { match = false; break; }
        }
        if (match) return start + len;
      }
    }
    return -1;
  }

  /**
   * End position of the longest contiguous run in `next` that equals a
   * contiguous baseline subsequence (≥2 entries: a lone tool-name collision
   * proves nothing). ONLY for provably pre-turn windows (no echo now and none
   * in the previous window): there the whole window may still be history, so a
   * run anywhere marks the boundary. Positional, so repeated tool NAMES never
   * fake a boundary unless the whole sequence repeats — the documented
   * identical-content limit.
   */
  private longestBaselineRunEnd(next: SessionEntry[]): number {
    const baseKeys = this.baseline.map(entryKey);
    const nextKeys = next.map(entryKey);
    let bestEnd = -1;
    let bestLen = 1;
    for (let i = 0; i < nextKeys.length; i += 1) {
      for (let j = 0; j < baseKeys.length; j += 1) {
        let len = 0;
        while (i + len < nextKeys.length && j + len < baseKeys.length && nextKeys[i + len] === baseKeys[j + len]) len += 1;
        if (len >= 2 && (len > bestLen || (len === bestLen && i + len > bestEnd))) {
          bestLen = len;
          bestEnd = i + len;
        }
      }
    }
    return bestEnd;
  }

  private async pushRender(): Promise<void> {
    const { steps, texts } = this.renderParts();
    if (steps.length === 0 && texts.length === 0) return;
    const body = renderMirrorBody({ steps, texts, maxSteps: this.options.maxSteps });
    try {
      await this.options.cards.update(this.options.cardId, body, "mirror");
    } catch (error) {
      this.log("bridge.session_update_failed", { error: errorMessage(error) });
    }
  }

  /** Tool steps + assistant text from THIS turn's entries (user echoes skipped). */
  private renderParts(): { steps: MirrorStep[]; texts: string[] } {
    const steps: MirrorStep[] = [];
    const texts: string[] = [];
    for (const entry of this.turnEntries) {
      if (entry.kind === "tool") {
        steps.push({ name: entry.name ?? "?", hint: entry.state === "running" ? "运行中" : "" });
      } else if (entry.kind === "message" && entry.role === "assistant" && entry.text?.trim()) {
        texts.push(entry.text);
      } else if (entry.kind === "error" && entry.text?.trim()) {
        texts.push(`❌ ${entry.text}`);
      } else if (entry.kind === "other" && entry.pending) {
        steps.push({ name: entry.rawKind ?? "question", hint: (entry.text ?? "").replace(/\s+/g, " ").slice(0, 80) });
      }
    }
    return { steps, texts };
  }

  private decideEnd(wait: AgentWaitResult | undefined): { status: CardFinalStatus; reason?: string } {
    if (this.unalignable) {
      return { status: "failed", reason: "会话历史在回合中被重写（压缩/替换），无法证明哪些输出属于本回合；已停止渲染，请在 Orca 里查看该会话" };
    }
    if (!wait) return { status: "failed", reason: "the turn ended without a wait result" };
    switch (wait.status) {
      case "done":
        return wait.outcome === "success"
          ? { status: "done" }
          : { status: "failed", reason: `the turn ended with outcome=${wait.outcome ?? "unknown"}` };
      case "timed_out": {
        // The deadline hit while the turn still ran: trust a finished read
        // state with text, otherwise report the timeout honestly.
        const { texts } = this.renderParts();
        if (this.lastState === "done" && texts.length > 0) return { status: "done" };
        return { status: "failed", reason: `等待超时（${Math.round(this.options.turnTimeoutMs / 60_000)} 分钟），会话可能仍在运行` };
      }
      case "refused":
        return { status: "failed", reason: `会话拒绝了这条消息：${wait.message ?? wait.reason ?? "refused"}` };
      case "fenced":
        return { status: "failed", reason: "会话的对话已被替换（fenced），请用 /chats 重新接入" };
      default:
        return { status: "failed", reason: `无法确认回合结束（${wait.status}${wait.reason ? `: ${wait.reason}` : ""}）` };
    }
  }

  private async finish(status: CardFinalStatus, reason?: string): Promise<void> {
    if (!this.cardRunning()) return;
    const { texts } = this.renderParts();
    const answer = texts.join("\n\n");
    let text: string;
    if (status === "failed") {
      text = `**会话回合失败**：${reason ?? "unknown error"}${answer ? `\n\n---\n\n${answer}` : ""}`;
    } else {
      text = answer || "（会话已结束，没有文本回答）";
    }
    try {
      await this.options.cards.final(this.options.cardId, text, status);
    } catch (error) {
      this.log("bridge.session_final_failed", { status, error: errorMessage(error) });
      return;
    }
    this.log("bridge.session_turn_final", { status, textChars: text.length, entries: this.turnEntries.length, ...(reason ? { reason } : {}) });
    if (status === "done" || status === "failed") this.options.onFinal?.(status);
  }

  private cardRunning(): boolean {
    try {
      return this.options.cards.get(this.options.cardId).status === "running";
    } catch {
      return false; // card evicted/unknown: nothing left to stream into
    }
  }

  private log(event: string, data: Record<string, unknown> = {}): void {
    this.options.log(event, {
      cardId: this.options.cardId,
      messageId: this.options.messageId,
      sessionId: this.options.sessionId,
      ...data,
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Largest k with a's first k identity keys equal to b's first k (positional). */
function prefixMatchLen(a: SessionEntry[], b: SessionEntry[]): number {
  const ak = a.map(entryKey);
  const bk = b.map(entryKey);
  for (let k = Math.min(ak.length, bk.length); k > 0; k -= 1) {
    let equal = true;
    for (let i = 0; i < k; i += 1) {
      if (ak[i] !== bk[i]) {
        equal = false;
        break;
      }
    }
    if (equal) return k;
  }
  return 0;
}