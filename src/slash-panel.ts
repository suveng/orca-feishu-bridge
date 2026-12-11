/**
 * `/help` and `/status`: answers for the commands the panel advertises.
 *
 * Both are handled inside the bridge (never forwarded to Orca): they report on
 * the bridge itself, and `/help` is what a new user sees before the automation
 * is even set up. `/status` renders the same snapshot `GET /health` serves,
 * read through the injected `health()` so the two can never disagree.
 *
 * Feishu has no ephemeral message API for bots: the help card is a normal card
 * reply in the thread (it only *describes* the bot, it never starts a run), so
 * "ephemeral" here means "purely informational", and it is safe to delete.
 */
import { createMarkdownCard } from "./markdown.ts";
import type { MentionPayload } from "./payload.ts";
import type { BridgeHealth } from "./server.ts";
import type { GroupPolicy } from "./group-policy.ts";
import type { SlashEvent } from "./slash-commands.ts";

/** What the panel may do to Feishu; the bridge binds these to the reply APIs. */
export type SlashActions = {
  replyText: (messageId: string, text: string) => Promise<string | undefined>;
  replyCard: (messageId: string, card: object) => Promise<string | undefined>;
  /**
   * Forward a mention payload through the normal mention path (emoji ack +
   * pre-created streaming card + webhook). Only `/new` uses it, for the
   * synthetic rotate payload; the bridge binds it to the same onMention
   * callback a real @mention goes through.
   */
  forwardMention?: (payload: MentionPayload) => Promise<void>;
};

export type SlashPanelDeps = {
  /** `GET /health`'s data source. */
  health: () => BridgeHealth;
  notifyChatConfigured: () => boolean;
  /** Read per command: the bridge captures the chat id after start. */
  notifyChatId?: () => string | undefined;
  inboxDir: string;
  group: { policy: GroupPolicy; keywords: string[]; replyTrigger: boolean };
  log: (event: string, data?: Record<string, unknown>) => void;
};

const HELP_COMMAND = "help";
const STATUS_COMMAND = "status";

export function helpMarkdown(): string {
  return [
    "**和机器人对话**",
    "- 私聊直接发消息；群里 @机器人 提问（群聊策略为 `open` 时不用 @）",
    "- 回复机器人的消息可以继续追问（需开启 `REPLY_TRIGGER`，重启后也记得）",
    "- 可以带图片、文件、zip：桥接会下载到收件箱，再把路径交给 Orca 运行",
    "",
    "**命令**",
    "| 命令 | 作用 |",
    "| --- | --- |",
    "| `/help` | 这份说明 |",
    "| `/status` | 飞书连接、通知会话、收件箱、群聊策略 |",
    "| `/sched` | 定时任务卡片：暂停/恢复、删除、把通知改到当前会话 |",
    "| `/model` | 切换回答用的模型 / 思考强度（改 Orca 里的 @mention 自动化） |",
    "| `/new` | 开新会话：@mention 换到新的 Orca 会话，旧上下文不再带入（仅 owner） |",
    "| `/chats` | Orca 会话列表：把本话题接入一条会话（`ROUTING=session`，绑定仅 owner） |",
    "| `/where` | 本话题绑定的是哪条 Orca 会话（`ROUTING=session`） |",
    "",
    "**定时任务**：新建任务不用命令，直接在聊天里说要它什么时候做什么，",
    "机器人会在 Orca 里建一个 `Feishu sched:` 自动化，跑完把结果发回这里。",
    "",
    "**回复长什么样**",
    "- 短答案用纯文本，列表/标题走富文本，长答案或代码块走卡片",
    "- 同一话题的多条消息折叠进同一个 `root_id`，Orca 那边是一次会话",
    "- 群里每 @ 一次就是一轮 Orca 自动化；没有 @ 时按群聊策略决定",
  ].join("\n");
}

export function buildHelpCard(): object {
  return panelCard("机器人能做什么", helpMarkdown(), "turquoise");
}

