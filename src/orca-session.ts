/**
 * Orca chat sessions, addressed by their Orca session id.
 *
 * The session-routing mode (ROUTING=session, README §3.6) talks to a chat
 * directly instead of waking the @mention automation:
 *
 *   orca bot chats --bot <name> --json        list the bot's chats (/chats)
 *   orca agent send <orca_session_id> <text>  deliver a Feishu message
 *   orca agent read <orca_session_id> --json  poll what the agent said
 *   orca agent wait <request-id> --json       wait for that turn to end
 *
 * None of these need a calling-terminal identity (verified from a replica of
 * the launchd environment: a send to a nonexistent id fails `agent_unknown`,
 * not "Could not determine the calling terminal"), which is exactly why the
 * bridge can use them while `orchestration send` stays forbidden (orca-cli.ts).
 *
 * `agent read` has NO cursor: it returns the newest `--limit` entries (max
 * 100) and the entries carry no ids — a tool entry is only {kind, name, state},
 * a message only {kind, role, text}. Incremental rendering therefore needs its
 * own dedupe: `diffSessionEntries` aligns the previous poll's tail against the
 * new list (content keys, longest overlap first) and reports what is fresh and
 * what was updated in place (a streaming message growing). Tool STATE is
 * excluded from the identity keys (running → completed is the same step), so a
 * lone state change yields no diff entries — `refreshToolStates` copies the
 * newest states onto the rendered turn tail after each poll.
 */
import { createHash } from "node:crypto";
import { callOrca, OrcaCliError, type OrcaRunner } from "./orca-cli.ts";

/** The address form `agent read/send/wait` take: orca_session_id:<uuid>. */
export const ORCA_SESSION_ADDRESS_PREFIX = "orca_session_id:";

/** `agent read --limit` caps at 100; the router always asks for the maximum. */
export const MAX_READ_LIMIT = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A bare chat/session UUID, with or without the orca_session_id: prefix. */
export function isValidSessionId(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const raw = value.trim();
  const bare = raw.startsWith(ORCA_SESSION_ADDRESS_PREFIX) ? raw.slice(ORCA_SESSION_ADDRESS_PREFIX.length) : raw;
  return UUID_RE.test(bare);
}

