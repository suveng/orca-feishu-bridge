/**
 * `/new`: rotate the Orca conversation the @mention automation reuses.
 *
 * The `Feishu: answer @mention` automation runs in ONE chat (`--runs-in
 * chat:<id>`), so every Feishu message continues the same growing context.
 * `/new` is the owner's way to start over from Feishu.
 *
 * The bridge itself CANNOT create an Orca chat: it runs as a LaunchAgent with
 * no Orca caller identity (no terminal, no ORCA_AGENT_SESSION_ID), and
 * `orca orchestration send` refuses it ("Could not determine the calling
 * terminal"; a borrowed terminal handle is fenced as a different caller).
 * So the rotation is executed by the automation RUN, which has its own Orca
 * identity. The bridge only:
 *
 *   1. intercepts `/new` (owner-gated, never forwarded as ordinary text),
 *   2. forwards a synthetic mention payload with `rotate: true` through the
 *      SAME path as a normal mention — emoji ack, bridge-created streaming
 *      card and webhook forward all still happen, and the original message id
 *      rides along so the card threads under the /new message.
 *
 * The run then follows the prompt's rotate branch (README §4):
 *
 *   1. `orca orchestration send --to bot:<name> --chat new --type handoff
 *      --subject "Feishu: 新会话 <ISO8601>"` — creates the fresh chat (Orca
 *      titles a `--chat new` chat from the subject).
 *   2. `orca bot chats --bot <name> --json` — find the new chat's id by that
 *      exact subject (never "the newest"), then `orca automations edit
 *      <ORCA_MENTION_AUTOMATION_ID> --runs-in chat:<new id>`.
 *
 * and reports the new chat id in the card — or, if a step fails, which step
 * failed and that the old session is still in use.
 *
 * Safety rules, on purpose:
 *  - Owner-gated like the mutating /sched and /model buttons: rotating the
 *    shared session affects everyone in the Feishu chat.
 *  - The bridge never edits the automation itself: until the run's edit
 *    succeeds, mentions keep running in the old chat, so a broken /new never
 *    leaves mentions unrouted.
 *  - Nothing is ever deleted: the old chat stays untouched, only unpointed.
 *
 * No Feishu code here and no CLI code here: the forwarder and the reply action
 * are injected, which is what makes the whole flow testable with fakes.
 */
import type { MentionPayload } from "./payload.ts";
import { isOwner, NOT_OWNER_TEXT } from "./sched-panel.ts";
import type { SlashEvent } from "./slash-commands.ts";

export const NEW_COMMAND = "new";

export type NewChatActions = {
  replyText: (messageId: string, text: string) => Promise<string | undefined>;
  /**
   * The normal mention forwarding path (emoji ack + pre-created card +
   * webhook). feishu.ts binds it to the same onMention callback a real
   * @mention goes through; absent only in callers that never wired /new.
   */
  forwardMention?: (payload: MentionPayload) => Promise<void>;
};

export type NewChatDeps = {
  /** OWNER_OPEN_ID: the only person allowed to rotate. Unset = nobody can. */
  ownerOpenId?: string;
  /**
   * ORCA_MENTION_AUTOMATION_ID: the automation to rotate. The bridge does not
   * edit it — the id rides in the rotate text so the run knows which
   * automation to repoint. Unset = /new refuses (nothing to name).
   */
  mentionAutomationId?: string;
  /**
   * ORCA_BOT_NAME: the bot the run creates the fresh chat as (config default
   * "gh"). Also only referenced by the rotate text, never spawned here.
   */
  botName: string;
  log: (event: string, data?: Record<string, unknown>) => void;
};

/**
 * The synthetic mention text the run receives. It names the rotate branch and
 * carries the concrete config values, so one live prompt works for any
 * ORCA_BOT_NAME / ORCA_MENTION_AUTOMATION_ID without re-pasting ids.
 */
