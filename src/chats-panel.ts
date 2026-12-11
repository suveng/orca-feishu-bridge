/**
 * `/chats` and `/where`: the session-routing panels (ROUTING=session,
 * README §3.6).
 *
 *  - `/chats` lists the bot's Orca chats (`orca bot chats --bot <name>`) as a
 *    paged card; reading is open to the whole chat, exactly like /sched.
 *  - Every mutating click (接入这个话题 / 解除绑定 / 新建一条) is owner-gated
 *    with the same rule as the /sched and /model buttons: an unset
 *    OWNER_OPEN_ID locks it, a non-owner is refused in the chat AND on the card.
 *  - `/where` is a small text answer saying which session this conversation is
 *    bound to (or that it is not).
 *  - 新建一条 reuses the /new machinery: the bridge cannot create an Orca chat
 *    (LaunchAgent, no caller identity), so it forwards a synthetic mention
 *    with new_session:true through the SAME webhook path; the automation RUN
 *    creates the chat and POSTs /session/bind with the key baked into the
 *    button. The @mention automation itself is NOT repointed.
 *
 * No Feishu code here: the runner, the binding store and the forwarder are
 * injected, which is what makes the whole flow testable with fakes.
 */
import {
  buildChatsCard,
  isChatsActionValue,
  parseChatsActionValue,
  type ChatsActionValue,
} from "./chats-card.ts";
import { isValidSessionId, listBotChats, type BotChat } from "./orca-session.ts";
import type { OrcaRunner } from "./orca-cli.ts";
import type { MentionPayload } from "./payload.ts";
import { isOwner, NOT_OWNER_TEXT } from "./sched-panel.ts";
import { bindingKeyFor, parseBindingKey, type SessionBindingStore } from "./session-bindings.ts";
import type { SlashEvent } from "./slash-commands.ts";

export const CHATS_COMMAND = "chats";
export const WHERE_COMMAND = "where";

export type ChatsReplyActions = {
  replyText: (messageId: string, text: string) => Promise<string | undefined>;
  replyCard: (messageId: string, card: object) => Promise<string | undefined>;
};

export type ChatsCardEvent = {
  messageId: string;
  chatId?: string;
  operatorOpenId?: string;
  value: unknown;
};

/** What the caller should do after a card click: repaint and/or answer. */
export type ChatsOutcome = {
  card?: object;
  text?: string;
};

export type ChatsPanelDeps = {
  run: OrcaRunner;
  /** ORCA_BOT_NAME: whose chats to list / create as. */
  botName: string;
  bindings: SessionBindingStore;
  ownerOpenId?: string;
  /** Local HTTP port, named in the new-session text (never the secret). */
  port: number;
  /**
   * The normal webhook mention path (emoji ack + card + forward). Only the
   * new_session button uses it; absent = the button refuses.
   */
  forwardMention?: (payload: MentionPayload) => Promise<void>;
  log: (event: string, data?: Record<string, unknown>) => void;
  cliTimeoutMs?: number;
  pageSize?: number;
};

/**
 * The synthetic mention text for 新建一条. Like /new's rotate text it names
 * the prompt branch and carries the concrete values, so one live prompt works
 * for any bot / port. The bridge secret is NEVER in the text: the run reads it
 * from the bridge's .env like every other /card/* call (README §4).
 */
