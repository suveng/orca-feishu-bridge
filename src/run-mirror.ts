/**
 * Run mirror: live PROGRESS + INTERMEDIATE text into the pre-created card.
 *
 * The Orca run behind a Feishu mention is a pi agent in the bot folder; pi
 * writes an append-only JSONL session file in REAL TIME under
 * ~/.pi/agent/sessions/--<bot-cwd-with-slashes-as-dashes>--/. After forwarding
 * a mention the bridge tails that file (poll ~1.5s) and renders tool steps +
 * assistant text into the card it already created — granularity is per model
 * turn and per tool call, NOT per token (pi appends a message entry when the
 * turn completes, not while it streams).
 *
 * Why tail the file instead of a supported Orca read path (all checked):
 *   - `orca search --scope conversation --since` is snippet search over an
 *     async index (can lag / be degraded), excludes tool output, and has no
 *     incremental cursor — not a live transcript feed.
 *   - `orca bot chats` only lists chat metadata (id/title/lastAsked/lastSaid);
 *     the mirror uses it for the run chat's title, not as a transcript feed.
 *   - `orca agent read <chatSessionId>` returns entries but tool entries carry
 *     only name+state (no arguments/output), caps at 100 entries with no
 *     since/cursor, and several webhook runs share one chatSessionId, so a
 *     per-run transcript cannot be separated. Each poll also spawns the CLI.
 *
 * Finding the RIGHT file: `orca automations runs --json` names the run
 * ("Feishu: answer @mention run N"); that title equals the session file's
 * session_info.name. When the automation reuses its chat, pi RESUMES the same
 * session file, so the file may carry an older run's title — every run title
 * sharing the matched run's chatSessionId is accepted, and only entries with
 * a timestamp at/after the forward are rendered (older history is skipped).
 * pi actually names a session after its CHAT's title, so after /new rotates
 * the automation into a fresh chat ("Feishu: 新会话 …") the run chat's title
 * (orca bot chats) is accepted as well — no run title equals it then.
 * A reused chat's file was CREATED long before the forward and may sit idle
 * through the run's cold start: file age (creation or mtime) is NEVER an
 * attach criterion — the title match, scoped to the run's chat, picks the
 * file; liveness is enforced afterwards by the run status + idle backstop.
 *
 * mirrored:true is only promised when the file is resolved BEFORE the forward
 * (resolveMirrorTarget): the automation CONFIG names the chat the new run
 * resumes (`automations list` → bot.chat.sessionId/title) — right after /new
 * the latest run still belongs to the OLD chat, so the config, not the run
 * history, is authoritative. The pinned chat's session file (named after the
 * chat title or an older run title of that chat) must already exist. Without
 * a resolved file the webhook carries no mirrored flag and the run drives the
 * card itself, exactly as before the mirror existed.
 *
 * When the resolver found a file, the mirror takes it as `expected` and
 * SKIPS discovery entirely (source=resolver): a second, independent
 * title-matching discovery could fail on timing/ordering where the resolver
 * already succeeded (live bug, 2026-12-11 09:58: mirror_expected logged the
 * right file, yet discovery timed out with runFound=true). The run is still
 * looked up for its status/last text, but a run that never shows up must not
 * drop the mirror: the file keeps streaming and its idle backstop ends the
 * card (bridge.mirror_run_unknown). The title-matching discovery below is
 * only the fallback for a mirror started WITHOUT an expected target; its
 * mirror_unavailable log carries diagnostics (matched titles, jsonl file
 * count, newest 3 file names + parsed session names — never file bodies).
 *
 * The discovery fallback keeps the run record fresh: a webhook run's
 * chatSessionId is assigned LAZILY and can still be null on the first
 * snapshot, so the run is re-fetched EVERY discovery tick and the accepted
 * titles are rebuilt whenever its chatSessionId appears/changes. While it is
 * absent, the automation's pinned chat title (automationChatFor, the same
 * bot.chat source the resolver uses) is the deterministic fallback, under an
 * ORDERING GUARD: the snapshot is read once, as early in discovery as
 * possible, and its title is accepted ONLY when the read completed BEFORE
 * the matched run's createdAt — a run can repoint the automation only after
 * it exists, so such a read cannot carry this run's mid-run /new repoint.
 * A read completing at/after the run's creation (late first read, retry
 * after a failure, slow CLI) is rejected (bridge.mirror_pinned_chat_rejected):
 * no fallback rather than a possibly-wrong attach. Limitation: a DIFFERENT
 * concurrent rotate run could repoint the automation between the forward and
 * the snapshot read; that window is not closed here (the pre-forward resolver
 * on the production path has the same exposure). Session names are only ever
 * accepted by EXACT title equality, never by a "Feishu: 新会话 …" prefix: a
 * freshly rotated stray chat's session shares that prefix and is another
 * concurrent run's file. Note the shipped wiring always resolves a target
 * pre-forward (expected), so this discovery path is latent, not production-live.
 *
 * Hard backstop (StaleCardBackstop): ANY pre-created card still running
 * MIRROR_STALE_MS (default 10 min) after its forward is finalized done with a
 * short note — a card can never sit at 正在回复… forever, whatever failed.
 *
 * Ownership: while the mirror is active it owns the card content —
 * CardService ignores /card/update from the API (the agent must not stream
 * into the same card; the webhook body carries mirrored:true and the prompt
 * tells the run to just answer normally). An external /card/final or stop
 * button still wins: the mirror sees the final status and stands down.
 *
 * Ending: the run's status from `automations runs` is authoritative
 * (completed → done with the last assistant text, failed → failed with the
 * reason). Backstops: the session file stops growing for idleEndMs, or the
 * card is finalized externally. If no session file appears within
 * discoveryTimeoutMs the mirror logs bridge.mirror_unavailable, releases the
 * card (today's behaviour: the agent may drive it again) and keeps watching
 * the run outcome so the card still ends final, from the run's output
 * snapshot. A card is never left saying 正在回复… because of the mirror.
 */
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { CARD_MAX_BYTES, fitCardBody, renderStepLines, type CardFinalStatus, type CardStep } from "./card.ts";
import type { CardService } from "./card-kit.ts";
import { callOrca, type OrcaRunner } from "./orca-cli.ts";

/** Default poll interval: one tail + render pass every 1.5s. */
export const DEFAULT_MIRROR_POLL_MS = 1_500;
/** Give the run this long to produce a session file before falling back. */
export const DEFAULT_MIRROR_DISCOVERY_TIMEOUT_MS = 10_000;
/** Session file silent this long = the run is over (backstop; long tool calls write nothing). */
export const DEFAULT_MIRROR_IDLE_END_MS = 90_000;
/** A card still running this long after its forward is finalized by the stale backstop. */
export const DEFAULT_MIRROR_STALE_MS = 600_000;
/** Render at most this many tool steps (the newest ones). */
export const DEFAULT_MIRROR_MAX_STEPS = 12;
/** Refresh the run status every Nth tick (each refresh spawns the orca CLI). */
export const DEFAULT_MIRROR_STATUS_EVERY_TICKS = 4;

/** pi's session directory name for an agent cwd: /a/b -> --a-b-- under ~/.pi/agent/sessions. */
export function sessionsDirForCwd(cwd: string, home: string = homedir()): string {
  const slug = `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`;
  return join(home, ".pi", "agent", "sessions", slug);
}

// ---------------------------------------------------------------------------
// Filesystem seam (fake in tests)
// ---------------------------------------------------------------------------

export type MirrorFileStat = { name: string; mtimeMs: number; size: number };

