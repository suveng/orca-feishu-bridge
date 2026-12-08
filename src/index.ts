#!/usr/bin/env node
/**
 * orca-feishu-bridge: Feishu @mention -> Orca webhook -> reply back in Feishu.
 *
 *   Feishu  --(WS long connection)-->  this process  --(POST webhook)-->  Orca run
 *   Orca run  --(POST /card/create)-->  this process  --> "正在回复…" CardKit card
 *   Orca run  --(POST /card/update)-->  this process  --> streams the answer into it
 *   Orca run  --(POST /card/final)-->  this process  --> done / failed / stopped
 *   Orca run  --(POST /reply)-->  this process  --(im.message.reply)-->  Feishu thread
 *   Orca wake  --(POST /notify)-->  this process  --(im.message.create)-->  Feishu chat
 */
import { resolve, dirname } from "node:path";
import { CardService } from "./card-kit.ts";
import { loadConfig } from "./config.ts";
import { errorMessage, FeishuBridge } from "./feishu.ts";
import { forwardMention } from "./forwarder.ts";
import { createBridgeHandlers } from "./handlers.ts";
import { captureNotifyChatId } from "./notify-chat.ts";
import { createSpawnRunner } from "./orca-cli.ts";
import { createSchedPanel } from "./sched-panel.ts";
import { SentMessageStore } from "./sent-messages.ts";
import { startReplyServer, type BridgeHealth } from "./server.ts";
import { createSlashHandler } from "./slash-panel.ts";