export function buildNewSessionText(input: { botName: string; bindKey: string; port: number }): string {
  return [
    "主人（owner）在飞书话题里点了「新建一条」：请为这个飞书话题新建一个 Orca 会话并绑定。",
    "这不是普通提问，不要回答其他内容；按 prompt 的 new_session 分支执行，参数以本条为准：",
    `ORCA_BOT_NAME=${input.botName}`,
    `BIND_KEY=${input.bindKey}`,
    `BRIDGE_PORT=${input.port}`,
    "完成后把新会话 id 写进卡片；任何一步失败就在卡片里写明失败的步骤和原因。",
    "不要改动 @mention 自动化（这不是 /new 轮换）；不要删除任何会话。",
  ].join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The conversation key a slash event sits in (same folding as the payload). */
export function keyForSlashEvent(event: SlashEvent): string {
  return bindingKeyFor({
    chatId: event.chatId,
    chatType: event.chatType,
    ...(event.rootId ? { rootId: event.rootId } : {}),
    ...(event.parentId ? { parentId: event.parentId } : {}),
    messageId: event.messageId,
  });
}

export function createChatsPanel(deps: ChatsPanelDeps) {
  const cliOptions = deps.cliTimeoutMs ? { timeoutMs: deps.cliTimeoutMs } : {};

  async function chats(): Promise<BotChat[]> {
    return listBotChats(deps.run, deps.botName, cliOptions);
  }

  async function renderChats(key: string, page: number, note?: string): Promise<object> {
    const list = await chats();
    const binding = deps.bindings.get(key);
    return buildChatsCard(list, {
      key,
      page,
      ...(deps.pageSize !== undefined ? { pageSize: deps.pageSize } : {}),
      ...(note ? { note } : {}),
      ...(binding ? { boundSessionId: binding.sessionId } : {}),
      boundSessionIds: deps.bindings.boundSessionIds(),
    });
  }

  /** `/chats` or `/where` as typed text. Returns false for anything else. */
  async function handleCommand(event: SlashEvent, actions: ChatsReplyActions): Promise<boolean> {
    if (event.name !== CHATS_COMMAND && event.name !== WHERE_COMMAND) return false;

    deps.log("bridge.chats_command", {
      command: event.name,
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: event.chatType,
    });

    const key = keyForSlashEvent(event);

    if (event.name === WHERE_COMMAND) {
      const binding = deps.bindings.get(key);
      const text = binding
        ? `本话题已绑定 Orca 会话：${binding.title ? `**${binding.title}**\n` : ""}\`${binding.sessionId}\`\n解除绑定：/chats 卡片里的「解除绑定」。`
        : "本话题尚未绑定 Orca 会话。发 /chats 选一条接入，或在未绑定提示卡里点「新建一条」（仅 owner）。";
      await actions.replyText(event.messageId, text);
      return true;
    }

    try {
      await actions.replyCard(event.messageId, await renderChats(key, 0));
    } catch (error) {
      deps.log("bridge.chats_failed", { command: event.name, error: errorMessage(error) });
      await actions.replyText(event.messageId, `读不到 Orca 的会话列表：${errorMessage(error)}`);
    }
    return true;
  }

  /** One card click; undefined when the value is not ours (stop button next). */
  async function handleCardAction(event: ChatsCardEvent): Promise<ChatsOutcome | undefined> {
    if (!isChatsActionValue(event.value)) return undefined;
    const action = parseChatsActionValue(event.value);
    if (!action) {
      deps.log("bridge.chats_action_ignored", { operator: event.operatorOpenId });
      return undefined;
    }
    if (!parseBindingKey(action.key)) {
      deps.log("bridge.chats_action_ignored", { reason: "bad_key", operator: event.operatorOpenId });
      return undefined;
    }

    // Reads (paging, refresh, opening the list from the unbound card) are open.
    if (action.kind === "page" || action.kind === "refresh" || action.kind === "open_chats") {
      const page = action.kind === "open_chats" ? 0 : action.page;
      try {
        return { card: await renderChats(action.key, page) };
      } catch (error) {
        deps.log("bridge.chats_failed", { action: action.kind, error: errorMessage(error) });
        return { text: `读不到 Orca：${errorMessage(error)}` };
      }
    }

    if (!isOwner(event.operatorOpenId, deps.ownerOpenId)) {
      deps.log("bridge.chats_denied", {
        action: action.kind,
        operator: event.operatorOpenId ?? null,
        ownerConfigured: Boolean(deps.ownerOpenId),
        note: "only OWNER_OPEN_ID may bind/unbind/create; the click was ignored",
      });
      let card: object | undefined;
      try {
        card = await renderChats(action.key, "page" in action ? action.page : 0, `❌ ${NOT_OWNER_TEXT}`);
      } catch {
        card = undefined;
      }
      return { ...(card ? { card } : {}), text: NOT_OWNER_TEXT };
    }

    try {
      switch (action.kind) {
        case "bind":
          return await bindSession(action, event.operatorOpenId);
        case "unbind":
          return await unbindSession(action);
        case "new_session":
          return await newSession(action, event);
        default:
          return undefined;
      }
    } catch (error) {
      deps.log("bridge.chats_failed", { action: action.kind, error: errorMessage(error) });
      const note = `❌ ${errorMessage(error)}`;
      const card = await renderChats(action.key, "page" in action ? action.page : 0, note).catch(() => undefined);
      return { ...(card ? { card } : {}), text: errorMessage(error) };
    }
  }

  async function bindSession(action: Extract<ChatsActionValue, { kind: "bind" }>, operator?: string): Promise<ChatsOutcome> {
    if (!isValidSessionId(action.sessionId)) throw new Error(`不是 Orca 会话 id：${action.sessionId}`);
    // One fresh list both validates the id (closed chats take no mail) and
    // gives the title /where and the card show.
    const list = await chats();
    const chat = list.find((item) => item.id === action.sessionId);
    if (!chat) throw new Error(`会话不存在或已关闭：${action.sessionId}（用「刷新」重列）`);
    const changed = deps.bindings.bind(action.key, {
      sessionId: action.sessionId,
      title: chat.title,
      boundAt: Date.now(),
      ...(operator ? { boundBy: operator } : {}),
    });
    deps.bindings.flush();
    deps.log("bridge.session_bound", {
      key: action.key,
      sessionId: action.sessionId,
      title: chat.title,
      operator: operator ?? null,
      changed,
    });
    const note = changed
      ? `✅ 已接入：**${chat.title}**（本话题的消息将直接发进这条会话）`
      : `✅ 本来就绑定着：**${chat.title}**`;
    return { card: await renderChats(action.key, action.page, note) };
  }

  async function unbindSession(action: Extract<ChatsActionValue, { kind: "unbind" }>): Promise<ChatsOutcome> {
    const removed = deps.bindings.unbind(action.key);
    deps.bindings.flush();
    deps.log("bridge.session_unbound", { key: action.key, sessionId: action.sessionId, removed });
    const note = removed ? "✅ 已解除绑定：本话题回到未绑定状态。" : "本话题本来就没有绑定。";
    return { card: await renderChats(action.key, action.page, note) };
  }

  async function newSession(action: Extract<ChatsActionValue, { kind: "new_session" }>, event: ChatsCardEvent): Promise<ChatsOutcome> {
    if (!deps.forwardMention) {
      throw new Error("桥接没有接线转发通道，无法新建会话（需要 @mention 自动化来创建）");
    }
    const parsed = parseBindingKey(action.key)!;
    const payload: MentionPayload = {
      chat_id: event.chatId ?? parsed.chatId,
      message_id: event.messageId,
      root_id: parsed.kind === "topic" ? parsed.rootId : event.messageId,
      sender_name: event.operatorOpenId ?? "unknown",
      sender_open_id: event.operatorOpenId ?? "unknown",
      chat_type: parsed.kind === "p2p" ? "p2p" : "group",
      text: buildNewSessionText({ botName: deps.botName, bindKey: action.key, port: deps.port }),
      new_session: true,
      bind_key: action.key,
    };
    await deps.forwardMention(payload);
    deps.log("bridge.new_session_forwarded", {
      key: action.key,
      bot: deps.botName,
      messageId: event.messageId,
      operator: event.operatorOpenId ?? null,
    });
    // No success reply: the run creates the chat, binds it and answers in the
    // streaming card — exactly like /new's rotate flow.
    return {};
  }

  return {
    commands: [CHATS_COMMAND, WHERE_COMMAND] as const,
    handleCommand,
    handleCardAction,
  };
}

export type ChatsPanel = ReturnType<typeof createChatsPanel>;