export type MirrorFs = {
  list: (dir: string) => Promise<MirrorFileStat[]>;
  /** Up to `length` bytes from `start`; a short read means EOF. */
  read: (path: string, start: number, length: number) => Promise<Buffer>;
};

export function createNodeMirrorFs(): MirrorFs {
  return {
    list: async (dir) => {
      const names = await readdir(dir);
      const files: MirrorFileStat[] = [];
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        try {
          const info = await stat(join(dir, name));
          if (info.isFile()) files.push({ name, mtimeMs: info.mtimeMs, size: info.size });
        } catch {
          // vanished between readdir and stat: not a candidate
        }
      }
      return files;
    },
    read: async (path, start, length) => {
      const handle = await open(path, "r");
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Run lookup seam (orca automations runs; fake in tests)
// ---------------------------------------------------------------------------

export type MirrorRun = {
  id: string;
  title: string;
  status: string;
  chatSessionId?: string;
  createdAt?: number;
  startedAt?: number;
  /** Webhook event subject = the forwarded message_id. */
  subject?: string;
  error?: string;
  /** outputSnapshot.content: the run's final answer, captured by Orca. */
  output?: string;
};

export type RunsLookup = () => Promise<MirrorRun[]>;

/** The title of one Orca chat, by its chatSessionId (undefined when unknown). */
export type ChatTitleLookup = (chatSessionId: string) => Promise<string | undefined>;

type RawRun = {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  chatSessionId?: unknown;
  createdAt?: unknown;
  startedAt?: unknown;
  error?: unknown;
  outputSnapshot?: { content?: unknown };
  event?: { subject?: unknown };
};

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorText(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object") {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return undefined;
}

/** `orca automations runs --limit 50 [--id <automation>]` → recent runs, newest first. */
export function createOrcaRunsLookup(run: OrcaRunner, automationId?: string): RunsLookup {
  return async () => {
    const args = ["automations", "runs", "--limit", "50"];
    if (automationId) args.push("--id", automationId);
    const result = await callOrca<{ runs?: RawRun[] }>(run, args);
    const items = Array.isArray(result.runs) ? result.runs : [];
    return items
      .filter((item) => str(item.id) && str(item.title))
      .map((item) => ({
        id: str(item.id)!,
        title: str(item.title)!,
        status: str(item.status) ?? "unknown",
        ...(str(item.chatSessionId) ? { chatSessionId: str(item.chatSessionId) } : {}),
        ...(num(item.createdAt) !== undefined ? { createdAt: num(item.createdAt) } : {}),
        ...(num(item.startedAt) !== undefined ? { startedAt: num(item.startedAt) } : {}),
        ...(str(item.event?.subject) ? { subject: str(item.event!.subject) } : {}),
        ...(errorText(item.error) ? { error: errorText(item.error) } : {}),
        ...(str(item.outputSnapshot?.content) ? { output: str(item.outputSnapshot!.content) } : {}),
      }));
  };
}

// ---------------------------------------------------------------------------
// Chat title seam (orca bot chats; fake in tests)
// ---------------------------------------------------------------------------

/**
 * The run chat's title via `orca bot chats --bot <name> --json`. pi names a
 * session after its chat's title: a run-created chat is titled after the run
 * (so the run title matches), but after /new rotates the automation into a
 * fresh chat ("Feishu: 新会话 …") only the chat title matches the session file.
 */
export function createOrcaChatTitleLookup(run: OrcaRunner, botName: string): ChatTitleLookup {
  return async (chatSessionId) => {
    const result = await callOrca<{ chats?: { id?: unknown; title?: unknown }[] }>(run, ["bot", "chats", "--bot", botName]);
    const chats = Array.isArray(result.chats) ? result.chats : [];
    const chat = chats.find((item) => str(item.id) === chatSessionId);
    return str(chat?.title);
  };
}

// ---------------------------------------------------------------------------
// Automation chat seam (orca automations list; fake in tests)
// ---------------------------------------------------------------------------

/** The chat an automation is pinned to, from its CONFIG (bot.chat). */
export type AutomationChat = { sessionId: string; title?: string };

/** undefined when the automation has no pinned chat (fresh chat per run, or older Orca). */
export type AutomationChatLookup = () => Promise<AutomationChat | undefined>;

/**
 * The pinned chat via `orca automations list --json` → the automation's
 * `bot.chat = { sessionId, title }`. This is authoritative for where the NEXT
 * run goes: right after /new repoints the automation (`--runs-in chat:<id>`)
 * the latest run still carries the OLD chatSessionId, so run history must not
 * be used to pre-resolve the mirror target. A fresh-chat-per-run automation
 * (no bot.chat) yields undefined — there is nothing to pre-resolve then.
 */
export function createOrcaAutomationChatLookup(run: OrcaRunner, automationId: string): AutomationChatLookup {
  return async () => {
    const result = await callOrca<{
      automations?: { id?: unknown; bot?: { runsIn?: unknown; chat?: { sessionId?: unknown; title?: unknown } } }[];
    }>(run, ["automations", "list"]);
    const items = Array.isArray(result.automations) ? result.automations : [];
    const automation = items.find((item) => str(item.id) === automationId);
    const sessionId = str(automation?.bot?.chat?.sessionId);
    if (!sessionId) return undefined;
    const title = str(automation?.bot?.chat?.title);
    return { sessionId, ...(title ? { title } : {}) };
  };
}

// ---------------------------------------------------------------------------
// Rendering (pure)
// ---------------------------------------------------------------------------

export type MirrorStep = CardStep;

/** Display cap for a tool hint (was 100 raw chars; the hint is now compacted first). */
const HINT_MAX_CHARS = 60;

/** A uuid (full or truncated), a long hex digest, or a long base62-ish id. */
function isIdToken(token: string): boolean {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(token)) return true;
  if (/^[0-9a-f]{16,}$/i.test(token)) return true;
  return /^[A-Za-z0-9]{24,}$/.test(token) && /[0-9]/.test(token);
}

/** A long path argument (short paths like `/a/b.ts` stay visible). URLs are kept. */
function isLongPathToken(token: string): boolean {
  return token.includes("/") && token.length > 24 && !/^https?:\/\//i.test(token);
}

/**
 * Collapse an id/path token to `…`. A LONE path arg (the read tool's file) keeps
 * its basename (`…/card.ts`) — collapsing it to a bare `…` would say nothing.
 */
function collapseIdOrPath(token: string, lone: boolean): string {
  if (lone && token.includes("/")) {
    const base = token.split("/").filter(Boolean).pop();
    if (base) return `…/${base}`;
  }
  return "…";
}

/**
 * One compact argument hint, DISPLAY ONLY (the tool still receives the raw
 * args): the command name plus its first meaningful argument(s) — up to three
 * leading non-flag tokens, or the first non-flag argument when the command is
 * followed by flags (`rg -n reaction src` → `rg reaction …`). Long ids/paths/
 * uuids collapse to `…`, whitespace collapses, anything dropped is marked with
 * a trailing `…`, and the whole hint is capped at ~60 chars.
 */
export function compactToolHint(args: unknown): string {
  const record = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const preferred = ["command", "path", "file_path", "filePath", "query", "pattern", "url"];
  let raw = "";
  for (const key of preferred) {
    if (typeof record[key] === "string" && (record[key] as string).trim()) {
      raw = record[key] as string;
      break;
    }
  }
  if (!raw) {
    for (const value of Object.values(record)) {
      if (typeof value === "string" && value.trim()) {
        raw = value;
        break;
      }
    }
  }
  if (!raw) {
    if (Object.keys(record).length === 0) return "";
    try {
      raw = JSON.stringify(record) ?? "";
    } catch {
      raw = "";
    }
  }
  const line = raw.replace(/\s+/g, " ").trim();
  if (!line) return "";
  const tokens = line.split(" ");
  const kept: string[] = [];
  let i = 0;
  for (; i < tokens.length && kept.length < 3; i += 1) {
    const token = tokens[i]!;
    if (i > 0 && token.startsWith("-")) break; // flags end the meaningful prefix
    if (isIdToken(token) || isLongPathToken(token)) {
      kept.push(collapseIdOrPath(token, tokens.length === 1));
      i += 1;
      break;
    }
    kept.push(token);
  }
  let dropped = i < tokens.length;
  if (kept.length === 1 && dropped && !kept[0]!.startsWith("…")) {
    // Only the command survived (its first arg is a flag): take the first
    // non-flag token as the first meaningful argument, best effort.
    const arg = tokens.slice(i).find((t) => !t.startsWith("-"));
    if (arg) kept.push(isIdToken(arg) || isLongPathToken(arg) ? "…" : arg);
  }
  let hint = kept.join(" ");
  if (dropped && !hint.endsWith("…")) hint += " …";
  return hint.length > HINT_MAX_CHARS ? `${hint.slice(0, HINT_MAX_CHARS - 1)}…` : hint;
}

/**
 * Progress section (newest last, capped) + assistant text blocks as body
 * markdown. The text is fitted into the bytes the progress section leaves, so
 * the whole card stays under the CardKit limit even for a very long run.
 * RUNNING-frame policy (both pushRender callers): once a turn has steps they
 * pass texts:[] — the running card shows ONLY the steps and the answer appears
 * once, in the final style-A card. A turn with NO steps passes its growing
 * text (the deliberate fallback: otherwise the card would sit at 「正在回复…」
 * with nothing to show).
 */
export function renderMirrorBody(input: { steps: MirrorStep[]; texts: string[]; maxSteps: number }): string {
  const progress = renderStepLines(input.steps, input.maxSteps);
  const text = input.texts.join("\n\n");
  if (!progress) return text;
  if (!text) return progress;
  // fitCardBody measures the full running-card JSON (~700B overhead); keep a margin.
  const budget = Math.max(CARD_MAX_BYTES - Buffer.byteLength(progress, "utf8") - 1024, 1024);
  return `${progress}\n\n---\n\n${fitCardBody(text, budget).text}`;
}

/**
 * The FINAL card is structured (style A, buildFinalCard in card.ts): the steps
 * live in a collapsed panel, the answer is one markdown element. The budget
 * rule renderFinalMirrorBody used to enforce here now lives in buildFinalCard:
 * drop the OLDEST steps first, never cut the answer to make room.
 */

/** session_info.name from the head of a session file (it sits in the first lines). */
export function sessionInfoName(head: Buffer): string | undefined {
  const text = head.toString("utf8");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; name?: unknown };
      if (entry.type === "session_info" && typeof entry.name === "string") return entry.name;
    } catch {
      // partial last line of the head window: keep scanning complete lines
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Current context usage: one tail read of the chat's pi session file
// ---------------------------------------------------------------------------

/**
 * The CURRENT context size (tokens) + model from a pi session JSONL.
 * `orca agent read` does not expose usage, so the file is the only source.
 * ok:false carries WHY (the caller logs bridge.context_usage_unavailable and
 * drops the 上下文 footer item — never a placeholder, never a guess).
 */
export type ContextUsageResult =
  | { ok: true; tokens: number; model?: string }
  | { ok: false; reason: string };

/** One tail read window: the newest assistant entry (with usage) sits at the end. */
const CONTEXT_TAIL_BYTES = 512 * 1024;
/** Discovery mode tail-reads at most this many same-title candidates (newest mtime first). */
const CONTEXT_MAX_CANDIDATES = 8;

/**
 * Read the context usage for ONE turn, once (the caller caches per turn).
 * Discovery mode (no filePath): session files whose session_info.name EQUALS
 * the chat title, then FRESHNESS BEFORE AMBIGUITY — a rotated/reused chat can
 * leave several same-title files, but only the live turn's file has usage at/
 * after the turn start, so the fresh candidates are counted first (work capped
 * at the 8 newest by mtime): one survivor wins, zero → the stale/absent reason,
 * two or more → ambiguous. Attached mode (filePath, the run mirror's resolved
 * file): that file directly, no second title discovery. Either way the file's
 * LAST usage must not be older than the turn being reported (2s grace, same as
 * the mirror's history skip).
 * Model: the last model_change entry in the tail, else the last assistant
 * message's model id; absent → undefined (the caller may fall back to a preset).
 */
export async function readContextUsage(options: {
  sessionsDir: string;
  title: string;
  turnStartMs: number;
  /** A file the caller already resolved (the mirror's attached file). */
  filePath?: string;
  fs?: MirrorFs;
}): Promise<ContextUsageResult> {
  const fs = options.fs ?? createNodeMirrorFs();
  let files: MirrorFileStat[];
  try {
    files = (await fs.list(options.sessionsDir)).filter((file) => file.name.endsWith(".jsonl"));
  } catch (error) {
    return { ok: false, reason: `sessions directory unreadable: ${errorMessage(error)}` };
  }
  if (options.filePath) {
    const target = files.find((file) => file.name === basename(options.filePath!));
    if (!target) return { ok: false, reason: "the attached session file is gone" };
    return readUsageTail(fs, options.sessionsDir, target, options.turnStartMs);
  }
  const title = options.title.trim();
  if (!title) return { ok: false, reason: "no chat title to match" };
  const matches: MirrorFileStat[] = [];
  for (const file of [...files].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    let head: Buffer;
    try {
      head = await fs.read(join(options.sessionsDir, file.name), 0, 16_384);
    } catch {
      continue;
    }
    if (sessionInfoName(head) === title) matches.push(file);
  }
  if (matches.length === 0) return { ok: false, reason: `no session file named "${title}"` };
  // Freshness BEFORE ambiguity: namesake files from rotated chats are stale,
  // the live turn's file is the one whose last usage is not older than the turn.
  const fresh: ContextUsageResult[] = [];
  let firstFailure: Extract<ContextUsageResult, { ok: false }> | undefined;
  for (const file of matches.slice(0, CONTEXT_MAX_CANDIDATES)) {
    const result = await readUsageTail(fs, options.sessionsDir, file, options.turnStartMs);
    if (result.ok) fresh.push(result);
    else firstFailure ??= result;
  }
  if (fresh.length === 1) return fresh[0]!;
  if (fresh.length > 1) {
    return { ok: false, reason: `ambiguous: ${fresh.length} fresh session files share the title "${title}"` };
  }
  // Zero fresh survivors: a lone match keeps its exact failure reason; several
  // namesakes report the survivor count so the omit stays diagnosable.
  if (matches.length === 1) return firstFailure!;
  return {
    ok: false,
    reason: `no fresh candidate among ${matches.length} same-title files (${firstFailure?.reason ?? "usage unreadable"})`,
  };
}

/** One cheap tail read of a candidate file + the usage/model parse. */
async function readUsageTail(fs: MirrorFs, sessionsDir: string, file: MirrorFileStat, turnStartMs: number): Promise<ContextUsageResult> {
  const start = Math.max(0, file.size - CONTEXT_TAIL_BYTES);
  let tail: Buffer;
  try {
    tail = await fs.read(join(sessionsDir, file.name), start, CONTEXT_TAIL_BYTES);
  } catch (error) {
    return { ok: false, reason: `session tail unreadable: ${errorMessage(error)}` };
  }
  return parseContextTail(tail, start > 0, turnStartMs);
}

/**
 * The last assistant usage + the last model from a tail window. A partial
 * first line (the window cut mid-line) is dropped; unparseable lines are
 * skipped. Usage tokens: totalTokens when pi wrote it, else input+cacheRead+
 * cacheWrite (the prompt side of the last request).
 */
function parseContextTail(tail: Buffer, dropFirstLine: boolean, turnStartMs: number): ContextUsageResult {
  let text = tail.toString("utf8");
  if (dropFirstLine) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline < 0) return { ok: false, reason: "no complete line in the session tail" };
    text = text.slice(firstNewline + 1);
  }
  let usage: { tokens: number; tsMs: number } | undefined;
  let modelChange: string | undefined;
  let assistantModel: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: {
      type?: unknown;
      timestamp?: unknown;
      modelId?: unknown;
      message?: { role?: unknown; model?: unknown; usage?: unknown };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // partial last line of a live file: skip it
    }
    if (entry?.type === "model_change" && typeof entry.modelId === "string" && entry.modelId.trim()) {
      modelChange = entry.modelId.trim();
      continue;
    }
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const message = entry.message;
    if (typeof message.model === "string" && message.model.trim()) assistantModel = message.model.trim();
    const raw = message.usage;
    if (!raw || typeof raw !== "object") continue;
    const fields = raw as Record<string, unknown>;
    const finite = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const total = finite(fields.totalTokens);
    const input = finite(fields.input);
    const cacheRead = finite(fields.cacheRead);
    const cacheWrite = finite(fields.cacheWrite);
    const tokens = total ?? (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined
      ? (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : undefined);
    if (tokens === undefined || tokens < 0) continue;
    const tsMs = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
    usage = { tokens, tsMs };
  }
  if (!usage) return { ok: false, reason: "no usage entry in the session tail" };
  if (!Number.isFinite(usage.tsMs)) return { ok: false, reason: "the newest usage has no timestamp" };
  if (usage.tsMs < turnStartMs - 2_000) return { ok: false, reason: "the newest usage is older than the turn" };
  const model = modelChange ?? assistantModel;
  return { ok: true, tokens: usage.tokens, ...(model ? { model } : {}) };
}