function log(event: string, data: Record<string, unknown> = {}): void {
  const line = { ts: new Date().toISOString(), event, ...data };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/**
 * Where the bridge may persist the chat id it captured. `npm start` loads `.env`
 * from the working directory, so that is the file to update; BRIDGE_ENV_FILE
 * overrides it for other layouts.
 */
function envFilePath(): string {
  return process.env.BRIDGE_ENV_FILE?.trim() || resolve(process.cwd(), ".env");
}

/** How many forwarded mentions keep their thread root for card stop logging. */
const MENTION_MEMORY = 500;

async function main(): Promise<void> {
  const config = loadConfig();

  // Captured at runtime when FEISHU_NOTIFY_CHAT_ID is unset: the owner should not
  // have to hunt for a chat id, so the first DM/@mention becomes the notify target.
  let notifyChatId = config.notifyChatId;
  const captureNotifyChat = (chatId: string, chatType: "group" | "p2p"): void => {
    if (notifyChatId || !chatId) return;
    // Point /notify at this chat immediately, then try to remember it on disk.
    notifyChatId = chatId;
    captureNotifyChatId({ envPath: envFilePath(), chatId, chatType, log });
  };

  // The automation only knows chat_id/reply_to_message_id when it calls /card/*,
  // so remember which thread each forwarded message belongs to. That is what
  // lets a stop press log `root_id` instead of just a message id.
  const mentions = new Map<string, { rootId: string; chatId: string }>();
  const rememberMention = (messageId: string, rootId: string, chatId: string): void => {
    mentions.set(messageId, { rootId, chatId });
    while (mentions.size > MENTION_MEMORY) {
      const oldest = mentions.keys().next();
      if (oldest.done) break;
      mentions.delete(oldest.value);
    }
  };

  // Group/thread trigger policy, fixed at start (change .env + restart).
  const group = {
    policy: config.groupPolicy,
    keywords: config.groupKeywords,
    replyTrigger: config.replyTrigger,
  };

  // The ids of every message this bridge sends, so REPLY_TRIGGER still knows
  // the second half of a thread after a restart.
  const sentMessages = new SentMessageStore({ path: config.stateFile, log });

  // Declared before the bridge so the card callback can reach it; assigned below.
  let cards: CardService | undefined;

  // One snapshot source for GET /health and `/status`, so the two never drift.
  const connectionHealth = (): BridgeHealth => {
    const connection = feishu.connectionHealth();
    return {
      feishu_connected: connection.connected,
      feishu_connection_state: connection.state,
      feishu_reconnect_attempts: connection.reconnect_attempts,
    };
  };

  // `/help` and `/status`, answered by the bridge instead of Orca.
  const handleSlashCommand = createSlashHandler({
    health: connectionHealth,
    notifyChatConfigured: () => Boolean(notifyChatId),
    notifyChatId: () => notifyChatId,
    inboxDir: config.inboxDir,
    group,
    log,
  });

  // `/sched` and `/model`: the only commands that shell out to the orca CLI.
  // Orca owns those automations; this process only reads and asks for edits.
  const schedPanel = createSchedPanel({
    run: createSpawnRunner(config.orcaCli),
    ...(config.ownerOpenId ? { ownerOpenId: config.ownerOpenId } : {}),
    ...(config.mentionAutomationId ? { mentionAutomationId: config.mentionAutomationId } : {}),
    presets: config.modelPresets,
    bridgeDir: dirname(envFilePath()),
    port: config.port,
    log,
  });

  // The dispatch order lives in handlers.ts: `/sched` + `/model` before
  // `/help` + `/status` for text, sched/model buttons before the stop button for
  // cards. It is created lazily so it can reach the Feishu client below.
  let handlers: ReturnType<typeof createBridgeHandlers> | undefined;
  const bridgeHandlers = (): ReturnType<typeof createBridgeHandlers> => {
    handlers ??= createBridgeHandlers({
      sched: schedPanel,
      slash: handleSlashCommand,
      // A DM is how the owner claims the notify chat; `/help` counts as a message.
      beforeSlash: (event) => {
        if (event.chatType === "p2p") captureNotifyChat(event.chatId, "p2p");
      },
      stop: async (value, operatorOpenId) => cards?.handleStop(value, operatorOpenId) ?? undefined,
      replyText: (messageId, text) => feishu.replyText(messageId, text),
      log,
    });
    return handlers;
  };

  const feishu = new FeishuBridge({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    domain: config.domain,
    inboxDir: config.inboxDir,
    group,
    sentMessages,
    onSlashCommand: (event, actions) => bridgeHandlers().onSlashCommand(event, actions),
    log,
    onMention: async (payload) => {
      rememberMention(payload.message_id, payload.root_id, payload.chat_id);
      captureNotifyChat(payload.chat_id, payload.chat_type);
      await forwardMention({
        webhookUrl: config.orcaWebhookUrl,
        secret: config.bridgeSecret,
        payload,
        log,
      });
    },
    onCardAction: (event) => bridgeHandlers().onCardAction(event),
  });

  cards = new CardService({
    api: feishu.cardKitApi(),
    log,
    rootIdFor: (replyToMessageId) => mentions.get(replyToMessageId)?.rootId,
  });
  const cardService = cards;

  const server = await startReplyServer({
    port: config.port,
    secret: config.bridgeSecret,
    notifyChatId: () => notifyChatId,
    log,
    // /reply renders markdown (text / post / card) instead of shipping raw `**`.
    reply: async (chatId, replyToMessageId, text) => {
      log("reply.received", { chatId, replyToMessageId, chars: text.length });
      return feishu.replyMarkdown(replyToMessageId, text);
    },
    // Background wakes: no thread to reply into, no @mention to wait for.
    notify: async (chatId, text) => {
      log("notify.received", { chatId, chars: text.length });
      return feishu.sendText(chatId, text);
    },
    cards: {
      create: async ({ chatId, replyToMessageId }) => {
        const state = await cardService.create({ chatId, replyToMessageId });
        // A reply to the streaming card must count as a reply to the bot.
        sentMessages.remember(state.messageId);
        return { cardId: state.cardId, messageId: state.messageId };
      },
      update: async (cardId, text) => {
        const updated = await cardService.update(cardId, text);
        return { chars: updated.card.fullText.length, pushed: updated.pushed };
      },
      final: async (cardId, text, status) => {
        const state = await cardService.final(cardId, text, status);
        return { status: state.status };
      },
    },
    health: connectionHealth,
  });

  log("bridge.started", {
    port: server.port,
    domain: config.domain,
    webhookHost: new URL(config.orcaWebhookUrl).host,
    notifyChatConfigured: Boolean(config.notifyChatId),
    notifyChatPending: !config.notifyChatId,
    inboxDir: config.inboxDir,
    groupPolicy: group.policy,
    groupKeywords: group.keywords,
    replyTrigger: group.replyTrigger,
    stateFile: config.stateFile,    ownerConfigured: Boolean(config.ownerOpenId),
    mentionAutomationId: config.mentionAutomationId ?? null,
    orcaCli: config.orcaCli,
    modelPresets: config.modelPresets.map((preset) => preset.id),
  });

  try {
    await feishu.start();
  } catch (error) {
    await server.close();
    throw error;
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log("bridge.stopping", { signal });
    await server.close();
    await feishu.stop();
    sentMessages.dispose();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  log("bridge.failed", { error: errorMessage(error) });
  process.exit(1);
});
