/**
 * Feishu conversation → Orca session bindings (ROUTING=session, README §3.6).
 *
 * One Feishu topic = one Orca chat session. The map lives in the SAME
 * `.bridge-state.json` the outbound-id store already owns (one writer, atomic
 * tmp+rename, debounced), under a new top-level key `session_bindings`; the
 * existing keys keep their shape, so an older bridge reads the file unchanged
 * and a newer bridge preserves what it does not own (sent-messages.ts).
 *
 * The conversation key distinguishes the two Feishu surfaces:
 *
 *   p2p:<chat_id>                 a DM chat: the whole chat is ONE session
 *                                 (there are no topics in a p2p chat).
 *   topic:<chat_id>:<root_id>     a group topic: root_id is the thread root,
 *                                 the same folding the mention payload uses
 *                                 (root_id || parent_id || message_id). A
 *                                 top-level group message is its own topic
 *                                 root, exactly like the webhook path folds it.
 *
 * Why not chat_id alone: a group holds many parallel topics and each must get
 * its own session; why not root_id alone: message ids are only unique within
 * the app, and the chat id makes a key readable in logs and in /where.
 */
import { isValidSessionId, ORCA_SESSION_ADDRESS_PREFIX } from "./orca-session.ts";
import type { SentMessageStore } from "./sent-messages.ts";

/** The top-level state-file key this store owns. */
export const BINDINGS_STATE_KEY = "session_bindings";

export type SessionBinding = {
  /** Bare Orca session UUID (no orca_session_id: prefix). */
  sessionId: string;
  /** Chat title at bind time, for /where and the /chats card. */
  title?: string;
  /** Epoch ms of the bind. */
  boundAt: number;
  /** Feishu open id of who pressed the button (owner-gated). */
  boundBy?: string;
};

export type BindingKeyInput = {
  chatId: string;
  chatType: "group" | "p2p";
  /** Thread root when the message has one (Feishu root_id). */
  rootId?: string;
  /** Reply parent when there is no root_id (normal-group replies). */
  parentId?: string;
  /** The message itself: a top-level message is its own topic root. */
  messageId: string;
};

/** The conversation key for a message or slash event (see module doc). */
export function bindingKeyFor(input: BindingKeyInput): string {
  if (!input.chatId) throw new Error("binding key needs a chat_id");
  if (input.chatType === "p2p") return `p2p:${input.chatId}`;
  const root = input.rootId || input.parentId || input.messageId;
  if (!root) throw new Error("binding key needs a thread root or message id");
  return `topic:${input.chatId}:${root}`;
}

export type ParsedBindingKey =
  | { kind: "p2p"; chatId: string }
  | { kind: "topic"; chatId: string; rootId: string };

/** Validate a key (card callbacks and POST /session/bind carry one). */
export function parseBindingKey(key: unknown): ParsedBindingKey | undefined {
  if (typeof key !== "string") return undefined;
  const p2p = /^p2p:([^:]+)$/.exec(key);
  if (p2p) return { kind: "p2p", chatId: p2p[1]! };
  const topic = /^topic:([^:]+):([^:]+)$/.exec(key);
  if (topic) return { kind: "topic", chatId: topic[1]!, rootId: topic[2]! };
  return undefined;
}

function isValidBinding(value: unknown): value is SessionBinding {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  return isValidSessionId(typeof raw.sessionId === "string" ? raw.sessionId : undefined)
    && typeof raw.boundAt === "number" && Number.isFinite(raw.boundAt)
    && (raw.title === undefined || typeof raw.title === "string")
    && (raw.boundBy === undefined || typeof raw.boundBy === "string");
}

/**
 * The typed map on top of the shared state file. Reads validate every entry
 * (a corrupt binding is dropped, never guessed); writes go through the store's
 * debounced atomic flush. `flush()` forces durability right after a bind.
 */
export class SessionBindingStore {
  private readonly store: SentMessageStore;

  constructor(store: SentMessageStore) {
    this.store = store;
  }

  private map(): Record<string, SessionBinding> {
    const raw = this.store.getExtra(BINDINGS_STATE_KEY);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, SessionBinding> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (parseBindingKey(key) && isValidBinding(value)) out[key] = value;
    }
    return out;
  }

  get(key: string): SessionBinding | undefined {
    return this.map()[key];
  }

  list(): Record<string, SessionBinding> {
    return this.map();
  }

  /** Every session id bound to ANY conversation (the /chats card marks them). */
  boundSessionIds(): Set<string> {
    return new Set(Object.values(this.map()).map((binding) => binding.sessionId));
  }

  /**
   * Bind a conversation to a session. Idempotent: rebinding the same session
   * (same title) changes nothing and reports false. Returns true when stored.
   */
  bind(key: string, binding: SessionBinding): boolean {
    if (!parseBindingKey(key)) throw new Error(`not a conversation key: ${key}`);
    if (!isValidSessionId(binding.sessionId)) throw new Error(`not an Orca session id: ${binding.sessionId}`);
    // Normalize to the bare lowercase UUID: /session/bind accepts the prefixed
    // form too, and boundSessionIds()/idempotency compare against bare chat ids.
    const raw = binding.sessionId.trim();
    const sessionId = (raw.startsWith(ORCA_SESSION_ADDRESS_PREFIX) ? raw.slice(ORCA_SESSION_ADDRESS_PREFIX.length) : raw).toLowerCase();
    const normalized: SessionBinding = { ...binding, sessionId };
    const existing = this.get(key);
    if (existing && existing.sessionId === sessionId && existing.title === normalized.title) return false;
    const map = this.map();
    map[key] = normalized;
    this.store.setExtra(BINDINGS_STATE_KEY, map);
    return true;
  }

  /** Remove a binding; returns false when there was none. */
  unbind(key: string): boolean {
    const map = this.map();
    if (!(key in map)) return false;
    delete map[key];
    this.store.setExtra(BINDINGS_STATE_KEY, map);
    return true;
  }

  /** Persist now (a bind must survive a crash right after the button press). */
  flush(): boolean {
    return this.store.flush();
  }
}