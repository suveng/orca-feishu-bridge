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
import { renderMirrorBody, readContextUsage, type ContextUsageResult, type MirrorFs, type MirrorStep } from "./run-mirror.ts";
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
  /** The Orca bot name for the final card's header/footer (config.botName). */
  botName?: string;
  /**
   * The bot's pi sessions directory (sessionsDirForCwd(config.mirrorBotCwd)).
   * Enables the footer's 上下文 item: the bound chat's session file is read
   * ONCE at finalize. Unset → no lookup, the item is omitted.
   */
  sessionsDir?: string;
  /**
   * Fallback model id when the resolved session file carries no model_change
   * (the first MODEL_PRESETS entry with a model, when configured).
   */
  modelFallback?: string;
  /** Filesystem seam for the session-file tail read (fake in tests). */
  fs?: MirrorFs;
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

  async function runTurn(payload: MentionPayload, sessionId: string, key: string, sessionTitle?: string): Promise<void> {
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
      ...(deps.botName ? { botName: deps.botName } : {}),
      ...(deps.sessionsDir ? { sessionsDir: deps.sessionsDir } : {}),
      ...(deps.modelFallback ? { modelFallback: deps.modelFallback } : {}),
      ...(deps.fs ? { fs: deps.fs } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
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
      await enqueue(binding.sessionId, () => runTurn(payload, binding.sessionId, key, binding.title));
    },

    /** Bridge shutdown: stop polling; CardService.finalizeShutdownCards repaints the live cards. */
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
  /** The Orca bot name for the final card's header/footer. */
  botName?: string;
  /** The bound chat's title — the final card's footer (no placeholder when absent). */
  sessionTitle?: string;
  /** The bot's pi sessions directory; enables the footer's 上下文 item. */
  sessionsDir?: string;
  /** Fallback model id when the session file carries no model_change. */
  modelFallback?: string;
  /** Filesystem seam for the session-file tail read (fake in tests). */
  fs?: MirrorFs;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onFinal?: (outcome: "done" | "failed") => void;
};

export class SessionTurnStream {
  private readonly options: TurnStreamOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private stopped = false;
  /** When the turn started in the bridge — the final card's real elapsed. */
  private turnStartMs?: number;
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
  /**
   * Sticky: the turn provably started (the sent echo was seen in SOME poll, or
   * turn content has been rendered). Once true we never re-enter the pre-turn
   * history branch — prevWindow may itself be an echo-less burst window.
   */
  private turnStarted = false;
  /** The finalize-time context usage read, cached per turn (one tail read). */
  private contextUsage?: ContextUsageResult;

  constructor(options: TurnStreamOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    options.cards.claimMirror(options.cardId);
    // The stop button repaints through this live view: same style-A card.
    options.cards.setTurnContext(options.cardId, () => {
      const { steps, texts } = this.renderParts();
      return {
        ...(this.turnStartMs !== undefined ? { elapsedMs: this.now() - this.turnStartMs } : {}),
        steps,
        maxSteps: this.options.maxSteps,
        answer: texts.join("\n\n") || "（会话已停止，没有文本回答）",
        ...(this.options.botName ? { botName: this.options.botName } : {}),
        ...(this.options.sessionTitle ? { sessionTitle: this.options.sessionTitle } : {}),
      };
    });
  }

  stop(): void {
    this.stopped = true;
  }