// ---------------------------------------------------------------------------
// The mirror
// ---------------------------------------------------------------------------

export type RunMirrorOptions = {
  cardId: string;
  /** The forwarded mention; matches the run's webhook event subject. */
  messageId: string;
  /** When the forward went out; entries older than this are resumed history. */
  forwardTimeMs: number;
  sessionsDir: string;
  cards: CardService;
  runs: RunsLookup;
  /** The Orca bot name for the final card's header/footer (config.botName). */
  botName?: string;
  /**
   * The file resolveMirrorTarget already resolved BEFORE the forward. When
   * present the mirror attaches to it immediately (source=resolver) and never
   * runs the title-matching discovery — a second independent discovery could
   * fail on timing where the resolver succeeded. The run is still looked up
   * for status/last text; if it never appears the file's idle backstop ends
   * the card (bridge.mirror_run_unknown, the mirror stays attached).
   */
  expected?: { filePath: string; sessionName?: string };
  /** The run chat's title; accepted as a session name too (/new rotation). */
  chatTitleFor?: ChatTitleLookup;
  /**
   * The automation's pinned chat (bot.chat); its title is accepted as a
   * session name in the discovery fallback while the run record has no
   * chatSessionId yet (webhook runs get it assigned lazily), under the
   * ordering guard in orderedPinnedChatTitle (read must complete before the
   * run's createdAt). Discovery-only: never read in the mirroring phase.
   */
  automationChatFor?: AutomationChatLookup;
  log: (event: string, data?: Record<string, unknown>) => void;
  fs?: MirrorFs;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  discoveryTimeoutMs?: number;
  idleEndMs?: number;
  maxSteps?: number;
  /** Render thinking blocks as progress lines (default off). */
  includeThinking?: boolean;
  statusEveryTicks?: number;
  /** The mirror finalized the card itself: settle the mention's ack reaction. */
  onFinal?: (outcome: "done" | "failed") => void;
};

