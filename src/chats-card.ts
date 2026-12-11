/**
 * Cards for `/chats` (Orca 会话列表) and the unbound-topic prompt: pure JSON,
 * no IO — the same card 1.0 layout as sched-card.ts (`config`/`header`/
 * `elements` + `{tag:"action", actions}`), buttons carry their payload in
 * `value`, which is what `card.action.trigger` hands back.
 *
 * Every bind/unbind/new-session button carries the CONVERSATION KEY it was
 * rendered for (session-bindings.ts): a card callback only knows the card's
 * message id, not the thread it sits in, so the key is baked in at render time
 * exactly like /sched bakes in chat_id.
 */
import type { BotChat } from "./orca-session.ts";

/** Callback ids this module renders; keeps them apart from sched/model/stop. */
export const CHATS_ACTION_PREFIX = "orca_feishu_chats_";

/** Chats per card page; beyond this the card gets long. */
export const CHATS_PAGE_SIZE = 5;

export type ChatsActionValue =
  | { kind: "bind"; sessionId: string; key: string; page: number }
  | { kind: "unbind"; sessionId: string; key: string; page: number }
  | { kind: "page"; key: string; page: number }
  | { kind: "refresh"; key: string; page: number }
  | { kind: "open_chats"; key: string }
  | { kind: "new_session"; key: string };

/** True for every callback value this module renders. */
export function isChatsActionValue(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const action = (value as { action?: unknown }).action;
  return typeof action === "string" && action.startsWith(CHATS_ACTION_PREFIX);
}

function pageOf(raw: Record<string, unknown>): number {
  const page = typeof raw.page === "number" && Number.isInteger(raw.page) && raw.page >= 0 ? raw.page : 0;
  return page;
}