export function buildRotateText(input: { botName: string; automationId: string }): string {
  return [
    "主人（owner）在飞书里发了 /new，要求开新会话：请把 @mention 自动化轮换到一个全新的 Orca 会话，旧上下文不再带入。",
    "这不是普通提问，不要回答其他内容；按 prompt 的 rotate 分支执行，参数以本条为准：",
    `ORCA_BOT_NAME=${input.botName}`,
    `ORCA_MENTION_AUTOMATION_ID=${input.automationId}`,
    "完成后把新会话 id 写进卡片；任何一步失败就在卡片里写明失败的步骤和原因，并说明 @mention 仍走原会话（自动化未改动）。",
  ].join("\n");
}

/**
 * Build the handler the dispatch chain calls for `/new`.
 * Returns false for anything else, so the chain can try the next handler.
 */
export function createNewChatPanel(deps: NewChatDeps) {
  async function handleCommand(event: SlashEvent, actions: NewChatActions): Promise<boolean> {
    if (event.name !== NEW_COMMAND) return false;

    deps.log("bridge.new_chat_command", {
      command: event.name,
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: event.chatType,
      sender: event.senderOpenId ?? null,
    });

    // Same gate as the mutating card buttons: an unset OWNER_OPEN_ID locks the
    // rotation instead of opening it to the whole chat.
    if (!isOwner(event.senderOpenId, deps.ownerOpenId)) {
      deps.log("bridge.new_chat_denied", {
        operator: event.senderOpenId ?? null,
        ownerConfigured: Boolean(deps.ownerOpenId),
        note: "only OWNER_OPEN_ID may rotate the shared conversation; nothing was forwarded",
      });
      await actions.replyText(event.messageId, NOT_OWNER_TEXT);
      return true;
    }

    const automationId = deps.mentionAutomationId;
    if (!automationId) {
      deps.log("bridge.new_chat_failed", { step: "config", bot: deps.botName, error: "ORCA_MENTION_AUTOMATION_ID unset" });
      await actions.replyText(
        event.messageId,
        "❌ /new 需要配置 ORCA_MENTION_AUTOMATION_ID（README §3.4），不知道要轮换哪个自动化，没有改动。",
      );
      return true;
    }

    if (!actions.forwardMention) {
      deps.log("bridge.new_chat_failed", { step: "config", bot: deps.botName, error: "forwardMention action not wired" });
      await actions.replyText(
        event.messageId,
        "❌ /new 无法转发：桥接没有接线转发通道。@mention 仍走原会话，自动化未改动。",
      );
      return true;
    }

    // The synthetic mention: same shape as a real one, plus rotate:true. The
    // original message id is kept so the bridge-created card threads under the
    // /new message; sender_name is the open id here and feishu.ts upgrades it
    // to the resolved display name on the way out (same as a normal mention).
    const payload: MentionPayload = {
      chat_id: event.chatId,
      message_id: event.messageId,
      root_id: event.rootId ?? event.messageId,
      sender_name: event.senderOpenId ?? "unknown",
      sender_open_id: event.senderOpenId ?? "unknown",
      chat_type: event.chatType,
      text: buildRotateText({ botName: deps.botName, automationId }),
      rotate: true,
    };

    try {
      await actions.forwardMention(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.log("bridge.new_chat_failed", {
        step: "forward",
        automationId,
        bot: deps.botName,
        messageId: event.messageId,
        error: message,
      });
      await actions.replyText(
        event.messageId,
        `❌ /new 转发失败：${message}。@mention 仍走原会话，自动化未改动。`,
      );
      return true;
    }

    // No success reply here: the run does the rotation and answers in the
    // streaming card (new chat id, or the failing step). The bridge's job is
    // done once the rotate payload is on its way.
    deps.log("bridge.new_chat_forwarded", {
      automationId,
      bot: deps.botName,
      messageId: event.messageId,
      chatId: event.chatId,
      rootId: payload.root_id,
    });
    return true;
  }

  return {
    commands: [NEW_COMMAND] as const,
    handleCommand,
  };
}

export type NewChatPanel = ReturnType<typeof createNewChatPanel>;