type Phase = "discovering" | "mirroring" | "fallback" | "ended";

/** Keep the in-memory transcript bounded; the card only shows the tail anyway. */
const MAX_KEPT_STEPS = 500;
const MAX_KEPT_TEXT_CHARS = 100_000;

export class RunMirror {
  private readonly options: RunMirrorOptions;
  private readonly fs: MirrorFs;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly idleEndMs: number;
  private readonly maxSteps: number;
  private readonly statusEveryTicks: number;

  private phase: Phase = "discovering";
  private stopped = false;
  private ticks = 0;
  private run?: MirrorRun;
  private titles = new Set<string>();
  /** The chatSessionId the titles set was built for ("" = the run had none). */
  private titlesChatKey?: string;
  /** First successful pinned-chat snapshot, with the time the read COMPLETED. */
  private automationChat?: AutomationChat;
  private automationChatReadAtMs?: number;
  private automationChatTried = false;
  private pinnedRejectionLogged = false;
  private filePath?: string;
  /** The attached session file's session_info.name (the chat title) — footer. */
  private sessionName?: string;
  /** The model id from the newest assistant message entry, when pi wrote one. */
  private model?: string;
  /** The finalize-time context usage read, cached per turn (one tail read). */
  private contextUsage?: ContextUsageResult;
  private offset = 0;
  private pending: Buffer = Buffer.alloc(0);
  private lastGrowthMs: number;
  private readonly steps: MirrorStep[] = [];
  private readonly texts: string[] = [];
  private lastTurnTexts: string[] = [];
  private skippedLines = 0;
  private runUnknownLogged = false;

  constructor(options: RunMirrorOptions) {
    this.options = options;
    this.fs = options.fs ?? createNodeMirrorFs();
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.pollMs = options.pollMs ?? DEFAULT_MIRROR_POLL_MS;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? DEFAULT_MIRROR_DISCOVERY_TIMEOUT_MS;
    this.idleEndMs = options.idleEndMs ?? DEFAULT_MIRROR_IDLE_END_MS;
    this.maxSteps = options.maxSteps ?? DEFAULT_MIRROR_MAX_STEPS;
    this.statusEveryTicks = options.statusEveryTicks ?? DEFAULT_MIRROR_STATUS_EVERY_TICKS;
    this.lastGrowthMs = options.forwardTimeMs;
    // From now on the mirror owns the card content; API updates are ignored
    // until the mirror ends (released on every terminal path below).
    options.cards.claimMirror(options.cardId);
    // The stop button repaints through this live view: same style-A card.
    options.cards.setTurnContext(options.cardId, () => ({
      elapsedMs: this.now() - options.forwardTimeMs,
      steps: this.steps,
      maxSteps: this.maxSteps,
      answer: firstNonBlank(this.lastTurnTexts.join("\n\n"), this.texts.join("\n\n"), this.run?.output, noTextLine("stopped")),
      ...(options.botName ? { botName: options.botName } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.sessionName ? { sessionTitle: this.sessionName } : {}),
    }));
    if (options.expected) {
      // The resolver already found the file before the forward: attach to it
      // directly, no second discovery (which could fail on timing/ordering).
      this.filePath = options.expected.filePath;
      this.sessionName = options.expected.sessionName;
      this.phase = "mirroring";
      this.lastGrowthMs = this.now();
      this.log("bridge.mirror_attached", {
        file: basename(options.expected.filePath),
        filePath: options.expected.filePath,
        ...(options.expected.sessionName ? { sessionName: options.expected.sessionName } : {}),
        source: "resolver",
      });
    }
  }

