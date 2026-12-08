/**
 * All runtime configuration comes from the environment.
 * Nothing is read from disk and no credential has a default.
 */

export type FeishuDomain = "feishu" | "lark";

export type BridgeConfig = {
  feishuAppId: string;
  feishuAppSecret: string;
  /** Per-automation URL from Orca (Copy URL on the automation's card). */
  orcaWebhookUrl: string;
  /** Shared secret: sent to Orca as X-Bridge-Secret, required on POST /reply. */
  bridgeSecret: string;
  /** Local reply endpoint port, 127.0.0.1 only. */
  port: number;
  /** feishu = open.feishu.cn (China), lark = open.larksuite.com (international). */
  domain: FeishuDomain;
  /**
   * Default chat for POST /notify (owner DM or a designated group). Optional:
   * without it a /notify call must carry chat_id itself.
   */
  notifyChatId?: string;
  /**
   * Attachment landing zone: `<inboxDir>/<message_id>/<name>`.
   * Defaults to `<cwd>/inbox`, overridable with BRIDGE_INBOX_DIR.
   */
  inboxDir: string;
};

import { defaultInboxDir } from "./inbox.ts";

const REQUIRED = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "ORCA_WEBHOOK_URL", "BRIDGE_SECRET"] as const;

const DEFAULT_PORT = 19800;

export function loadConfig(env: Record<string, string | undefined> = process.env): BridgeConfig {
  const missing = REQUIRED.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`missing required env: ${missing.join(", ")} (see .env.example)`);
  }

  const rawPort = env.PORT?.trim() || String(DEFAULT_PORT);
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || String(port) !== rawPort) {
    throw new Error(`PORT must be an integer between 1 and 65535, got "${rawPort}"`);
  }

  const orcaWebhookUrl = env.ORCA_WEBHOOK_URL!.trim();
  let parsed: URL;
  try {
    parsed = new URL(orcaWebhookUrl);
  } catch {
    throw new Error("ORCA_WEBHOOK_URL must be an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`ORCA_WEBHOOK_URL must be http(s), got "${parsed.protocol}"`);
  }

  const domain: FeishuDomain = env.FEISHU_DOMAIN?.trim().toLowerCase() === "lark" ? "lark" : "feishu";

  return {
    feishuAppId: env.FEISHU_APP_ID!.trim(),
    feishuAppSecret: env.FEISHU_APP_SECRET!.trim(),
    orcaWebhookUrl,
    bridgeSecret: env.BRIDGE_SECRET!.trim(),
    port,
    domain,
    notifyChatId: env.FEISHU_NOTIFY_CHAT_ID?.trim() || undefined,
    inboxDir: defaultInboxDir(env as NodeJS.ProcessEnv),
  };
}
