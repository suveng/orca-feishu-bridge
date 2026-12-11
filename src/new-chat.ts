/**
 * `/new`: rotate the Orca conversation the @mention automation reuses.
 *
 * The `Feishu: answer @mention` automation runs in ONE chat (`--runs-in
 * chat:<id>`), so every Feishu message continues the same growing context.
 * `/new` is the owner's way to start over from Feishu, in three CLI steps:
 *
 *   1. `orca orchestration send --to bot:<name> --chat new --type handoff
 *      --subject "Feishu: 新会话 <ISO timestamp>"` — creates the fresh chat
 *      (Orca titles a `--chat new` chat from the subject).
 *   2. `orca bot chats --bot <name> --json` — find the new chat's id by that
 *      exact subject, so a concurrently created chat cannot be mistaken for it.
 *   3. `orca automations edit <ORCA_MENTION_AUTOMATION_ID> --runs-in
 *      chat:<new id>` — point the automation at it.
 *
 * Safety rules, on purpose:
 *  - Owner-gated like the mutating /sched and /model buttons: rotating the
 *    shared session affects everyone in the Feishu chat.
 *  - Any failing step aborts the rest and is answered in Feishu with the step
 *    that failed; the automation keeps pointing at the old chat, so a broken
 *    /new never leaves mentions unrouted.
 *  - Nothing is ever deleted: an automation whose chat is closed fails its
 *    runs ("results to the chat it runs in"), so the old chat stays untouched.
 *
 * No Feishu code here: the runner and the reply actions are injected, which is
 * what makes the whole flow testable with a stub CLI.
 */
import { callOrca, editAutomation, type OrcaRunner } from "./orca-cli.ts";
import { isOwner, NOT_OWNER_TEXT } from "./sched-panel.ts";
import type { SlashEvent } from "./slash-commands.ts";

export const NEW_COMMAND = "new";

/** The handoff body: one line, says where the chat came from. */
export const NEW_CHAT_BODY = "Started from Feishu /new: a fresh conversation, previous context is not carried over.";

/** Exactly what a successful /new answers; also asserted by the tests. */
export const NEW_CHAT_OK_TEXT = "✅ 已开新会话，之前的上下文不再带入。";

export type NewChatReplyActions = {
  replyText: (messageId: string, text: string) => Promise<string | undefined>;
};

export type NewChatDeps = {
  /** `orca` CLI runner (the real spawn one, or a stub in tests). */
  run: OrcaRunner;
  /** OWNER_OPEN_ID: the only person allowed to rotate. Unset = nobody can. */
  ownerOpenId?: string;
  /** ORCA_MENTION_AUTOMATION_ID: the automation whose chat gets rotated. */
  mentionAutomationId?: string;
  /** ORCA_BOT_NAME: the bot the bridge runs as (config default "gh"). */
  botName: string;
  log: (event: string, data?: Record<string, unknown>) => void;
  cliTimeoutMs?: number;
  /** Injectable clock so tests can pin the subject's ISO timestamp. */
  now?: () => Date;
};

/** One `orca bot chats` row, as far as this flow cares. */
type RawBotChat = {
  id?: unknown;
  title?: unknown;
  lastActivityAt?: unknown;
  closed?: unknown;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The failing step, as the Feishu reply names it (logs use the English key). */
const STEP_LABELS: Record<string, string> = {
  create: "创建新会话",
  discover: "读取新会话 id",
  edit: "切换自动化到新会话",
};

/**
 * Build the handler the dispatch chain calls for `/new`.
 * Returns false for anything else, so the chain can try the next handler.
 */
export function createNewChatPanel(deps: NewChatDeps) {
  const cliOptions = deps.cliTimeoutMs ? { timeoutMs: deps.cliTimeoutMs } : {};
  const now = deps.now ?? (() => new Date());

  async function handleCommand(event: SlashEvent, actions: NewChatReplyActions): Promise<boolean> {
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
        note: "only OWNER_OPEN_ID may rotate the shared conversation; nothing was sent to orca",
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

    const subject = `Feishu: 新会话 ${now().toISOString()}`;
    let step = "create";
    let newChatId: string | undefined;
    try {
      // 1. Create the fresh chat. `--chat new` needs --type handoff/question;
      //    the subject becomes the chat title, which step 2 matches on.
      await callOrca(deps.run, buildSendArgs(subject), cliOptions);

      // 2. Read the id back. Match by the exact subject (not "the newest row")
      //    so a chat created concurrently cannot be mistaken for ours; among
      //    matches the most recently active one wins.
      step = "discover";
      const listed = await callOrca<{ chats?: RawBotChat[] }>(
        deps.run,
        ["bot", "chats", "--bot", deps.botName],
        cliOptions,
      );
      const matches = (Array.isArray(listed.chats) ? listed.chats : []).filter(
        (chat) => chat?.title === subject && typeof chat.id === "string" && chat.id.trim() && chat.closed !== true,
      );
      const newest = matches.sort(
        (a, b) => (typeof b.lastActivityAt === "number" ? b.lastActivityAt : 0) - (typeof a.lastActivityAt === "number" ? a.lastActivityAt : 0),
      )[0];
      if (!newest) {
        throw new Error(`orca bot chats 里没有标题为「${subject}」的会话，找不到新会话 id`);
      }
      newChatId = (newest.id as string).trim();

      // 3. Point the automation at the new chat. This is the only mutation of
      //    the automation, and the last step: until it succeeds, mentions keep
      //    running in the old chat.
      step = "edit";
      await editAutomation(
        deps.run,
        { id: automationId, extraArgs: ["--runs-in", `chat:${newChatId}`] },
        cliOptions,
      );
    } catch (error) {
      const message = errorMessage(error);
      deps.log("bridge.new_chat_failed", {
        step,
        automationId,
        ...(newChatId ? { chatId: newChatId } : {}),
        bot: deps.botName,
        subject,
        error: message,
      });
      await actions.replyText(
        event.messageId,
        `❌ /new 失败（${STEP_LABELS[step] ?? step}）：${message}。@mention 仍走原会话，自动化未改动。`,
      );
      return true;
    }

    deps.log("bridge.new_chat", { automationId, chatId: newChatId, bot: deps.botName, subject });
    await actions.replyText(event.messageId, NEW_CHAT_OK_TEXT);
    return true;
  }

  /** Step 1's argv, split out so the subject interpolation stays in one place. */
  function buildSendArgs(subject: string): string[] {
    return [
      "orchestration", "send",
      "--to", `bot:${deps.botName}`,
      "--chat", "new",
      "--type", "handoff",
      "--subject", subject,
      "--body", NEW_CHAT_BODY,
    ];
  }

  return {
    commands: [NEW_COMMAND] as const,
    handleCommand,
  };
}

export type NewChatPanel = ReturnType<typeof createNewChatPanel>;