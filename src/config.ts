/**
 * All runtime configuration comes from the environment.
 * Nothing is read from disk and no credential has a default.
 */
import { isGroupPolicy, parseGroupKeywords, type GroupPolicy } from "./group-policy.ts";
import { parseModelPresets, type ModelPreset } from "./sched-card.ts";
import { isValidAutomationId, isValidOpenId } from "./sched-prompt.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MIRROR_IDLE_END_MS,
  DEFAULT_MIRROR_MAX_STEPS,
  DEFAULT_MIRROR_POLL_MS,
  DEFAULT_MIRROR_STALE_MS,
} from "./run-mirror.ts";
import { DEFAULT_SESSION_POLL_MS, DEFAULT_SESSION_TURN_TIMEOUT_MS } from "./session-router.ts";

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
  /**
   * Who may wake the automation in a group/thread: `mention` (default) needs
   * @bot, a GROUP_KEYWORDS hit or a reply to a bot message; `open` takes every
   * message (needs the im:message.group_msg scope). DMs always pass.
   */
  groupPolicy: GroupPolicy;
  /** Keywords that trigger without @ under `mention` (comma/semicolon separated). */
  groupKeywords: string[];
  /** REPLY_TRIGGER: replying to a bot message continues without @. */
  replyTrigger: boolean;
  /**
   * Where the outbound message ids are remembered (REPLY_TRIGGER needs them
   * after a restart). Defaults to `.bridge-state.json` next to `.env`.
   */
  stateFile: string;
  /**
   * OWNER_OPEN_ID: the only Feishu user allowed to mutate automations from a
   * card. Unset means nobody can (reads stay open to the whole chat).
   */
  ownerOpenId?: string;
  /**
   * ORCA_MENTION_AUTOMATION_ID: the `Feishu: answer @mention` automation whose
   * model/effort the `/model` card edits.
   */
  mentionAutomationId?: string;
  /**
   * ORCA_BOT_NAME: the Orca bot the bridge runs as. The `/new` rotate text
   * names it so the automation RUN creates the fresh conversation with
   * `orchestration send --to bot:<name> --chat new` (the bridge itself has no
   * Orca caller identity and never spawns that command). Default "gh".
   */
  botName: string;
  /** `orca` binary (ORCA_CLI) — the PATH of a GUI-launched bridge is short. */
  orcaCli: string;
  /** MODEL_PRESETS: the small fixed list `/model` offers. */
  modelPresets: ModelPreset[];
  /**
   * REACT_EMOJI: the instant ack reaction on a mention (default "Get", same as
   * pi-feishu-bridge). An empty string disables reactions entirely.
   */
  reactEmoji: string;
  /**
   * MIRROR_RUN (default on): after forwarding a mention, tail the run's pi
   * session JSONL and render its tool steps into the card while it runs
   * (a pure-text run streams its growing text; the answer lands in the final).
   */
  mirrorEnabled: boolean;
  /** MIRROR_POLL_MS: tail/render interval (default 1500). */
  mirrorPollMs: number;
  /** MIRROR_MAX_STEPS: newest tool steps rendered on the card (default 12). */
  mirrorMaxSteps: number;
  /** MIRROR_INCLUDE_THINKING (default off): render thinking blocks too. */
  mirrorIncludeThinking: boolean;
  /** MIRROR_IDLE_MS: session silent this long = run over (default 90000). */
  mirrorIdleMs: number;
  /**
   * MIRROR_STALE_MS: hard backstop — a pre-created card still running this
   * long after its forward is finalized done with a note (default 600000).
   */
  mirrorStaleMs: number;
  /**
   * MIRROR_BOT_CWD: the Orca bot folder the webhook run executes in; its pi
   * session directory is derived from it. Default ~/.orca/bots/gh.
   */
  mirrorBotCwd: string;
  /**
   * ROUTING: `webhook` (default) forwards every mention to the @mention
   * automation; `session` routes bound Feishu conversations directly into
   * their Orca chat (agent send/read/wait) and prompts unbound ones to pick
   * or create a session. /new and the webhook automation keep working in
   * both modes (README §3.6).
   */
  routing: "webhook" | "session";
  /** SESSION_POLL_MS: agent read/render interval in session mode (default 1500). */
  sessionPollMs: number;
  /** SESSION_TURN_TIMEOUT_MS: hard cap for one session turn (default 30 min). */
  sessionTurnTimeoutMs: number;
};

import { defaultInboxDir } from "./inbox.ts";
import { defaultStateFilePath } from "./sent-messages.ts";

const REQUIRED = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "ORCA_WEBHOOK_URL", "BRIDGE_SECRET"] as const;

const DEFAULT_PORT = 19800;

const TRUTHY = new Set(["1", "true", "yes", "on", "开", "是"]);
const FALSY = new Set(["0", "false", "no", "off", ""]);

/** `REPLY_TRIGGER=on` / `1` / `true`; anything unset means off. */
export function parseEnvFlag(value: string | undefined, key: string, fallback = false): boolean {
  const raw = value?.trim().toLowerCase();
  if (raw === undefined) return fallback;
  if (TRUTHY.has(raw)) return true;
  if (FALSY.has(raw)) return false;
  throw new Error(`${key} must be on/off (or 1/0, true/false), got "${value}"`);
}