export type StatusSnapshot = {
  health: BridgeHealth;
  notifyChatConfigured: boolean;
  notifyChatId?: string;
  inboxDir: string;
  group: SlashPanelDeps["group"];
};

/** The status body as markdown, split out so tests can assert on the text. */
export function statusMarkdown(snapshot: StatusSnapshot): string {
  const health = snapshot.health;
  const connection = health.feishu_connected
    ? `🟢 已连接（state: \`${health.feishu_connection_state}\`，重连 ${health.feishu_reconnect_attempts} 次）`
    : `🔴 未连接（state: \`${health.feishu_connection_state}\`，重连 ${health.feishu_reconnect_attempts} 次）`;
  const notify = snapshot.notifyChatConfigured
    ? `✅ \`${snapshot.notifyChatId || "已配置"}\``
    : "⚠️ 未配置（第一条私聊 / @ 会被自动记录到 `.env`）";
  const keywords = snapshot.group.keywords.length > 0 ? snapshot.group.keywords.join(", ") : "（无）";
  const policy =
    snapshot.group.policy === "open"
      ? "`open` — 群/话题里每条消息都触发"
      : "`mention` — 只有 @机器人 才触发";

  return [
    `**飞书长连接**：${connection}`,
    `**通知会话**（POST /notify 的落点）：${notify}`,
    `**收件箱**：\`${snapshot.inboxDir}\``,
    `**群聊策略**：${policy}`,
    `**关键词触发**：${keywords}`,
    `**回复续聊**：${snapshot.group.replyTrigger ? "开（回复机器人消息无需 @）" : "关"}`,
    "",
    "_私聊始终不需要 @；`open` 需要应用已开通 `im:message.group_msg`（敏感权限）。_",
  ].join("\n");
}

export function buildStatusCard(snapshot: StatusSnapshot): object {
  return panelCard("桥接状态", statusMarkdown(snapshot), "blue");
}

/** Plain-text version of /status, used when the card reply fails. */
export function statusText(snapshot: StatusSnapshot): string {
  return statusMarkdown(snapshot)
    .replace(/\*\*/g, "")
    .replace(/`/g, "");
}

/**
 * Build the handler the bridge calls for a recognised slash command.
 * Returns true when this command was answered; false lets the message continue
 * to Orca (an unknown `/command` is just text to the automation).
 */
export function createSlashHandler(deps: SlashPanelDeps) {
  return async function handleSlashCommand(event: SlashEvent, actions: SlashActions): Promise<boolean> {
    if (event.name !== HELP_COMMAND && event.name !== STATUS_COMMAND) return false;

    deps.log("feishu.slash_command", {
      command: event.name,
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: event.chatType,
    });

    if (event.name === HELP_COMMAND) {
      try {
        await actions.replyCard(event.messageId, buildHelpCard());
      } catch (error) {
        // A card the tenant rejects (e.g. card schema disabled) must not turn
        // /help into silence: fall back to the same text as a plain message.
        deps.log("feishu.slash_card_failed", { command: event.name, error: errorMessage(error) });
        await actions.replyText(event.messageId, `机器人能做什么\n\n${helpMarkdown()}`);
      }
      return true;
    }

    const snapshot: StatusSnapshot = {
      health: deps.health(),
      notifyChatConfigured: deps.notifyChatConfigured(),
      notifyChatId: deps.notifyChatId?.(),
      inboxDir: deps.inboxDir,
      group: deps.group,
    };
    try {
      await actions.replyCard(event.messageId, buildStatusCard(snapshot));
    } catch (error) {
      deps.log("feishu.slash_card_failed", { command: event.name, error: errorMessage(error) });
      await actions.replyText(event.messageId, statusText(snapshot));
    }
    return true;
  };
}

/** Card with one markdown body; the panel never needs more than that. */
function panelCard(title: string, content: string, template: string): object {
  const card = createMarkdownCard(title, content) as {
    header: { title: { tag: string; content: string }; template: string };
  };
  card.header.template = template;
  return card;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