  /** Run the whole turn. Never throws: every failure ends in a final card. */
  async start(): Promise<void> {
    const { run, sessionId, cardId } = this.options;
    this.turnStartMs = this.now();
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
    if (this.lastEchoIndex(read.entries) >= 0) this.turnStarted = true;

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
      } else if (anchor === "history") {
        // accepted > 0: the post-history tail continues the provably-started
        // turn (continuation proof gated the anchor). Append beyond the overlap
        // so turn text that slid out / was compacted away is not truncated.
        const cont = diffSessionEntries(this.turnEntries, accepted);
        if (cont.replaceTail.length > 0 && cont.replaceTail.length <= this.turnEntries.length) {
          this.turnEntries.splice(-cont.replaceTail.length, cont.replaceTail.length, ...cont.replaceTail);
        }
        this.turnEntries.push(...cont.fresh);
      } else if (accepted.length > 0) {
        // echo anchor: the window is authoritative for the turn tail.
        this.turnEntries = accepted;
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
   * Realignment boundary, anchored on identity we actually know. The governing
   * rule: never silently truncate a healthy turn and never falsely fail one —
   * rendering too much is acceptable, losing turn content is not. So a history
   * boundary is accepted only with POSITIVE proof, and "turn started" is sticky.
   *
   *  1. echo — the LAST occurrence of the exact user message we sent: entries
   *     strictly after it are provably this turn's.
   *  2. started turn (echo seen in SOME poll, or turn content rendered — sticky):
   *     a. turn-tail — align the window prefix against the known turn tail (the
   *        prevWindow post-echo tail, or the accumulated turnEntries tail when
   *        prevWindow itself lost the echo); the continuation is the boundary.
   *     b. history (front-anchored + continuation proof) — a baseline SUFFIX
   *        heading the window (optionally behind a summary prefix) is history
   *        ONLY when the post-boundary entries positionally continue the known
   *        turn. Without that proof a turn-internal colliding run could fake a
   *        boundary, so fall through to burst (keep everything). An empty tail
   *        is unalignable only when the window is provably all history.
   *     c. burst — nothing provably old: accept the whole window.
   *  3. pre-turn (echo NEVER seen, no turn content): front-anchored history only
   *     (a colliding pair at the window end of a fresh burst is not history).
   */
  private realignAccept(next: SessionEntry[], prevWindow: SessionEntry[]): { accepted: SessionEntry[]; anchor: string } {
    const echoIdx = this.lastEchoIndex(next);
    if (echoIdx >= 0) {
      this.turnStarted = true;
      return { accepted: next.slice(echoIdx + 1), anchor: "echo" };
    }

    const prevEcho = this.lastEchoIndex(prevWindow);
    const started = this.turnStarted || prevEcho >= 0 || this.turnEntries.length > 0;
    if (started) {
      this.turnStarted = true;
      // (a) Positional continuation against the known turn tail, FIRST.
      if (prevEcho >= 0) {
        const tail = prevWindow.slice(prevEcho + 1);
        const k = prefixMatchLen(next, tail);
        if (k > 0) return { accepted: next.slice(k), anchor: "turn-tail" };
      } else {
        // prevWindow itself lost the echo (consecutive bursts / compaction):
        // align against the accumulated rendered turn tail instead.
        const k = suffixPrefixOverlap(this.turnEntries, next);
        if (k > 0) return { accepted: next.slice(k), anchor: "turn-tail" };
      }
      // (b) Front-anchored history, gated on positive continuation proof.
      const front = this.frontHistoryRun(next);
      if (front) {
        const accepted = next.slice(front.end);
        if (accepted.length === 0) {
          // The window is entirely front history (+ maybe a summary). Provably
          // pre-turn only when nothing new precedes the run, or the run is the
          // WHOLE baseline (a summary plus all pre-send history, turn gone).
          // Otherwise the non-baseline prefix could be turn content: keep it.
          if (front.start === 0 || front.end - front.start === this.baseline.length) {
            return { accepted: [], anchor: "history" };
          }
        } else if (this.continuesTurn(accepted, prevWindow, prevEcho)) {
          return { accepted, anchor: "history" };
        }
      }
      // (c) No provable history boundary: keep everything (never truncate).
      return { accepted: [...next], anchor: "burst" };
    }

    // Pre-turn: the echo has never been seen and nothing of the turn rendered.
    // Front-anchored history only — a colliding run at the window end of a
    // provably-fresh first-poll burst is turn content, not a history boundary.
    const front = this.frontHistoryRun(next);
    if (front) {
      const accepted = next.slice(front.end);
      if (accepted.length === 0) {
        // Mirror the started branch's empty-tail guard: only provably all
        // history when nothing new precedes the run, or the run is the WHOLE
        // baseline. Otherwise the non-baseline prefix could be turn content
        // (a first-poll >100 burst ending on a colliding suffix pair): keep it.
        if (front.start === 0 || front.end - front.start === this.baseline.length) {
          return { accepted: [], anchor: "history" };
        }
      } else if (front.start === 0) {
        // Pre-turn has no rendered turn tail to prove continuation, so only a
        // run with NO summary-prefix allowance (front.start === 0) is history;
        // new messages before a colliding suffix pair are kept, not truncated.
        return { accepted, anchor: "history" };
      }
    }
    return { accepted: [...next], anchor: "burst" };
  }

  /**
   * Positive proof that `accepted` (the post-history-boundary tail) continues
   * THIS turn: it overlaps the rendered turnEntries tail, or the prevWindow
   * post-echo tail, positionally. Absence of a baseline match is NOT proof, and
   * a LONE colliding tool-name key is NOT proof either (N1): the overlap must
   * span ≥2 entries or include a non-tool entry (message/error/other).
   */
  private continuesTurn(accepted: SessionEntry[], prevWindow: SessionEntry[], prevEcho: number): boolean {
    const k1 = suffixPrefixOverlap(this.turnEntries, accepted);
    if (k1 > 0 && strongOverlap(this.turnEntries.slice(-k1))) return true;
    if (prevEcho >= 0) {
      const tail = prevWindow.slice(prevEcho + 1);
      const k2 = prefixMatchLen(accepted, tail);
      if (k2 > 0 && strongOverlap(accepted.slice(0, k2))) return true;
      const k3 = suffixPrefixOverlap(tail, accepted);
      if (k3 > 0 && strongOverlap(tail.slice(-k3))) return true;
    }
    return false;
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
   * A FRONT-anchored history run, or null: the longest baseline SUFFIX (≥2
   * entries — a lone colliding tool name proves nothing) that heads the window,
   * optionally behind a compaction-summary prefix (leading entries whose keys
   * match NO baseline entry). Returns the run's [start, end). History precedes
   * the turn, so only a front prefix can be history; a turn-internal contiguous
   * tool pair (bash,read) also occurs in the baseline and must not fake a
   * boundary (R7/R7c, A1/A3). The caller still requires continuation proof
   * before trusting the boundary in a started turn.
   */
  private frontHistoryRun(next: SessionEntry[]): { start: number; end: number } | null {
    const baseKeys = this.baseline.map(entryKey);
    if (baseKeys.length < 2 || next.length < 2) return null;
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
        if (match) return { start, end: start + len };
      }
    }
    return null;
  }