/** An integer env var with bounds; unset means the default, garbage is fatal. */
function parseEnvInt(value: string | undefined, key: string, fallback: number, min: number, max: number): number {
  const raw = value?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== raw || parsed < min || parsed > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}, got "${value}"`);
  }
  return parsed;
}

/** An Orca bot name is a directory under ~/.orca/bots: no spaces, no paths. */
export function isValidBotName(value: string | undefined): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.trim());
}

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

  // Owner gate: a malformed open id would silently lock every card action (or,
  // worse, look configured while matching nobody), so it is a config error.
  const ownerOpenId = env.OWNER_OPEN_ID?.trim() || undefined;
  if (ownerOpenId !== undefined && !isValidOpenId(ownerOpenId)) {
    throw new Error(`OWNER_OPEN_ID must look like a Feishu open id (ou_…), got "${ownerOpenId}"`);
  }
  const mentionAutomationId = env.ORCA_MENTION_AUTOMATION_ID?.trim() || undefined;
  if (mentionAutomationId !== undefined && !isValidAutomationId(mentionAutomationId)) {
    throw new Error(
      `ORCA_MENTION_AUTOMATION_ID must be the full automation UUID (orca automations list --json), got "${mentionAutomationId}"`,
    );
  }

  // A malformed bot name would make the /new rotate text name a bot that does
  // not exist; an unset one means the default, not an error.
  const rawBotName = env.ORCA_BOT_NAME?.trim();
  if (rawBotName && !isValidBotName(rawBotName)) {
    throw new Error(`ORCA_BOT_NAME must be an Orca bot name (letters/digits/._-), got "${env.ORCA_BOT_NAME}"`);
  }

  // Group trigger policy: an unknown value is a config error, not a silent
  // fallback — silently answering every group message is a security problem.
  const rawPolicy = env.GROUP_POLICY?.trim().toLowerCase() || undefined;
  if (rawPolicy !== undefined && !isGroupPolicy(rawPolicy)) {
    throw new Error(`GROUP_POLICY must be mention or open, got "${env.GROUP_POLICY}"`);
  }
  const groupPolicy: GroupPolicy = isGroupPolicy(rawPolicy) ? rawPolicy : "mention";

  // Routing mode: an unknown value is a config error, not a silent fallback —
  // silently routing messages into the wrong conversation is worse than refusing
  // to start.
  const rawRouting = env.ROUTING?.trim().toLowerCase() || "webhook";
  if (rawRouting !== "webhook" && rawRouting !== "session") {
    throw new Error(`ROUTING must be webhook or session, got "${env.ROUTING}"`);
  }

  return {
    feishuAppId: env.FEISHU_APP_ID!.trim(),
    feishuAppSecret: env.FEISHU_APP_SECRET!.trim(),
    orcaWebhookUrl,
    bridgeSecret: env.BRIDGE_SECRET!.trim(),
    port,
    domain,
    notifyChatId: env.FEISHU_NOTIFY_CHAT_ID?.trim() || undefined,
    inboxDir: defaultInboxDir(env as NodeJS.ProcessEnv),
    groupPolicy,
    groupKeywords: parseGroupKeywords(env.GROUP_KEYWORDS),
    replyTrigger: parseEnvFlag(env.REPLY_TRIGGER, "REPLY_TRIGGER"),
    stateFile: defaultStateFilePath(env as NodeJS.ProcessEnv),
    ...(ownerOpenId !== undefined ? { ownerOpenId } : {}),
    ...(mentionAutomationId !== undefined ? { mentionAutomationId } : {}),
    botName: rawBotName || "gh",
    orcaCli: env.ORCA_CLI?.trim() || "orca",
    modelPresets: parseModelPresets(env.MODEL_PRESETS),
    // Unset means the default ack emoji; an explicit empty value disables it.
    reactEmoji: env.REACT_EMOJI === undefined ? "Get" : env.REACT_EMOJI.trim(),
    mirrorEnabled: parseEnvFlag(env.MIRROR_RUN, "MIRROR_RUN", true),
    mirrorPollMs: parseEnvInt(env.MIRROR_POLL_MS, "MIRROR_POLL_MS", DEFAULT_MIRROR_POLL_MS, 250, 60_000),
    mirrorMaxSteps: parseEnvInt(env.MIRROR_MAX_STEPS, "MIRROR_MAX_STEPS", DEFAULT_MIRROR_MAX_STEPS, 1, 100),
    mirrorIncludeThinking: parseEnvFlag(env.MIRROR_INCLUDE_THINKING, "MIRROR_INCLUDE_THINKING"),
    mirrorIdleMs: parseEnvInt(env.MIRROR_IDLE_MS, "MIRROR_IDLE_MS", DEFAULT_MIRROR_IDLE_END_MS, 5_000, 3_600_000),
    mirrorStaleMs: parseEnvInt(env.MIRROR_STALE_MS, "MIRROR_STALE_MS", DEFAULT_MIRROR_STALE_MS, 10_000, 86_400_000),
    mirrorBotCwd: env.MIRROR_BOT_CWD?.trim() || join(homedir(), ".orca", "bots", "gh"),
    routing: rawRouting,
    sessionPollMs: parseEnvInt(env.SESSION_POLL_MS, "SESSION_POLL_MS", DEFAULT_SESSION_POLL_MS, 250, 60_000),
    sessionTurnTimeoutMs: parseEnvInt(env.SESSION_TURN_TIMEOUT_MS, "SESSION_TURN_TIMEOUT_MS", DEFAULT_SESSION_TURN_TIMEOUT_MS, 30_000, 7_200_000),
  };
}