/** Parse a callback value; unknown shapes return undefined instead of guessing. */
export function parseChatsActionValue(value: unknown): ChatsActionValue | undefined {
  if (!isChatsActionValue(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const action = String(raw.action);
  const key = typeof raw.key === "string" ? raw.key : "";
  if (!key) return undefined;
  const sessionId = typeof raw.session_id === "string" ? raw.session_id.trim() : "";
  switch (action) {
    case `${CHATS_ACTION_PREFIX}bind`:
      return sessionId ? { kind: "bind", sessionId, key, page: pageOf(raw) } : undefined;
    case `${CHATS_ACTION_PREFIX}unbind`:
      return sessionId ? { kind: "unbind", sessionId, key, page: pageOf(raw) } : undefined;
    case `${CHATS_ACTION_PREFIX}page`:
      return { kind: "page", key, page: pageOf(raw) };
    case `${CHATS_ACTION_PREFIX}refresh`:
      return { kind: "refresh", key, page: pageOf(raw) };
    case `${CHATS_ACTION_PREFIX}open_chats`:
      return { kind: "open_chats", key };
    case `${CHATS_ACTION_PREFIX}new_session`:
      return { kind: "new_session", key };
    default:
      return undefined;
  }
}

function button(label: string, value: Record<string, unknown>, type: "primary" | "default" | "danger" = "default") {
  return { tag: "button", text: { tag: "plain_text", content: label }, type, value };
}

function actionRow(buttons: object[]) {
  return { tag: "action", actions: buttons };
}

/** `刚刚 / N 分钟前 / N 小时前 / N 天前` — relative activity, zh-first. */
export function formatRelativeTime(ms: number | undefined, now: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "未知";
  const delta = Math.max(now - ms, 0);
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** One line, whitespace collapsed, truncated with an ellipsis. */
export function truncateLine(text: string | undefined, maxChars: number): string {
  const oneLine = (text ?? "").replace(/\s+/g, " ").trim();
  if (!oneLine) return "（无）";
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars)}…` : oneLine;
}

export type ChatsCardOptions = {
  /** The conversation this card was rendered for (baked into every button). */
  key: string;
  page?: number;
  pageSize?: number;
  note?: string;
  now?: number;
  /** The session THIS conversation is bound to, when any. */
  boundSessionId?: string;
  /** Sessions bound to any conversation (marked 已绑定 elsewhere). */
  boundSessionIds?: Set<string>;
};

/**
 * The `/chats` card: the bot's Orca chats, newest activity first, one
 * 接入这个话题 button per chat (owner-gated at click time), paged.
 */
export function buildChatsCard(chats: BotChat[], options: ChatsCardOptions): object {
  const pageSize = options.pageSize ?? CHATS_PAGE_SIZE;
  const now = options.now ?? Date.now();
  const pages = Math.max(1, Math.ceil(chats.length / pageSize));
  const page = Math.min(Math.max(options.page ?? 0, 0), pages - 1);
  const slice = chats.slice(page * pageSize, (page + 1) * pageSize);
  const elements: object[] = [];

  if (options.note) elements.push({ tag: "markdown", content: options.note });
  elements.push({
    tag: "markdown",
    content: [
      `共 **${chats.length}** 条 Orca 会话（按最近活跃排序）${pages > 1 ? `，第 ${page + 1}/${pages} 页` : ""}。`,
      "点「接入这个话题」把本话题绑定到该会话（仅 owner）；绑定后本话题的消息直接发进那条会话。",
      "「新建一条」为本话题新建并绑定一条全新会话（仅 owner，由 Orca 自动化运行创建）。",
    ].join("\n"),
  });

  if (chats.length === 0) {
    elements.push({ tag: "markdown", content: "这个 bot 还没有会话。点下面的「新建一条」创建第一条（仅 owner，由 Orca 自动化运行创建并绑定到本话题）。" });
  }

  slice.forEach((chat, index) => {
    const boundHere = options.boundSessionId === chat.id;
    const boundElsewhere = !boundHere && options.boundSessionIds?.has(chat.id) === true;
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: [
        `**${page * pageSize + index + 1}. ${chat.home ? "🏠 " : ""}${truncateLine(chat.title, 60)}**${boundHere ? "　✅ 本话题已绑定" : boundElsewhere ? "　（已被其他话题绑定）" : ""}`,
        `\`${chat.id}\``,
        `活跃：${formatRelativeTime(chat.lastActivityAt, now)}｜最后说：${truncateLine(chat.lastSaid, 60)}`,
      ].join("\n"),
    });
    elements.push(actionRow(boundHere
      ? [button("解除绑定", { action: `${CHATS_ACTION_PREFIX}unbind`, session_id: chat.id, key: options.key, page }, "danger")]
      : [button("接入这个话题", { action: `${CHATS_ACTION_PREFIX}bind`, session_id: chat.id, key: options.key, page }, "primary")]));
  });

  elements.push({ tag: "hr" });
  const pager: object[] = [];
  if (page > 0) pager.push(button("上一页", { action: `${CHATS_ACTION_PREFIX}page`, key: options.key, page: page - 1 }));
  if (page < pages - 1) pager.push(button("下一页", { action: `${CHATS_ACTION_PREFIX}page`, key: options.key, page: page + 1 }));
  pager.push(button("刷新", { action: `${CHATS_ACTION_PREFIX}refresh`, key: options.key, page }, "primary"));
  // 新建一条 lives here too, not only on the unbound prompt: open_chats
  // repaints that prompt IN PLACE, so a fresh bot (zero chats) must still be
  // able to create its first session from this card (owner-gated at click).
  pager.push(button("新建一条", { action: `${CHATS_ACTION_PREFIX}new_session`, key: options.key }));
  elements.push(actionRow(pager));

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "purple",
      title: { tag: "plain_text", content: `💬 Orca 会话（${chats.length}）` },
    },
    elements,
  };
}

export type UnboundCardOptions = {
  key: string;
  note?: string;
};

/**
 * A message arrived in a topic with no binding: never silently reuse the old
 * shared conversation. Offer the two ways forward — pick an existing session
 * (/chats) or create a fresh one (owner-gated, executed by the automation run).
 */
export function buildUnboundCard(options: UnboundCardOptions): object {
  const elements: object[] = [];
  if (options.note) elements.push({ tag: "markdown", content: options.note });
  elements.push({
    tag: "markdown",
    content: [
      "本话题还没有绑定 Orca 会话（会话路由模式：一个飞书话题 = 一个 Orca 会话）。",
      "选一条已有会话接入，或新建一条（仅 owner，由 Orca 自动化运行创建并绑定）。",
    ].join("\n"),
  });
  elements.push(actionRow([
    button("选一条已有会话", { action: `${CHATS_ACTION_PREFIX}open_chats`, key: options.key }, "primary"),
    button("新建一条", { action: `${CHATS_ACTION_PREFIX}new_session`, key: options.key }),
  ]));
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "orange",
      title: { tag: "plain_text", content: "本话题未绑定会话" },
    },
    elements,
  };
}