  /** Poll until the run ends. Never throws: every failure is logged. */
  async start(): Promise<void> {
    try {
      while (!this.stopped && this.phase !== "ended") {
        try {
          await this.tick();
        } catch (error) {
          this.log("bridge.mirror_error", { error: errorMessage(error) });
        }
        if (!this.active) break;
        await this.sleep(this.pollMs);
      }
    } finally {
      this.options.cards.releaseMirror(this.options.cardId);
    }
  }

  /** Stop polling (bridge shutdown / explicit cancel). The card is left as is. */
  stop(): void {
    this.stopped = true;
    this.phase = "ended";
    this.options.cards.releaseMirror(this.options.cardId);
  }

  get active(): boolean {
    return this.phase !== "ended" && !this.stopped;
  }

  /** One poll pass. Public so tests can drive it with a fake clock. */
  async tick(): Promise<void> {
    if (!this.active) return;
    this.ticks++;
    const now = this.now();

    if (this.phase === "discovering") {
      if (now - this.options.forwardTimeMs > this.discoveryTimeoutMs) {
        this.log("bridge.mirror_unavailable", {
          sessionsDir: this.options.sessionsDir,
          waitedMs: now - this.options.forwardTimeMs,
          runFound: Boolean(this.run),
          note: "no session file matched; the agent may drive the card again, the run outcome is still watched",
          ...(await this.discoveryDiagnostics()),
        });
        this.options.cards.releaseMirror(this.options.cardId);
        this.phase = "fallback";
      } else {
        await this.discover();
        if (this.phase === "discovering") return;
      }
    }

    if (this.phase === "fallback") {
      await this.watchRunEnd();
      return;
    }

    // mirroring: an external final (agent /card/final or the stop button) wins.
    if (!this.cardRunning()) {
      this.end("card_finalized_externally");
      return;
    }
    await this.readNewLines();
    await this.pushRender();
    await this.checkRunEnd(now);
  }

  // -- discovery ------------------------------------------------------------