/** Normalize to the prefixed, lowercase address the CLI commands take. */
export function sessionAddress(sessionId: string): string {
  const raw = sessionId.trim();
  const bare = raw.startsWith(ORCA_SESSION_ADDRESS_PREFIX) ? raw.slice(ORCA_SESSION_ADDRESS_PREFIX.length) : raw;
  if (!UUID_RE.test(bare)) {
    throw new OrcaCliError(`not an Orca session id: ${sessionId}`, { args: [] });
  }
  return `${ORCA_SESSION_ADDRESS_PREFIX}${bare.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// bot chats
// ---------------------------------------------------------------------------

export type BotChat = {
  id: string;
  title: string;
  /** Epoch ms; undefined when Orca reports no activity yet. */
  lastActivityAt?: number;
  lastAsked?: string;
  lastSaid?: string;
  home?: boolean;
  closed?: boolean;
};

type RawBotChat = {
  id?: unknown;
  title?: unknown;
  lastActivityAt?: unknown;
  lastAsked?: unknown;
  lastSaid?: unknown;
  home?: unknown;
  closed?: unknown;
};

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `orca bot chats --bot <name> --json` → the bot's chats, newest activity first. */
export async function listBotChats(
  run: OrcaRunner,
  botName: string,
  options: { timeoutMs?: number } = {},
): Promise<BotChat[]> {
  const result = await callOrca<{ chats?: RawBotChat[] }>(run, ["bot", "chats", "--bot", botName], options);
  const items = Array.isArray(result.chats) ? result.chats : [];
  return items
    .filter((item) => str(item.id))
    .map((item) => ({
      id: str(item.id)!,
      title: str(item.title) ?? "(无标题)",
      ...(num(item.lastActivityAt) !== undefined ? { lastActivityAt: num(item.lastActivityAt) } : {}),
      ...(str(item.lastAsked) ? { lastAsked: str(item.lastAsked) } : {}),
      ...(str(item.lastSaid) ? { lastSaid: str(item.lastSaid) } : {}),
      ...(item.home === true ? { home: true } : {}),
      ...(item.closed === true ? { closed: true } : {}),
    }))
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

// ---------------------------------------------------------------------------
// agent read
// ---------------------------------------------------------------------------

/**
 * One normalized `agent read` entry. The CLI shapes (observed on Orca 1.4.304):
 *   {kind:"message", role, text}          a chat message (user or assistant)
 *   {kind:"tool", name, state}            a tool call, no arguments/output
 *   {kind:"error", text}                  an error line
 *   {kind:"question"|"approval"|…, text, pending}  anything else, kept as-is
 */
export type SessionEntry = {
  kind: "message" | "tool" | "error" | "other";
  role?: string;
  text?: string;
  /** Tool name (kind=tool). */
  name?: string;
  /** Tool state (kind=tool): running/completed/… — volatile, not identity. */
  state?: string;
  /** kind=other: the raw CLI kind (question, approval, …). */
  rawKind?: string;
  /** kind=other: waiting for a person's answer. */
  pending?: boolean;
};

export type AgentReadResult = {
  /** The latest turn's state: "working" = unfinished, "done" = ended. Absent = unknown. */
  state?: string;
  /** True when content was omitted or shortened (the --limit window). */
  limited: boolean;
  entries: SessionEntry[];
};

type RawEntry = {
  kind?: unknown;
  role?: unknown;
  text?: unknown;
  name?: unknown;
  state?: unknown;
  pending?: unknown;
};

/** Normalize one raw entry; an entry without a kind is dropped, never guessed. */
export function normalizeEntry(raw: unknown): SessionEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const entry = raw as RawEntry;
  const kind = str(entry.kind);
  if (!kind) return undefined;
  if (kind === "message") {
    return { kind: "message", role: str(entry.role) ?? "assistant", text: typeof entry.text === "string" ? entry.text : "" };
  }
  if (kind === "tool") {
    return { kind: "tool", name: str(entry.name) ?? "?", ...(str(entry.state) ? { state: str(entry.state) } : {}) };
  }
  if (kind === "error") {
    return { kind: "error", text: typeof entry.text === "string" ? entry.text : "" };
  }
  return {
    kind: "other",
    rawKind: kind,
    text: typeof entry.text === "string" ? entry.text : "",
    ...(entry.pending === true ? { pending: true } : {}),
  };
}

/** `orca agent read <id> --json --limit <n>`; reading never starts the agent. */
export async function readAgentSession(
  run: OrcaRunner,
  sessionId: string,
  options: { limit?: number; timeoutMs?: number } = {},
): Promise<AgentReadResult> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), MAX_READ_LIMIT);
  const result = await callOrca<{ entries?: unknown[]; state?: unknown; limited?: unknown }>(
    run,
    ["agent", "read", sessionAddress(sessionId), "--limit", String(limit)],
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
  );
  const entries = (Array.isArray(result.entries) ? result.entries : [])
    .map((raw) => normalizeEntry(raw))
    .filter((entry): entry is SessionEntry => entry !== undefined);
  return {
    ...(str(result.state) ? { state: str(result.state) } : {}),
    limited: result.limited === true,
    entries,
  };
}

// ---------------------------------------------------------------------------
// Incremental dedupe (agent read has no cursor and entries have no ids)
// ---------------------------------------------------------------------------

function hash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/**
 * The identity of one entry for alignment. Tool STATE is deliberately excluded
 * (running → completed is the same step, not a new one); the newest states are
 * copied onto the rendered entries by refreshToolStates after each poll.
 * Message text is included, so a growing streaming text is handled by the
 * tail-update pass.
 */
export function entryKey(entry: SessionEntry): string {
  switch (entry.kind) {
    case "tool":
      return `tool|${entry.name ?? ""}`;
    case "message":
      return `msg|${entry.role ?? ""}|${hash(entry.text ?? "")}`;
    case "error":
      return `err|${hash(entry.text ?? "")}`;
    default:
      return `oth|${entry.rawKind ?? ""}|${hash(entry.text ?? "")}|${entry.pending ? 1 : 0}`;
  }
}

/** How many tail entries may have been updated in place between two polls. */
const MAX_TAIL_UPDATE = 4;

export type EntryDiff = {
  /** Entries never seen before: append them to the rendered turn. */
  fresh: SessionEntry[];
  /** In-place updates of the previous tail: replace the last N rendered entries. */
  replaceTail: SessionEntry[];
  /** No alignment at all (history moved further than the read window). */
  realigned: boolean;
};

function keysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Could `after` be the same entry as `before`, updated in place? */
function updatable(before: SessionEntry, after: SessionEntry): boolean {
  if (before.kind !== after.kind) return false;
  if (before.kind === "tool") return before.name === after.name;
  if (before.kind === "message") {
    if (before.role !== after.role) return false;
    const oldText = before.text ?? "";
    const newText = after.text ?? "";
    // A streaming text grows as a prefix; a shrink is the CLI shortening it.
    return newText.startsWith(oldText) || oldText.startsWith(newText);
  }
  if (before.kind === "other") return before.rawKind === after.rawKind;
  return true; // error lines: same kind is enough
}

/**
 * Align two consecutive `agent read` windows. Both lists are oldest-first.
 *
 *  1. Longest exact suffix(prev)/prefix(next) overlap → everything after it is
 *     fresh. Identical repeated entries (two `bash` calls in a row) stay
 *     distinct because the overlap is positional, not a set.
 *  2. No exact overlap → the previous tail may have been updated in place
 *     (streaming text grew, a question was answered). Drop up to
 *     MAX_TAIL_UPDATE tail entries, re-align, and require kind compatibility.
 *  3. Still nothing → the history jumped further than the window; report a
 *     realignment so the caller resets instead of duplicating.
 */
export function diffSessionEntries(prev: SessionEntry[], next: SessionEntry[]): EntryDiff {
  if (prev.length === 0) return { fresh: [...next], replaceTail: [], realigned: false };
  if (next.length === 0) return { fresh: [], replaceTail: [], realigned: false };

  const prevKeys = prev.map(entryKey);
  const nextKeys = next.map(entryKey);

  for (let k = Math.min(prevKeys.length, nextKeys.length); k > 0; k -= 1) {
    if (keysEqual(prevKeys.slice(prevKeys.length - k), nextKeys.slice(0, k))) {
      return { fresh: next.slice(k), replaceTail: [], realigned: false };
    }
  }

  for (let drop = 1; drop <= Math.min(prev.length, MAX_TAIL_UPDATE); drop += 1) {
    const base = prevKeys.slice(0, prevKeys.length - drop);
    const oldTail = prev.slice(prev.length - drop);
    for (let k = Math.min(base.length, nextKeys.length - drop); k >= 0; k -= 1) {
      if (k > 0 && !keysEqual(base.slice(base.length - k), nextKeys.slice(0, k))) continue;
      // Without an anchor (k=0) only accept when the WHOLE previous list is
      // the updated tail — otherwise unrelated history would be mistaken for
      // an in-place update.
      if (k === 0 && drop !== prev.length) continue;
      const replaced = next.slice(k, k + drop);
      if (replaced.length !== drop) continue;
      if (!oldTail.every((entry, i) => updatable(entry, replaced[i]!))) continue;
      return { fresh: next.slice(k + drop), replaceTail: replaced, realigned: false };
    }
  }

  return { fresh: [...next], replaceTail: [], realigned: true };
}

/**
 * Refresh volatile tool states from the newest read window onto the rendered
 * turn tail. Identity keys ignore state, so a lone running → completed change
 * produces no diff entries; without this pass the card would keep saying
 * 运行中 for a finished tool. Aligns the longest suffix of `turnEntries` whose
 * identity keys equal the window's suffix and copies states across it; a
 * non-matching tail is left untouched. Returns how many states changed.
 */
export function refreshToolStates(turnEntries: SessionEntry[], window: SessionEntry[]): number {
  const turnKeys = turnEntries.map(entryKey);
  const windowKeys = window.map(entryKey);
  for (let k = Math.min(turnKeys.length, windowKeys.length); k > 0; k -= 1) {
    let equal = true;
    for (let i = 0; i < k; i += 1) {
      if (turnKeys[turnKeys.length - k + i] !== windowKeys[windowKeys.length - k + i]) {
        equal = false;
        break;
      }
    }
    if (!equal) continue;
    let updated = 0;
    for (let i = 0; i < k; i += 1) {
      const rendered = turnEntries[turnEntries.length - k + i]!;
      const fresh = window[window.length - k + i]!;
      if (rendered.kind === "tool" && fresh.kind === "tool" && rendered.state !== fresh.state) {
        rendered.state = fresh.state;
        updated += 1;
      }
    }
    return updated;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// agent send / wait
// ---------------------------------------------------------------------------

export type AgentSendResult = {
  /** The receipt `agent wait` takes; replayable with --retry-request. */
  requestId: string;
};

/**
 * `orca agent send <id> <text> --json`. The text is one argv element (no
 * shell), so quotes/newlines/`$(…)` in a Feishu message pass through literally.
 * A busy chat queues the message behind its current turn, like a person's.
 */
export async function sendAgentMessage(
  run: OrcaRunner,
  sessionId: string,
  text: string,
  options: { timeoutMs?: number } = {},
): Promise<AgentSendResult> {
  const result = await callOrca<{ status?: unknown; receipt?: { requestId?: unknown } }>(
    run,
    ["agent", "send", sessionAddress(sessionId), text],
    options,
  );
  const requestId = str(result.receipt?.requestId);
  if (result.status !== "accepted" || !requestId) {
    throw new OrcaCliError(`agent send was not accepted (status=${String(result.status)})`, {
      args: ["agent", "send", sessionAddress(sessionId), text],
    });
  }
  return { requestId };
}

export type AgentWaitResult = {
  /** done | timed_out | unproven | fenced | refused. */
  status: string;
  /** On done: success means the turn answered. */
  outcome?: string;
  /** On timed_out: queued | submitted | running. */
  stage?: string;
  reason?: string;
  message?: string;
};

/**
 * `orca agent wait <request-id> --timeout <s> --json`. Only `done` ends the
 * wait; `timed_out` means keep waiting (the caller loops). The CLI timeout is
 * the wait plus a grace margin so the runner never kills a healthy wait.
 */
export async function waitAgentTurn(
  run: OrcaRunner,
  requestId: string,
  options: { timeoutSeconds?: number } = {},
): Promise<AgentWaitResult> {
  const seconds = Math.min(Math.max(options.timeoutSeconds ?? 60, 1), 600);
  const result = await callOrca<{
    status?: unknown;
    outcome?: unknown;
    stage?: unknown;
    reason?: unknown;
    message?: unknown;
  }>(run, ["agent", "wait", requestId, "--timeout", String(seconds)], {
    timeoutMs: seconds * 1000 + 15_000,
  });
  const status = str(result.status);
  if (!status) {
    throw new OrcaCliError("agent wait returned no status", { args: ["agent", "wait", requestId] });
  }
  return {
    status,
    ...(str(result.outcome) ? { outcome: str(result.outcome) } : {}),
    ...(str(result.stage) ? { stage: str(result.stage) } : {}),
    ...(str(result.reason) ? { reason: str(result.reason) } : {}),
    ...(str(result.message) ? { message: str(result.message) } : {}),
  };
}