  private async pushRender(): Promise<void> {
    const { steps, texts } = this.renderParts();
    if (steps.length === 0 && texts.length === 0) return;
    // RUNNING frames show ONLY the tool steps once the turn has any: the
    // answer appears once, in the final style-A card (steps panel + answer).
    // Deliberate fallback: a pure-text turn (no steps at all) keeps streaming
    // the growing text — otherwise the card would sit at 「正在回复…」 with
    // nothing to show until the turn ends.
    const body = renderMirrorBody({
      steps,
      texts: steps.length > 0 ? [] : texts,
      maxSteps: this.options.maxSteps,
    });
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
    const { steps, texts } = this.renderParts();
    const usage = await this.resolveContextUsage();
    const model = usage?.ok ? usage.model ?? this.options.modelFallback : undefined;
    const answer = texts.join("\n\n");
    // Style A: the steps move into the collapsed panel, the answer stays one
    // markdown element. Failed keeps the reason prefix AND whatever answer
    // exists; a step-only turn still shows its steps; never an empty card.
    const composed =
      status === "failed"
        ? `**会话回合失败**：${reason ?? "unknown error"}${answer ? `\n\n---\n\n${answer}` : ""}`
        : answer || "（会话已结束，没有文本回答）";
    try {
      await this.options.cards.finalStructured(this.options.cardId, {
        status,
        ...(this.turnStartMs !== undefined ? { elapsedMs: this.now() - this.turnStartMs } : {}),
        steps,
        maxSteps: this.options.maxSteps,
        answer: composed,
        ...(reason ? { reason } : {}),
        ...(this.options.botName ? { botName: this.options.botName } : {}),
        ...(model ? { model } : {}),
        ...(usage?.ok ? { contextTokens: usage.tokens } : {}),
        ...(this.options.sessionTitle ? { sessionTitle: this.options.sessionTitle } : {}),
      });
    } catch (error) {
      this.log("bridge.session_final_failed", { status, error: errorMessage(error) });
      return;
    }
    this.log("bridge.session_turn_final", { status, textChars: composed.length, entries: this.turnEntries.length, ...(reason ? { reason } : {}) });
    if (status === "done" || status === "failed") this.options.onFinal?.(status);
  }

  /**
   * The CURRENT context usage from the bound chat's pi session file, read ONCE
   * at finalize (cached per turn). Needs the sessions dir AND the bound title;
   * without either the 上下文 item is simply omitted. An unobtainable usage
   * logs one bridge.context_usage_unavailable line with the reason.
   */
  private async resolveContextUsage(): Promise<ContextUsageResult | undefined> {
    if (!this.options.sessionsDir || !this.options.sessionTitle?.trim()) return undefined;
    if (!this.contextUsage) {
      this.contextUsage = await readContextUsage({
        sessionsDir: this.options.sessionsDir,
        title: this.options.sessionTitle,
        turnStartMs: this.turnStartMs ?? this.now(),
        ...(this.options.fs ? { fs: this.options.fs } : {}),
      });
      if (!this.contextUsage.ok) {
        this.log("bridge.context_usage_unavailable", { reason: this.contextUsage.reason });
      }
    }
    return this.contextUsage;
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

/** Largest k with a's LAST k identity keys equal to b's first k (b continues a). */
function suffixPrefixOverlap(a: SessionEntry[], b: SessionEntry[]): number {
  const ak = a.map(entryKey);
  const bk = b.map(entryKey);
  for (let k = Math.min(ak.length, bk.length); k > 0; k -= 1) {
    let equal = true;
    for (let i = 0; i < k; i += 1) {
      if (ak[ak.length - k + i] !== bk[i]) {
        equal = false;
        break;
      }
    }
    if (equal) return k;
  }
  return 0;
}

/**
 * An overlap is genuine continuation only if it spans ≥2 entries OR includes a
 * non-tool entry. A single colliding tool-name key (e.g. one `bash`) proves
 * nothing — tool names recur across history and turn (N1).
 */
function strongOverlap(entries: SessionEntry[]): boolean {
  return entries.length >= 2 || entries.some((entry) => entry.kind !== "tool");
}