  private async discover(): Promise<void> {
    if (!this.run) {
      await this.findRun();
    } else {
      // A webhook run's chatSessionId can appear AFTER the first snapshot:
      // refresh EVERY discovery tick (the window is ~10s; a statusEveryTicks
      // throttle would miss ids assigned later than ~6s).
      await this.refreshDiscoveryRun();
    }
    // Read the pinned-chat snapshot while it can still be ordered before the
    // run: a run repoints the automation only after it exists, so a read that
    // completes before the run's creation cannot carry this run's repoint.
    // Skipped when the run already names its own chat, or when a read could no
    // longer complete before the run's creation (ensureAutomationChatSnapshot).
    const snapshotBefore = this.automationChatReadAtMs;
    await this.ensureAutomationChatSnapshot();
    if (this.run && !this.run.chatSessionId && this.automationChatReadAtMs !== snapshotBefore) {
      // The snapshot arrived after findRun built the titles: reconsider them.
      // No chatSessionId means the run-title grouping is empty, so [] is exact.
      await this.buildTitles(this.run, []);
    }
    if (!this.run) return;

    let files: MirrorFileStat[];
    try {
      files = await this.fs.list(this.options.sessionsDir);
    } catch {
      return; // directory not there (yet): try again next tick
    }
    // A reused chat's session file was created long before this forward and
    // pi appends to the SAME file on resume; it may even sit idle through the
    // run's cold start. File age/creation/mtime is NEVER a rejection criterion
    // — the title match (scoped to the run's chat) picks the file, newest
    // mtime first so a live file wins over an abandoned namesake.
    const candidates = files
      .filter((file) => file.name.endsWith(".jsonl"))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const file of candidates) {
      const path = join(this.options.sessionsDir, file.name);
      let head: Buffer;
      try {
        head = await this.fs.read(path, 0, 16_384);
      } catch {
        continue;
      }
      const name = sessionInfoName(head);
      if (name && this.titles.has(name)) {
        this.filePath = path;
        this.sessionName = name;
        this.phase = "mirroring";
        this.lastGrowthMs = this.now();
        this.log("bridge.mirror_attached", { file: file.name, runTitle: this.run.title, sessionName: name, source: "discovery" });
        return;
      }
    }
  }

  /**
   * Explain a discovery timeout: the titles it matched against, how many
   * jsonl files were there, and the newest 3 names with the session_info name
   * each parsed to. Never file bodies — names only.
   */
  private async discoveryDiagnostics(): Promise<Record<string, unknown>> {
    const titles = [...this.titles];
    let files: MirrorFileStat[];
    try {
      files = (await this.fs.list(this.options.sessionsDir)).filter((file) => file.name.endsWith(".jsonl"));
    } catch (error) {
      return { titles, jsonlFiles: 0, newest: [], listError: errorMessage(error) };
    }
    const newest: { file: string; sessionName: string | null }[] = [];
    for (const file of files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 3)) {
      let sessionName: string | null = null;
      try {
        const head = await this.fs.read(join(this.options.sessionsDir, file.name), 0, 16_384);
        sessionName = sessionInfoName(head) ?? null;
      } catch {
        // unreadable head: the name stays unknown
      }
      newest.push({ file: file.name, sessionName });
    }
    return { titles, jsonlFiles: files.length, newest };
  }

  /** Match the forwarded message to its run; collect every title sharing its chat. */
  private async findRun(): Promise<void> {
    let runs: MirrorRun[];
    try {
      runs = await this.options.runs();
    } catch (error) {
      this.log("bridge.mirror_runs_failed", { error: errorMessage(error) });
      return;
    }
    const matches = runs
      .filter(
        (run) =>
          run.subject === this.options.messageId &&
          (run.createdAt ?? run.startedAt ?? 0) >= this.options.forwardTimeMs - 10_000,
      )
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const run = matches[0];
    if (!run) return;
    this.run = run;
    // Titles only matter to discovery; in mirroring/fallback (e.g. refreshRun
    // finding the run late) building them would spawn lookups nobody reads.
    if (this.phase === "discovering") await this.buildTitles(run, runs);
  }

  /**
   * Read the automation's pinned chat ONCE, as early in discovery as possible.
   * A retry after a failed read is only attempted while it can still complete
   * before the matched run's creation — afterwards no read can be ordered
   * before the run's mid-run repoint, so none is attempted. Never called in
   * the mirroring phase: discover() is the only caller.
   */
  private async ensureAutomationChatSnapshot(): Promise<void> {
    if (!this.options.automationChatFor || this.automationChatTried) return;
    if (this.run?.chatSessionId) return; // the run's own chat is authoritative
    if (this.run) {
      const runStart = this.run.createdAt ?? this.run.startedAt;
      if (runStart === undefined || this.now() >= runStart) return; // too late to order
    }
    this.automationChatTried = true;
    try {
      const chat = await this.options.automationChatFor();
      this.automationChat = chat;
      this.automationChatReadAtMs = this.now();
    } catch (error) {
      this.automationChatTried = false; // retry only while still orderable
      this.log("bridge.mirror_automation_chat_failed", { error: errorMessage(error) });
    }
  }

  /**
   * The cached pinned-chat title, ONLY when the read completed before the run
   * existed (createdAt, else startedAt): the run repoints the automation only
   * while it runs, so an earlier read cannot carry this run's repoint. A read
   * completing at/after that point may name the NEXT run's freshly rotated
   * chat — it is rejected, not guessed around.
   */
  private orderedPinnedChatTitle(run: MirrorRun): string | undefined {
    const title = this.automationChat?.title;
    if (!title || this.automationChatReadAtMs === undefined) return undefined;
    const runStart = run.createdAt ?? run.startedAt;
    if (runStart !== undefined && this.automationChatReadAtMs < runStart) return title;
    if (!this.pinnedRejectionLogged) {
      this.pinnedRejectionLogged = true;
      this.log("bridge.mirror_pinned_chat_rejected", {
        title,
        readAtMs: this.automationChatReadAtMs,
        runCreatedAt: runStart ?? null,
        note: "pinned-chat read completed at/after the run's creation: a mid-run /new repoint may have swapped it, so it is not accepted",
      });
    }
    return undefined;
  }

  /** Refresh the matched run during discovery; rebuild titles when its chat changes. */
  private async refreshDiscoveryRun(): Promise<void> {
    let runs: MirrorRun[];
    try {
      runs = await this.options.runs();
    } catch (error) {
      this.log("bridge.mirror_runs_failed", { error: errorMessage(error) });
      return;
    }
    const fresh = runs.find((run) => run.id === this.run!.id);
    if (!fresh) return;
    this.run = fresh;
    const key = fresh.chatSessionId ?? "";
    if (key !== this.titlesChatKey || !fresh.chatSessionId) {
      await this.buildTitles(fresh, runs);
    }
  }

  /**
   * The session names accepted for this run, by EXACT equality only:
   *  - every run title sharing the run's chatSessionId (resumed session files),
   *  - the run's own title,
   *  - the run chat's title (pi names sessions after the chat; /new rotation),
   *  - while the run has NO chatSessionId: the pinned-chat snapshot's title,
   *    but only under the ordering guard (orderedPinnedChatTitle) — a read
   *    that completed before the run existed cannot carry this run's mid-run
   *    /new repoint. Once the run's own chatSessionId is known it wins, and
   *    the pinned-chat fallback drops out.
   * Never a "Feishu: 新会话 …" prefix match: a stray rotated chat's session
   * shares that prefix and belongs to another concurrent run. No CLI call is
   * made here: the snapshot is read by ensureAutomationChatSnapshot.
   */
  private async buildTitles(run: MirrorRun, runs: MirrorRun[]): Promise<void> {
    this.titles = new Set(
      runs.filter((other) => run.chatSessionId && other.chatSessionId === run.chatSessionId).map((other) => other.title),
    );
    this.titles.add(run.title);
    this.titlesChatKey = run.chatSessionId ?? "";
    if (run.chatSessionId) {
      if (this.options.chatTitleFor) {
        try {
          const title = await this.options.chatTitleFor(run.chatSessionId);
          if (title) this.titles.add(title);
        } catch (error) {
          this.log("bridge.mirror_chat_title_failed", { error: errorMessage(error) });
        }
      }
      return;
    }
    const pinnedTitle = this.orderedPinnedChatTitle(run);
    if (pinnedTitle) this.titles.add(pinnedTitle);
  }

  // -- tailing ---------------------------------------------------------------

  private async readNewLines(): Promise<void> {
    if (!this.filePath) return;
    let chunk: Buffer;
    try {
      chunk = await this.fs.read(this.filePath, this.offset, 1024 * 1024);
    } catch (error) {
      this.log("bridge.mirror_read_failed", { error: errorMessage(error) });
      return;
    }
    if (chunk.length === 0) return;
    this.lastGrowthMs = this.now();
    this.offset += chunk.length;
    const data = Buffer.concat([this.pending, chunk]);
    const lastNewline = data.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      // mid-write: keep the partial line for the next poll
      this.pending = data;
      return;
    }
    this.pending = Buffer.from(data.subarray(lastNewline + 1));
    for (const line of data.subarray(0, lastNewline).toString("utf8").split("\n")) {
      this.consumeLine(line);
    }
  }

  private consumeLine(line: string): void {
    if (!line.trim()) return;
    let entry: { type?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      this.skippedLines++; // unparseable line: skip it, keep going
      return;
    }
    if (entry?.type !== "message") return;
    const ts = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
    // A resumed session file carries earlier runs' history: never re-render it.
    if (Number.isFinite(ts) && ts < this.options.forwardTimeMs - 2_000) return;
    const message = entry.message;
    // system (MEMORY) and user (webhook payload) messages are NEVER rendered;
    // toolResult output is not rendered either (the step line is enough).
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
    // pi writes the model id on assistant message entries — the footer uses it.
    const model = (message as { model?: unknown }).model;
    if (typeof model === "string" && model.trim()) this.model = model.trim();

    const turnTexts: string[] = [];
    for (const raw of message.content) {
      const block = raw as { type?: unknown; name?: unknown; arguments?: unknown; text?: unknown; thinking?: unknown };
      if (block?.type === "toolCall" && typeof block.name === "string") {
        this.steps.push({ name: block.name, hint: compactToolHint(block.arguments) });
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        this.texts.push(block.text);
        turnTexts.push(block.text);
      } else if (
        block?.type === "thinking" &&
        this.options.includeThinking &&
        typeof block.thinking === "string" &&
        block.thinking.trim()
      ) {
        this.steps.push({ name: "thinking", hint: block.thinking.replace(/\s+/g, " ").trim().slice(0, 100) });
      }
    }
    if (turnTexts.length) this.lastTurnTexts = turnTexts;
    while (this.steps.length > MAX_KEPT_STEPS) this.steps.shift();
    let kept = this.texts.reduce((sum, text) => sum + text.length, 0);
    while (kept > MAX_KEPT_TEXT_CHARS && this.texts.length > 1) {
      kept -= this.texts.shift()!.length;
    }
  }

  private async pushRender(): Promise<void> {
    if (!this.steps.length && !this.texts.length) return;
    // RUNNING frames show ONLY the tool steps once the run has any: the
    // answer appears once, in the final style-A card (steps panel + answer).
    // Deliberate fallback: a pure-text run (no steps at all) keeps streaming
    // the growing text — otherwise the card would sit at 「正在回复…」 with
    // nothing to show until the run ends.
    const body = renderMirrorBody({
      steps: this.steps,
      texts: this.steps.length > 0 ? [] : this.texts,
      maxSteps: this.maxSteps,
    });
    try {
      await this.options.cards.update(this.options.cardId, body, "mirror");
    } catch (error) {
      this.log("bridge.mirror_update_failed", { error: errorMessage(error) });
    }
  }

  // -- ending ----------------------------------------------------------------

  private async checkRunEnd(now: number): Promise<void> {
    // With an expected target the run may not exist yet (or ever): keep trying
    // every tick until it is found, then refresh on the usual cadence.
    if (!this.run || this.ticks % this.statusEveryTicks === 0) await this.refreshRun();
    if (!this.run && !this.runUnknownLogged) {
      this.runUnknownLogged = true;
      this.log("bridge.mirror_run_unknown", {
        file: this.filePath,
        note: "run not found; staying attached to the resolved file, its idle backstop ends the card",
      });
    }
    const status = this.run?.status;
    if (status === "completed") {
      await this.finish("done");
      return;
    }
    if (status === "failed" || status === "error") {
      await this.finish("failed", this.run?.error ?? "the Orca run failed");
      return;
    }
    if (status === "cancelled" || status === "canceled" || status === "stopped") {
      await this.finish("stopped");
      return;
    }
    if (now - this.lastGrowthMs >= this.idleEndMs) {
      const hasText = this.lastTurnTexts.length > 0 || this.texts.length > 0;
      await this.finish(hasText ? "done" : "failed", hasText ? undefined : "the run ended without an answer (session went idle)");
    }
  }

  private async refreshRun(): Promise<void> {
    if (!this.run) {
      await this.findRun();
      return;
    }
    try {
      const runs = await this.options.runs();
      const fresh = runs.find((run) => run.id === this.run!.id);
      if (fresh) this.run = fresh;
    } catch (error) {
      this.log("bridge.mirror_runs_failed", { error: errorMessage(error) });
    }
  }

  /** Finalize the card from the mirrored transcript; the mirror's own end. */
  private async finish(status: CardFinalStatus, reason?: string): Promise<void> {
    // One last read so the final assistant turn is in before the card freezes.
    await this.readNewLines();
    if (!this.cardRunning()) {
      this.end("card_finalized_externally");
      return;
    }
    const usage = await this.resolveContextUsage();
    const model = this.model ?? (usage?.ok ? usage.model : undefined);
    const lastText = this.lastTurnTexts.join("\n\n") || this.texts.join("\n\n");
    let answer: string;
    if (status === "failed") {
      answer = `**Run failed**: ${nonBlank(reason) ?? "unknown error"}${nonBlank(lastText) ? `\n\n---\n\n${lastText}` : ""}`;
    } else {
      // Never an empty answer: a tool-only run has no assistant text, and the
      // output snapshot can be blank too — fall back to a neutral line naming
      // the outcome (the steps live in the collapsed panel, separately).
      answer = firstNonBlank(lastText, this.run?.output, noTextLine(status));
    }
    // Style A: the steps move into the collapsed panel, the answer stays one
    // markdown element; buildFinalCard enforces the byte budget (oldest steps
    // yield first, the answer is never cut to make room).
    try {
      await this.options.cards.finalStructured(this.options.cardId, {
        status,
        elapsedMs: this.now() - this.options.forwardTimeMs,
        steps: this.steps,
        maxSteps: this.maxSteps,
        answer,
        ...(reason ? { reason } : {}),
        ...(this.options.botName ? { botName: this.options.botName } : {}),
        ...(model ? { model } : {}),
        ...(usage?.ok ? { contextTokens: usage.tokens } : {}),
        ...(this.sessionName ? { sessionTitle: this.sessionName } : {}),
      });
    } catch (error) {
      // Leave the phase as is: the next tick retries, the card must end final.
      this.log("bridge.mirror_final_failed", { status, error: errorMessage(error) });
      return;
    }
    this.log("bridge.mirror_final", {
      status,
      steps: this.steps.length,
      textChars: answer.length,
      skippedLines: this.skippedLines,
      ...(reason ? { reason } : {}),
    });
    if (status === "done" || status === "failed") this.options.onFinal?.(status);
    this.end();
  }

  /**
   * The CURRENT context usage from the attached session file, read ONCE at
   * finalize (cached per turn). No attached file (fallback path) → undefined:
   * the 上下文 item is simply omitted, no guess. An unobtainable usage logs
   * one bridge.context_usage_unavailable line with the reason.
   */
  private async resolveContextUsage(): Promise<ContextUsageResult | undefined> {
    if (!this.filePath) return undefined;
    if (!this.contextUsage) {
      this.contextUsage = await readContextUsage({
        sessionsDir: this.options.sessionsDir,
        title: this.sessionName ?? "",
        turnStartMs: this.options.forwardTimeMs,
        filePath: this.filePath,
        fs: this.fs,
      });
      if (!this.contextUsage.ok) {
        this.log("bridge.context_usage_unavailable", { reason: this.contextUsage.reason });
      }
    }
    return this.contextUsage;
  }

  /**
   * No session file was found: the agent may drive the card again (ownership
   * released), but the run outcome is still watched so the card cannot stay
   * 正在回复… when the prompt told the run not to finalize it itself.
   */
  private async watchRunEnd(): Promise<void> {
    if (!this.cardRunning()) {
      this.end("card_finalized_externally");
      return;
    }
    if (this.ticks % this.statusEveryTicks === 0) await this.refreshRun();
    const status = this.run?.status;
    const terminal =
      status === "completed" || status === "failed" || status === "error" ||
      status === "cancelled" || status === "canceled" || status === "stopped";
    if (!terminal) {
      // Nothing to watch (the CLI never named a run): give up after a grace period.
      if (!this.run && this.now() - this.options.forwardTimeMs > this.discoveryTimeoutMs + 60_000) {
        this.end("run_unknown");
      }
      return;
    }
    const finalStatus: CardFinalStatus = status === "completed" ? "done" : status === "failed" || status === "error" ? "failed" : "stopped";
    // Never an empty body, and never overwrite a good agent-streamed one: after
    // mirror_unavailable released ownership the agent may have driven the card,
    // so an existing non-blank fullText wins over the output snapshot (which is
    // blank for a tool-only run, or whitespace).
    const streamed = nonBlank(this.options.cards.get(this.options.cardId).fullText);
    const answer =
      finalStatus === "failed"
        ? `**Run failed**: ${nonBlank(this.run?.error) ?? "the Orca run failed"}${streamed ? `\n\n---\n\n${streamed}` : nonBlank(this.run?.output) ? `\n\n---\n\n${this.run!.output}` : ""}`
        : streamed ?? firstNonBlank(this.run?.output, noTextLine(finalStatus));
    try {
      // No session file was found: there are no structured steps to panel.
      await this.options.cards.finalStructured(this.options.cardId, {
        status: finalStatus,
        elapsedMs: this.now() - this.options.forwardTimeMs,
        steps: [],
        answer,
        ...(finalStatus === "failed" ? { reason: nonBlank(this.run?.error) ?? "the Orca run failed" } : {}),
        ...(this.options.botName ? { botName: this.options.botName } : {}),
        ...(this.model ? { model: this.model } : {}),
        ...(this.sessionName ? { sessionTitle: this.sessionName } : {}),
      });
    } catch (error) {
      this.log("bridge.mirror_final_failed", { status: finalStatus, error: errorMessage(error) });
      return;
    }
    this.log("bridge.mirror_fallback_final", { status: finalStatus, runId: this.run?.id });
    if (finalStatus === "done" || finalStatus === "failed") this.options.onFinal?.(finalStatus);
    this.end();
  }

  private cardRunning(): boolean {
    try {
      return this.options.cards.get(this.options.cardId).status === "running";
    } catch {
      this.end("card_missing");
      return false;
    }
  }

  private end(reason?: string): void {
    if (this.phase === "ended") return;
    this.phase = "ended";
    this.options.cards.releaseMirror(this.options.cardId);
    if (reason) this.log("bridge.mirror_stopped", { reason });
  }

  private log(event: string, data: Record<string, unknown> = {}): void {
    this.options.log(event, { cardId: this.options.cardId, messageId: this.options.messageId, ...data });
  }
}

