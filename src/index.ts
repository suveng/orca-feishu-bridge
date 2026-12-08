#!/usr/bin/env node
/**
 * orca-feishu-bridge: Feishu @mention -> Orca webhook -> reply back in Feishu.
 *
 *   Feishu  --(WS long connection)-->  this process  --(POST webhook)-->  Orca run
 *   Orca run  --(POST /reply)-->  this process  --(im.message.reply)-->  Feishu thread
 *   Orca wake  --(POST /notify)-->  this process  --(im.message.create)-->  Feishu chat
 */
import { resolve } from "node:path";
import { loadConfig } from "./config.ts";
import { errorMessage, FeishuBridge } from "./feishu.ts";
import { forwardMention } from "./forwarder.ts";
import { captureNotifyChatId } from "./notify-chat.ts";
import { startReplyServer } from "./server.ts";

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

  const feishu = new FeishuBridge({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    domain: config.domain,
    log,
    onMention: async (payload) => {
      captureNotifyChat(payload.chat_id, payload.chat_type);
      await forwardMention({
        webhookUrl: config.orcaWebhookUrl,
        secret: config.bridgeSecret,
        payload,
        log,
      });
    },
  });

  const server = await startReplyServer({
    port: config.port,
    secret: config.bridgeSecret,
    notifyChatId: () => notifyChatId,
    log,
    reply: async (chatId, replyToMessageId, text) => {
      log("reply.received", { chatId, replyToMessageId, chars: text.length });
      return feishu.replyText(replyToMessageId, text);
    },
    // Background wakes: no thread to reply into, no @mention to wait for.
    notify: async (chatId, text) => {
      log("notify.received", { chatId, chars: text.length });
      return feishu.sendText(chatId, text);
    },
    health: () => {
      const connection = feishu.connectionHealth();
      return {
        feishu_connected: connection.connected,
        feishu_connection_state: connection.state,
        feishu_reconnect_attempts: connection.reconnect_attempts,
      };
    },
  });

  log("bridge.started", {
    port: server.port,
    domain: config.domain,
    webhookHost: new URL(config.orcaWebhookUrl).host,
    notifyChatConfigured: Boolean(config.notifyChatId),
    notifyChatPending: !config.notifyChatId,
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
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  log("bridge.failed", { error: errorMessage(error) });
  process.exit(1);
});
