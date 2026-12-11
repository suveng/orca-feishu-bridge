/**
 * Outbound message ids, remembered across restarts.
 *
 * REPLY_TRIGGER ("replying to the bot continues without @") has to answer one
 * question about an incoming message: is its `parent_id` (or `root_id`) a
 * message *this bridge* sent? The long connection gives us no marker for that,
 * so the bridge records every message id the Feishu API returns and looks the
 * parent up.
 *
 * Why a file: a restart would otherwise forget the second half of every thread
 * the bot already answered, and the user's follow-up would be dropped as
 * "not mentioned". The state is tiny (last 500 ids) and lives next to `.env`
 * (`.bridge-state.json`, gitignored) so it travels with the bridge's config.
 *
 * Writes are debounced and atomic (tmp + rename): a crash mid-write must not
 * leave a truncated file that fails to parse on the next start, and a reply
 * must never wait on disk.
 *
 * The file is shared: other features (session bindings, session-bindings.ts)
 * keep their own top-level keys in it. This store loads every key it does not
 * own and writes it back unchanged, so there is exactly ONE writer and two
 * features can never clobber each other's state. Existing keys keep their
 * shape; a file written by an older bridge loads exactly as before.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** How many outbound ids to keep; a thread older than this is not expected to continue. */
export const DEFAULT_SENT_MESSAGE_LIMIT = 500;
const DEFAULT_FLUSH_DELAY_MS = 250;

export type SentMessageStateFile = {
  version: 1;
  /** Oldest first, so trimming drops the oldest thread. */
  sent_message_ids: string[];
};

/** `.env`'s directory, so the state sits with the config it belongs to. */
export function defaultStateFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.BRIDGE_STATE_FILE?.trim();
  if (fromEnv) return resolve(fromEnv);
  const envFile = env.BRIDGE_ENV_FILE?.trim();
  const dir = envFile ? dirname(resolve(envFile)) : process.cwd();
  return resolve(dir, ".bridge-state.json");
}

export type SentMessageStoreOptions = {
  path: string;
  limit?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Skip reading the file (tests that only exercise the in-memory set). */
  load?: boolean;
  /** 0 writes on every remember; used by tests to avoid timers. */
  flushDelayMs?: number;
};

export class SentMessageStore {
  readonly path: string;
  private readonly limit: number;
  private readonly log: SentMessageStoreOptions["log"];
  private readonly flushDelayMs: number;
  private readonly ids = new Set<string>();
  /** Top-level keys owned by other features, preserved verbatim on flush. */
  private extra: Record<string, unknown> = {};
  /** Insertion order, oldest first. */
  private order: string[] = [];
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: SentMessageStoreOptions) {
    this.path = options.path;
    this.limit = options.limit ?? DEFAULT_SENT_MESSAGE_LIMIT;
    this.log = options.log;
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    if (options.load !== false) this.load();
  }

  get size(): number {
    return this.ids.size;
  }

  has(messageId: string): boolean {
    return this.ids.has(messageId);
  }

  /** Remember an id the Feishu API just returned; returns false when already known. */
  remember(messageId: string | undefined): boolean {
    if (!messageId) return false;
    if (this.ids.has(messageId)) return false;
    this.ids.add(messageId);
    this.order.push(messageId);
    while (this.order.length > this.limit) {
      const oldest = this.order.shift();
      if (oldest) this.ids.delete(oldest);
    }
    this.markDirty();
    return true;
  }

  /** Another feature's top-level key (undefined when absent). */
  getExtra(key: string): unknown {
    return this.extra[key];
  }

  /** Store another feature's top-level key; persisted on the next flush. */
  setExtra(key: string, value: unknown): void {
    if (key === "version" || key === "sent_message_ids") {
      throw new Error(`sent-messages owns the "${key}" key`);
    }
    this.extra[key] = value;
    this.markDirty();
  }

  /** Drop another feature's top-level key; returns false when it was absent. */
  deleteExtra(key: string): boolean {
    if (!(key in this.extra)) return false;
    delete this.extra[key];
    this.markDirty();
    return true;
  }

  /** Is this message a reply/follow-up to something the bridge sent? */
  isReplyToBot(input: { parentId?: string; rootId?: string }): boolean {
    if (input.parentId && this.ids.has(input.parentId)) return true;
    if (input.rootId && this.ids.has(input.rootId)) return true;
    return false;
  }

  /** Write pending changes now; returns false when the write failed. */
  flush(): boolean {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.dirty) return true;
    const state = { version: 1 as const, sent_message_ids: [...this.order], ...this.extra };
    const tmp = `${this.path}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(state)}\n`);
      renameSync(tmp, this.path);
      this.dirty = false;
      return true;
    } catch (error) {
      // Best effort: the in-memory set still works for this process, and a
      // read-only data dir must not take the bridge down.
      try {
        rmSync(tmp, { force: true });
      } catch {
        // nothing left to clean up
      }
      this.log?.("bridge.state_write_failed", { path: this.path, error: errorMessage(error) });
      return false;
    }
  }

  /** Clear the pending timer and persist; called on shutdown. */
  dispose(): void {
    const ok = this.flush();
    this.log?.("bridge.state_flushed", { path: this.path, ids: this.ids.size, ok });
  }

  private markDirty(): void {
    this.dirty = true;
    if (this.flushDelayMs <= 0) {
      this.flush();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.flushDelayMs);
    // A pending state write must not keep the process alive on shutdown.
    this.timer.unref?.();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<SentMessageStateFile> & Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed ?? {})) {
        if (key !== "version" && key !== "sent_message_ids") this.extra[key] = value;
      }
      const ids = Array.isArray(parsed?.sent_message_ids) ? parsed.sent_message_ids : [];
      for (const id of ids) {
        if (typeof id === "string" && id && !this.ids.has(id)) {
          this.ids.add(id);
          this.order.push(id);
        }
      }
      while (this.order.length > this.limit) {
        const oldest = this.order.shift();
        if (oldest) this.ids.delete(oldest);
      }
      this.log?.("bridge.state_loaded", { path: this.path, ids: this.ids.size });
    } catch (error) {
      // A corrupt state file only costs the reply-trigger memory: start clean
      // and rewrite it on the next outbound message.
      this.log?.("bridge.state_load_failed", { path: this.path, error: errorMessage(error) });
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