// ---------------------------------------------------------------------------
// Pre-forward resolution: may the bridge promise mirrored:true?
// ---------------------------------------------------------------------------

export type MirrorTarget = { filePath: string; sessionName: string; chatSessionId: string };

/**
 * Resolve the session file the mirror will attach to, BEFORE the forward.
 * The automation CONFIG is authoritative: `bot.chat.sessionId` (automations
 * list) names the chat the new run resumes. The latest run is only a fallback
 * for older Orca without bot.chat — right after /new the latest run still
 * belongs to the OLD chat and must not win. pi's session file is named after
 * the chat's title (or an older run title sharing the chat), so a renamed chat
 * still matches via either the automation chat title or any run title of that
 * session id. The file may be arbitrarily old — a reused chat's file is
 * created once and appended to on every resume, so age is never a rejection
 * criterion, only the title match is.
 * Returns undefined (never throws) when no file can be resolved: the caller
 * must then send NO mirrored flag and let the run drive the card itself.
 */
export async function resolveMirrorTarget(options: {
  sessionsDir: string;
  runs: RunsLookup;
  /** The automation's pinned chat (bot.chat); authoritative over run history. */
  automationChatFor?: AutomationChatLookup;
  chatTitleFor?: ChatTitleLookup;
  fs?: MirrorFs;
  log?: (event: string, data?: Record<string, unknown>) => void;
}): Promise<MirrorTarget | undefined> {
  const fs = options.fs ?? createNodeMirrorFs();
  const log = options.log ?? (() => {});
  // The pinned chat from the automation config FIRST: after /new the latest
  // run still carries the old chat, so run history would resolve the WRONG
  // file. If the config cannot be read, promise nothing (a stale-chat mirror
  // is worse than no mirror); only an ABSENT bot.chat falls back to the runs.
  let pinned: AutomationChat | undefined;
  if (options.automationChatFor) {
    try {
      pinned = await options.automationChatFor();
    } catch (error) {
      log("bridge.mirror_target_automation_failed", { error: errorMessage(error) });
      return undefined;
    }
  }
  let runs: MirrorRun[];
  try {
    runs = await options.runs();
  } catch (error) {
    log("bridge.mirror_target_runs_failed", { error: errorMessage(error) });
    return undefined;
  }
  let chatSessionId: string | undefined;
  const titles = new Set<string>();
  if (pinned) {
    chatSessionId = pinned.sessionId;
    if (pinned.title) titles.add(pinned.title);
    // A renamed chat: the session file keeps an older name — every run title
    // of the PINNED session id is accepted (not the latest run's chat).
    for (const run of runs) {
      if (run.chatSessionId === chatSessionId) titles.add(run.title);
    }
  } else {
    // No bot.chat (older Orca): fall back to the latest run's chat.
    const latest = [...runs].sort(
      (a, b) => (b.createdAt ?? b.startedAt ?? 0) - (a.createdAt ?? a.startedAt ?? 0),
    )[0];
    chatSessionId = latest?.chatSessionId;
    // No run yet, or a fresh-chat automation (each run gets its own chat): the
    // new run's session file does not exist yet, nothing to pre-resolve.
    if (!latest || !chatSessionId) return undefined;
    for (const run of runs) {
      if (run.chatSessionId === chatSessionId) titles.add(run.title);
    }
  }
  if (options.chatTitleFor) {
    try {
      const title = await options.chatTitleFor(chatSessionId);
      if (title) titles.add(title);
    } catch (error) {
      log("bridge.mirror_chat_title_failed", { error: errorMessage(error) });
    }
  }
  let files: MirrorFileStat[];
  try {
    files = await fs.list(options.sessionsDir);
  } catch {
    return undefined; // sessions directory not there (yet)
  }
  const candidates = files
    .filter((file) => file.name.endsWith(".jsonl"))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of candidates) {
    const path = join(options.sessionsDir, file.name);
    let head: Buffer;
    try {
      head = await fs.read(path, 0, 16_384);
    } catch {
      continue;
    }
    const name = sessionInfoName(head);
    if (name && titles.has(name)) return { filePath: path, sessionName: name, chatSessionId };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Hard backstop: no card may sit at 正在回复… forever
// ---------------------------------------------------------------------------

/** The short note the stale backstop leaves on the card it finalizes. */
export const STALE_CARD_NOTE = "实时镜像未接入，卡片已自动结束；完整回复请查看 Orca 会话。";

export type StaleCardBackstopOptions = {
  cardId: string;
  forwardTimeMs: number;
  cards: CardService;
  /** The Orca bot name for the final card's header (config.botName). */
  botName?: string;
  /** Finalize the card when it is still running this long after the forward. */
  staleMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Stop the live mirror (if any) before the backstop repaints the card. */
  stopMirror?: () => void;
  /** Settle the mention's ack reaction after the backstop finalized. */
  onFinal?: () => void;
};

/**
 * Watches ONE pre-created card: if it is still running staleMs after its
 * forward — the mirror never attached, the run never finalized, anything —
 * it is finalized done with a short note saying the live mirror did not
 * attach. A card finalized earlier (by the mirror, the run or the stop
 * button) ends the watch without a repaint.
 */
export class StaleCardBackstop {
  private readonly options: StaleCardBackstopOptions;
  private readonly staleMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private done = false;

  constructor(options: StaleCardBackstopOptions) {
    this.options = options;
    this.staleMs = options.staleMs ?? DEFAULT_MIRROR_STALE_MS;
    this.pollMs = options.pollMs ?? 5_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  get active(): boolean {
    return !this.done;
  }

  /** Poll until the card is final or the backstop fired. Never throws. */
  async start(): Promise<void> {
    while (!this.done) {
      try {
        await this.tick();
      } catch (error) {
        this.options.log("bridge.card_stale_error", { cardId: this.options.cardId, error: errorMessage(error) });
      }
      if (this.done) break;
      await this.sleep(this.pollMs);
    }
  }

  stop(): void {
    this.done = true;
  }

  /** One pass. Public so tests can drive it with a fake clock. */
  async tick(): Promise<void> {
    if (this.done) return;
    let state;
    try {
      state = this.options.cards.get(this.options.cardId);
    } catch {
      this.done = true; // card gone (evicted / process state lost): nothing to watch
      return;
    }
    if (state.status !== "running") {
      this.done = true; // finalized by the mirror, the run or the stop button
      return;
    }
    if (this.now() - this.options.forwardTimeMs < this.staleMs) return;
    this.options.stopMirror?.();
    const text = state.fullText.trim() ? `${state.fullText}\n\n---\n\n${STALE_CARD_NOTE}` : STALE_CARD_NOTE;
    try {
      // The backstop has no structured steps (it never tailed the session):
      // style A with whatever text was streamed, no panel.
      await this.options.cards.finalStructured(this.options.cardId, {
        status: "done",
        elapsedMs: this.now() - this.options.forwardTimeMs,
        steps: [],
        answer: text,
        ...(this.options.botName ? { botName: this.options.botName } : {}),
      });
    } catch (error) {
      // Retry next tick: the card must end final.
      this.options.log("bridge.card_stale_final_failed", { cardId: this.options.cardId, error: errorMessage(error) });
      return;
    }
    this.options.log("bridge.card_stale_final", {
      cardId: this.options.cardId,
      waitedMs: this.now() - this.options.forwardTimeMs,
    });
    this.options.onFinal?.();
    this.done = true;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The value when it carries visible text, else undefined (whitespace is not text). */
function nonBlank(value: string | undefined): string | undefined {
  return value && value.trim() ? value : undefined;
}

/** The first candidate with visible text; "" when none has (callers pass a non-blank last). */
function firstNonBlank(...candidates: (string | undefined)[]): string {
  for (const candidate of candidates) {
    if (nonBlank(candidate)) return candidate!;
  }
  return "";
}

/** Neutral final line when neither the transcript nor the output snapshot has text. */
function noTextLine(status: CardFinalStatus): string {
  return status === "stopped" ? "(the run was stopped without text output)" : "(the run ended without text)";
}
