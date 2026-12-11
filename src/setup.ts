#!/usr/bin/env node
/**
 * `npm run setup` — the whole connection, without hand-editing files.
 *
 *   1. QR scan creates the Feishu/Lark app, and FEISHU_APP_ID/_SECRET/_DOMAIN
 *      are written into `.env`.
 *   2. BRIDGE_SECRET is generated when missing (or still a placeholder).
 *   3. PORT is defaulted to 19800 when missing/invalid.
 *   4. ORCA_WEBHOOK_URL is asked for in the terminal (paste the automation's
 *      Copy URL link) and validated before it is written.
 *   5. FEISHU_NOTIFY_CHAT_ID is captured by the running bridge from the first
 *      DM/@mention; it is only written here when given explicitly
 *      (`--notify-chat`) because the chat id cannot be known before the bot has
 *      seen a message.
 *
 * Ported from pi-feishu-bridge `src/feishu/app-register.ts`; that version writes
 * a pi config JSON through TUI prompts, this one writes `.env` through terminal
 * prompts. Nothing here depends on Pi.
 */
import qrcode from "qrcode-terminal";
import * as lark from "@larksuiteoapi/node-sdk";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isGroupPolicy, parseGroupKeywords, type GroupPolicy } from "./group-policy.ts";
import { isValidAutomationId, isValidChatId, isValidOpenId } from "./sched-prompt.ts";
import { isValidBotName, parseEnvFlag } from "./config.ts";
import { readEnvValue, upsertEnv } from "./env-file.ts";

// Kept exported from here because setup is where people look for it.
export { isValidChatId };

/**
 * Extra scopes requested on top of the platform's default app template; the
 * confirm page shows the diff and the scanning owner approves it.
 *
 * - `application:app_slash_command:write`: slash-command panel registration.
 * - `im:message.group_msg`: **sensitive** — all messages in a group, not only
 *   the ones that @mention the bot. Without it Feishu only pushes @mentions.
 *
 * The confirm page may be gated behind a platform gray-scale; when the tenant
 * refuses the addons the flow retries with the default template (see below).
 */
export const REGISTER_APP_TENANT_SCOPES: string[] = [
  "application:app_slash_command:write",
  "im:message.group_msg",
];

/** Written into `.env` when PORT is missing or invalid; config.ts has the same fallback. */
export const DEFAULT_PORT = 19800;

type RegisterResult = {
  client_id: string;
  client_secret: string;
  user_info?: { tenant_brand?: string };
};

export type RegisteredFeishuApp = {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
};

/** One scan round-trip; an empty `tenantScopes` uses the platform default template. */
async function runRegister(options: {
  notify: (text: string) => void;
  tenantScopes?: string[];
}): Promise<RegisterResult> {
  const { notify, tenantScopes } = options;
  notify("Preparing the Feishu/Lark authorization QR code...");

  return (await lark.registerApp({
    source: "orca-feishu-bridge",
    // Extra scopes are additive: the platform base permissions stay, and the
    // confirm page lists the difference for the scanning owner to approve.
    addons: tenantScopes?.length ? { scopes: { tenant: tenantScopes } } : undefined,
    onQRCodeReady(info: { url: string; expireIn: number }) {
      qrcode.generate(info.url, { small: true }, (qr: string) => {
        console.log("");
        console.log(qr);
        console.log(info.url);
        console.log("");
        console.log(`QR code expires in ${info.expireIn} seconds.`);
        console.log(
          "Scan it with Feishu/Lark (mobile app → + → scan), or open the link above on the machine you are logged in on.",
        );
        console.log(
          "On the confirm page, approve the extra permissions; 「获取群组中所有消息」(im:message.group_msg) is a sensitive scope and needs an admin's approval there.",
        );
        console.log("");
      });
    },
    onStatusChange(info: { status?: string }) {
      if (info?.status === "domain_switched") {
        notify("Detected a Lark tenant; switching region to open.larksuite.com.");
      }
    },
  })) as RegisterResult;
}

/**
 * QR-scan app creation with the default-scopes fallback: a tenant that refuses
 * the extra (sensitive) scopes must still be able to create an app, otherwise
 * setup dead-ends before the app exists.
 */
export async function registerFeishuApp(options?: {
  notify?: (text: string) => void;
  tenantScopes?: string[];
}): Promise<RegisteredFeishuApp> {
  const notify = options?.notify ?? ((text: string) => console.log(text));
  const tenantScopes = options?.tenantScopes ?? REGISTER_APP_TENANT_SCOPES;

  let result: RegisterResult;
  try {
    result = await runRegister({ notify, tenantScopes });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    notify(
      `The QR flow did not finish with the extra permissions (${reason}). Retrying with the platform default scopes — you can add 「获取群组中所有消息」(im:message.group_msg) later in the developer console.`,
    );
    result = await runRegister({ notify });
  }

  const domain = result?.user_info?.tenant_brand === "lark" ? "lark" : "feishu";
  return {
    appId: result.client_id,
    appSecret: result.client_secret,
    domain,
  };
}

/** Keep secrets out of scrollback: enough to recognise, not enough to use. */
export function maskSecret(value: string): string {
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** Placeholder values from .env.example do not count as "filled in". */
export function looksUnset(value: string | undefined): boolean {
  if (!value) return true;
  return /^(change-me.*|x{4,}|<.*>|cli_x+)$/i.test(value);
}

export function isValidWebhookUrl(value: string | undefined): boolean {
  if (!value || looksUnset(value)) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function isValidPort(value: string | undefined): boolean {
  if (!value) return false;
  const port = Number.parseInt(value.trim(), 10);
  // Reject "19800abc" and "019800": literal round-trip, same rule as config.ts.
  return Number.isInteger(port) && port > 0 && port <= 65535 && String(port) === value.trim();
}

/** `--group-policy` values; an unknown one is rejected instead of defaulted. */
export function isValidGroupPolicy(value: string | undefined): boolean {
  return isGroupPolicy(value?.trim().toLowerCase());
}

export function generateBridgeSecret(): string {
  return randomBytes(32).toString("hex");
}

export type SetupArgs = {
  orcaWebhook?: string;
  notifyChat?: string;
  port?: string;
  /** GROUP_POLICY: mention | open. */
  groupPolicy?: string;
  /** GROUP_KEYWORDS: comma/semicolon separated, empty string clears it. */
  groupKeywords?: string;
  /** REPLY_TRIGGER: on | off. */
  replyTrigger?: string;
  /** OWNER_OPEN_ID: who may use the mutating /sched and /model buttons. */
  ownerOpenId?: string;
  /** ORCA_MENTION_AUTOMATION_ID: the automation /model edits. */
  mentionAutomationId?: string;
  /** ORCA_BOT_NAME: the bot the bridge runs as; /new creates chats as it. */
  botName?: string;
  /** REACT_EMOJI: instant ack emoji on a mention; "" disables reactions. */
  reactEmoji?: string;
  /** Create a new app even when .env already has usable credentials. */
  rescan: boolean;
  help: boolean;
};

export function parseArgs(argv: string[]): SetupArgs {
  const args: SetupArgs = { rescan: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--orca-webhook":
        args.orcaWebhook = value();
        break;
      case "--notify-chat":
        args.notifyChat = value();
        break;
      case "--port":
        args.port = value();
        break;
      case "--group-policy":
        args.groupPolicy = value();
        break;
      case "--group-keywords":
        args.groupKeywords = value();
        break;
      case "--reply-trigger":
        args.replyTrigger = value();
        break;
      case "--owner-open-id":
        args.ownerOpenId = value();
        break;
      case "--mention-automation-id":
        args.mentionAutomationId = value();
        break;
      case "--bot-name":
        args.botName = value();
        break;
      case "--react-emoji":
        args.reactEmoji = value();
        break;
      case "--rescan":
        args.rescan = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg} (see --help)`);
    }
  }
  return args;
}

export const USAGE = `Usage: npm run setup -- [options]

  (no options)          QR scan (skipped if .env already has an app), then ask
                        for the Orca automation URL
  --orca-webhook <url>  write this automation URL instead of asking
  --notify-chat <id>    where POST /notify lands (oc_…); otherwise the running
                        bridge captures it from the first DM/@mention
  --port <number>       local HTTP port (default ${DEFAULT_PORT})
  --group-policy <p>    mention (default) = only @bot triggers in a group;
                        open = every group/thread message (needs the sensitive
                        im:message.group_msg scope). DMs always pass
  --group-keywords <s>  comma-separated words that trigger without @ in a
                        group; pass "" to clear
  --reply-trigger <s>   on/off: replying to a bot message continues without @
  --owner-open-id <id>  the Feishu user (ou_…) allowed to use the mutating
                        /sched and /model buttons; unset = nobody can (reads
                        stay open). Read it from a feishu.mention log line
  --mention-automation-id <uuid>
                        the "Feishu: answer @mention" automation the /model
                        card edits (a full id from orca automations list --json)
  --bot-name <name>     the Orca bot the bridge runs as (default gh); /new
                        creates the fresh conversation as this bot
  --react-emoji <s>     instant ack reaction on a mention (default Get; DONE/CRY
                        mark the outcome). Pass "" to disable reactions
  --rescan              create another app even if .env already has credentials
  -h, --help            this text`;

export type SetupOptions = {
  envPath: string;
  /** `.env.example` to seed a missing `.env` from. */
  examplePath: string;
  /** Terminal question; resolves `undefined` on end-of-input. */
  ask: (question: string) => Promise<string | undefined>;
  notify: (text: string) => void;
  /** Terminal available? Without one the URL must arrive via --orca-webhook. */
  interactive: boolean;
  args: SetupArgs;
  /** Injectable for tests; defaults to the real QR flow. */
  registerApp?: (options: { notify: (text: string) => void }) => Promise<RegisteredFeishuApp>;
  generateSecret?: () => string;
  /** Called after every `.env` write (the bridge must know it already wrote). */
  onEnvWritten?: () => void;
  /** Called right before the URL prompt, after `.env` already has the secret. */
  onWebhookPrompt?: () => void;
};

export type SetupResult = {
  envPath: string;
  created: boolean;
  seededFromExample: boolean;
  appId: string;
  appCreated: boolean;
  secretGenerated: boolean;
  port: number;
  webhookUrl?: string;
  webhookMissing: boolean;
  notifyChatId?: string;
  /** True when the running bridge still has to capture the chat id. */
  notifyChatPending: boolean;
  /** Effective group trigger policy written to / read from .env. */
  groupPolicy: GroupPolicy;
  groupKeywords: string[];
  replyTrigger: boolean;
  /** OWNER_OPEN_ID as it stands after this run (undefined = nobody may mutate). */
  ownerOpenId?: string;
  /** ORCA_MENTION_AUTOMATION_ID as it stands after this run. */
  mentionAutomationId?: string;
  /** ORCA_BOT_NAME as it stands after this run (default "gh"). */
  botName: string;
  /** REACT_EMOJI as it stands after this run ("" = reactions disabled). */
  reactEmoji: string;
  updatedKeys: string[];
};

/** Apply the setup flow and persist `.env`. Returns what happened, for printing and tests. */
export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const { envPath, examplePath, notify, args } = options;
  const registerApp = options.registerApp ?? ((input) => registerFeishuApp(input));
  const generateSecret = options.generateSecret ?? generateBridgeSecret;

  const existed = existsSync(envPath);
  const seededFromExample = !existed && existsSync(examplePath);
  const current = existed
    ? readFileSync(envPath, "utf8")
    : seededFromExample
      ? readFileSync(examplePath, "utf8")
      : "";
  const read = (key: string) => readEnvValue(current, key);
  const updates: Record<string, string> = {};
  const updatedKeys: string[] = [];
  const set = (key: string, value: string) => {
    updates[key] = value;
    updatedKeys.push(key);
  };

  // 1. The app: reuse usable credentials, otherwise run the QR flow. Re-scanning
  //    on every setup run would pile up half-configured apps on the tenant.
  const existingAppId = read("FEISHU_APP_ID");
  const existingSecret = read("FEISHU_APP_SECRET");
  const reusable = !looksUnset(existingAppId) && !looksUnset(existingSecret) && !args.rescan;

  let appId = existingAppId?.trim() ?? "";
  let appCreated = false;
  if (reusable) {
    notify(`Reusing the app already in .env (${appId}); pass --rescan to create a new one.`);
  } else {
    const app = await registerApp({ notify });
    appId = app.appId;
    appCreated = true;
    set("FEISHU_APP_ID", app.appId);
    set("FEISHU_APP_SECRET", app.appSecret);
    set("FEISHU_DOMAIN", app.domain);
  }

  // 2. BRIDGE_SECRET: a placeholder secret that reaches Orca is worse than none.
  let secretGenerated = false;
  const existingBridgeSecret = read("BRIDGE_SECRET");
  if (looksUnset(existingBridgeSecret)) {
    set("BRIDGE_SECRET", generateSecret());
    secretGenerated = true;
  }

  // 3. PORT: written as an explicit default so .env is self-describing.
  const existingPort = read("PORT");
  const flagPort = args.port;
  if (flagPort !== undefined && !isValidPort(flagPort)) {
    throw new Error(`--port must be an integer between 1 and 65535, got "${flagPort}"`);
  }
  let port: number;
  if (flagPort !== undefined) {
    port = Number.parseInt(flagPort, 10);
    set("PORT", String(port));
  } else if (isValidPort(existingPort)) {
    port = Number.parseInt(existingPort!.trim(), 10);
  } else {
    port = DEFAULT_PORT;
    set("PORT", String(port));
  }

  // 4. FEISHU_NOTIFY_CHAT_ID: only explicit overrides land here. The chat id does
  //    not exist before the bot has seen a message, so the bridge captures it.
  let notifyChatId: string | undefined = isValidChatId(read("FEISHU_NOTIFY_CHAT_ID"))
    ? read("FEISHU_NOTIFY_CHAT_ID")!.trim()
    : undefined;
  if (args.notifyChat !== undefined) {
    if (!isValidChatId(args.notifyChat)) {
      throw new Error(`--notify-chat must look like a Feishu chat id (oc_…), got "${args.notifyChat}"`);
    }
    notifyChatId = args.notifyChat.trim();
    set("FEISHU_NOTIFY_CHAT_ID", notifyChatId);
  }

  // 4b. Group trigger policy: the flags are the only reason to write these keys.
  //     Without them the bridge uses GROUP_POLICY=mention / REPLY_TRIGGER=off
  //     and the values already in .env (or its seeded template) stay untouched.
  const rawPolicy = read("GROUP_POLICY")?.trim().toLowerCase();
  let groupPolicy: GroupPolicy = isGroupPolicy(rawPolicy) ? rawPolicy : "mention";
  if (args.groupPolicy !== undefined) {
    if (!isValidGroupPolicy(args.groupPolicy)) {
      throw new Error(`--group-policy must be mention or open, got "${args.groupPolicy}"`);
    }
    groupPolicy = args.groupPolicy.trim().toLowerCase() as GroupPolicy;
    set("GROUP_POLICY", groupPolicy);
  }

  let groupKeywords = parseGroupKeywords(read("GROUP_KEYWORDS"));
  if (args.groupKeywords !== undefined) {
    groupKeywords = parseGroupKeywords(args.groupKeywords);
    // Empty is a legitimate value here: it clears the keywords.
    set("GROUP_KEYWORDS", groupKeywords.join(","));
  }

  let replyTrigger: boolean;
  try {
    replyTrigger = parseEnvFlag(read("REPLY_TRIGGER"), "REPLY_TRIGGER");
  } catch {
    // A junk value in .env must not block setup: treat it as off and say so.
    notify(`REPLY_TRIGGER in .env is not on/off; treating it as off (pass --reply-trigger to rewrite it).`);
    replyTrigger = false;
  }
  if (args.replyTrigger !== undefined) {
    try {
      replyTrigger = parseEnvFlag(args.replyTrigger, "--reply-trigger");
    } catch {
      throw new Error(`--reply-trigger must be on or off, got "${args.replyTrigger}"`);
    }
    set("REPLY_TRIGGER", replyTrigger ? "on" : "off");
  }

  // 4c. Owner gate + /model target. Both are only written when given: an empty
  //     OWNER_OPEN_ID means "nobody may mutate", which is the safe default and
  //     must not be turned into a placeholder that looks configured.
  const existingOwner = read("OWNER_OPEN_ID");
  let ownerOpenId: string | undefined = isValidOpenId(existingOwner) ? existingOwner!.trim() : undefined;
  if (args.ownerOpenId !== undefined) {
    const trimmed = args.ownerOpenId.trim();
    // Empty clears it again (e.g. handing the bot to somebody else).
    if (trimmed === "") {
      ownerOpenId = undefined;
      set("OWNER_OPEN_ID", "");
    } else {
      if (!isValidOpenId(trimmed)) {
        throw new Error(`--owner-open-id must look like a Feishu open id (ou_…), got "${args.ownerOpenId}"`);
      }
      ownerOpenId = trimmed;
      set("OWNER_OPEN_ID", trimmed);
    }
  } else if (existingOwner?.trim() && !isValidOpenId(existingOwner)) {
    notify(`OWNER_OPEN_ID in .env is not an ou_… open id; treating it as unset (pass --owner-open-id to fix it).`);
  }

  // 4d. REACT_EMOJI: only an explicit flag writes it; empty is legitimate (it
  //     disables the instant ack reaction). Unset means the default "Get".
  let reactEmoji = read("REACT_EMOJI")?.trim() ?? "Get";
  if (args.reactEmoji !== undefined) {
    reactEmoji = args.reactEmoji.trim();
    set("REACT_EMOJI", reactEmoji);
  }

  const existingMentionAutomation = read("ORCA_MENTION_AUTOMATION_ID");
  let mentionAutomationId: string | undefined = isValidAutomationId(existingMentionAutomation)
    ? existingMentionAutomation!.trim()
    : undefined;
  if (args.mentionAutomationId !== undefined) {
    const trimmed = args.mentionAutomationId.trim();
    if (trimmed === "") {
      mentionAutomationId = undefined;
      set("ORCA_MENTION_AUTOMATION_ID", "");
    } else {
      if (!isValidAutomationId(trimmed)) {
        throw new Error(
          `--mention-automation-id must be the full automation UUID (orca automations list --json), got "${args.mentionAutomationId}"`,
        );
      }
      mentionAutomationId = trimmed;
      set("ORCA_MENTION_AUTOMATION_ID", trimmed);
    }
  }

  // 4e. ORCA_BOT_NAME: only an explicit flag writes it; unset means the default
  //     "gh" (the bot this bridge runs as). /new mails bot:<name> --chat new.
  const existingBotName = read("ORCA_BOT_NAME")?.trim();
  let botName = existingBotName || "gh";
  if (!isValidBotName(botName)) {
    notify(`ORCA_BOT_NAME in .env is not a bot name; treating it as "gh" (pass --bot-name to fix it).`);
    botName = "gh";
  }
  if (args.botName !== undefined) {
    const trimmed = args.botName.trim();
    if (!isValidBotName(trimmed)) {
      throw new Error(`--bot-name must be an Orca bot name (letters/digits/._-), got "${args.botName}"`);
    }
    botName = trimmed;
    set("ORCA_BOT_NAME", botName);
  }

  if (!existed && !seededFromExample && updatedKeys.length === 0) {
    throw new Error("nothing to write: no app credentials and no values given");
  }

  // The automation the URL belongs to needs BRIDGE_SECRET, and the command printed
  // for it reads the secret from `.env`. So write everything else first, prompt for
  // the URL after, and write that once it is valid.
  const flush = (): void => {
    const { text } = upsertEnv(current, updates);
    if (existed) {
      writeFileSync(envPath, text);
    } else {
      // .env holds the app secret and the bridge secret: new files are owner-only.
      writeFileSync(envPath, text, { mode: 0o600 });
    }
    options.onEnvWritten?.();
  };
  flush();

  // 5. ORCA_WEBHOOK_URL: only the owner can supply it (Orca prints it in the UI),
  //    so ask until it parses, and keep an already-correct value untouched.
  let webhookUrl: string | undefined;
  let webhookMissing = false;
  const existingWebhook = read("ORCA_WEBHOOK_URL");
  if (args.orcaWebhook !== undefined) {
    if (!isValidWebhookUrl(args.orcaWebhook)) {
      throw new Error(`--orca-webhook must be an http(s) URL, got "${args.orcaWebhook}"`);
    }
    webhookUrl = args.orcaWebhook.trim();
    set("ORCA_WEBHOOK_URL", webhookUrl);
  } else if (isValidWebhookUrl(existingWebhook)) {
    webhookUrl = existingWebhook!.trim();
    notify(`Keeping the automation URL already in .env (${webhookUrl}).`);
  } else if (options.interactive) {
    notify("");
    notify("Orca automation URL — in Orca open the automation card and click Copy URL.");
    notify("(That link is what wakes the agent; it is not printed by any CLI.)");
    notify("No automation yet? Its secret is generated above and already in .env, so create it");
    notify("now with the command below and paste its Copy URL on the next line.");
    options.onWebhookPrompt?.();
    for (;;) {
      const answer = (await options.ask("Paste the automation webhook URL: "))?.trim();
      if (answer === undefined || answer === "") {
        notify("No URL entered; leaving ORCA_WEBHOOK_URL unset. Re-run `npm run setup` when you have it.");
        webhookMissing = true;
        break;
      }
      if (!isValidWebhookUrl(answer)) {
        notify("That does not look like an http(s) URL (expected something like https://…/hook). Try again, or press Ctrl-D to skip.");
        continue;
      }
      webhookUrl = answer;
      set("ORCA_WEBHOOK_URL", answer);
      break;
    }
  } else {
    notify("No terminal to ask for ORCA_WEBHOOK_URL; pass --orca-webhook <url> next time.");
    webhookMissing = true;
  }
  if (webhookUrl !== undefined) flush();

  return {
    envPath,
    created: !existed,
    seededFromExample,
    appId,
    appCreated,
    secretGenerated,
    port,
    webhookUrl,
    webhookMissing,
    notifyChatId,
    notifyChatPending: notifyChatId === undefined,
    groupPolicy,
    groupKeywords,
    replyTrigger,
    ...(ownerOpenId !== undefined ? { ownerOpenId } : {}),
    ...(mentionAutomationId !== undefined ? { mentionAutomationId } : {}),
    botName,
    reactEmoji,
    updatedKeys,
  };
}

/**
 * The automation guidance printed right before the URL prompt. Exported so a
 * test can assert it carries the rotate branch (the /new rotation is executed
 * by the run, never by the bridge) and the live-run-mirror rule without
 * driving the interactive setup.
 */
export function printAutomationCommand(log: (line: string) => void = console.log): void {
  log("");
  log("Orca automation (run this in the same shell — it reads the secret from .env,");
  log("so the secret is never printed or pasted):");
  log("  set -a; . ./.env; set +a");
  log('  orca automations create --bot <your-bot> --name "Feishu: answer @mention" \\');
  log('    --on "webhook.call where=\\"body.bridge_secret = $BRIDGE_SECRET\\" subject-from=body.root_id pick=body.chat_id,body.message_id,body.root_id,body.sender_name,body.text,body.quote,body.attachments,body.card_id,body.mirrored,body.rotate,body.new_session,body.bind_key" \\');
  log("    --prompt '<paste the prompt from README §4>'");
  log("The prompt must use body.card_id: the bridge already posted the 正在回复… card when");
  log("the mention arrived, so the run streams into that id with /card/update and /card/final");
  log("instead of calling /card/create. If card_id is absent or /card/update answers 404");
  log("(unknown card_id), fall back to /card/create (and to /reply if that fails too).");
  log("The prompt must also include the rotate branch (README §4): /new forwards a synthetic");
  log("mention with rotate=true, and the RUN creates the fresh chat and repoints the automation");
  log("(the bridge has no Orca caller identity and never runs `orchestration send` itself).");
  log("For session routing (ROUTING=session, README §3.6) the prompt also needs the");
  log("new_session branch: 新建一条 forwards new_session=true + bind_key, and the RUN creates");
  log("the fresh chat and POSTs /session/bind (the @mention automation is NOT repointed).");
  log("And the live-run-mirror rule (README §3/§4): when the body carries mirrored:true the");
  log("bridge renders the run into the card itself, so the run must NOT POST /card/update or");
  log("/card/final — it just answers normally and the bridge finalizes the card.");
  log("Then click Copy URL on the new automation card and paste it here.");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const envPath = process.env.BRIDGE_ENV_FILE?.trim() || resolve(process.cwd(), ".env");
  const examplePath = resolve(process.cwd(), ".env.example");

  let wroteEnv = false;
  process.on("SIGINT", () => {
    console.log("");
    console.log(wroteEnv ? "Setup interrupted after writing .env." : "Setup cancelled; .env was not modified.");
    process.exit(130);
  });

  console.log("Feishu app setup");
  console.log("----------------");
  console.log("One command: scan a QR code to create the app, paste the Orca automation URL,");
  console.log("and .env is complete. No hand-editing.");
  console.log("");

  const readline = await import("node:readline/promises");
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const ask = async (question: string): Promise<string | undefined> => {
    if (!rl) return undefined;
    try {
      // Empty answer on end-of-input: resolve undefined instead of throwing.
      return await rl.question(question);
    } catch {
      return undefined;
    }
  };

  let result: SetupResult;
  try {
    result = await runSetup({
      envPath,
      examplePath,
      args,
      interactive,
      ask,
      notify: (text) => console.log(text),
      onEnvWritten: () => {
        wroteEnv = true;
      },
      onWebhookPrompt: printAutomationCommand,
    });
  } finally {
    rl?.close();
  }
  wroteEnv = true;

  const secret = readEnvValue(readFileSync(envPath, "utf8"), "BRIDGE_SECRET") ?? "";
  console.log("");
  console.log(`App:  ${result.appId}${result.appCreated ? " (created by QR)" : " (reused from .env)"}`);
  console.log(`Wrote ${result.envPath}${result.created ? (result.seededFromExample ? " (seeded from .env.example)" : " (new file)") : ""}`);
  console.log(`Updated: ${result.updatedKeys.length > 0 ? result.updatedKeys.join(", ") : "nothing (all values were already set)"}`);
  if (result.secretGenerated) {
    console.log(
      `Generated BRIDGE_SECRET (${maskSecret(secret)}) — the Orca automation has to match it; the command below reads it from .env, so it never has to be pasted or echoed.`,
    );
  }
  console.log(`Local endpoint: http://127.0.0.1:${result.port} (/reply, /notify, /card/*, /health)`);
  console.log(
    `Group policy: ${result.groupPolicy}`
      + (result.groupKeywords.length > 0 ? ` (keywords: ${result.groupKeywords.join(", ")})` : "")
      + (result.replyTrigger ? ", reply-trigger on" : ""),
  );
  if (result.groupPolicy === "open") {
    console.log("  `open` needs the sensitive im:message.group_msg scope; without it Feishu only sends @mentions.");
  }
  if (result.ownerOpenId) {
    console.log(`Owner gate: ${result.ownerOpenId} may use the /sched and /model buttons.`);
  } else {
    console.log("Owner gate: not configured — nobody can use the /sched and /model buttons yet.");
    console.log("  Read the owner's open id from a `feishu.mention` log line (senderOpenId, ou_…), then:");
    console.log("  npm run setup -- --owner-open-id ou_xxx");
  }
  if (result.mentionAutomationId) {
    console.log(`/model edits automation ${result.mentionAutomationId}.`);
  } else {
    console.log("  /model needs ORCA_MENTION_AUTOMATION_ID: npm run setup -- --mention-automation-id <uuid>");
  }
  console.log(`/new forwards rotate=true to that automation; the run rotates its conversation as bot ${result.botName} (ORCA_BOT_NAME).`);
  console.log("The automation prompt needs the rotate branch from README §4 (the bridge itself never runs `orchestration send`).");
  console.log(
    result.reactEmoji
      ? `Emoji ack: ${result.reactEmoji} on every mention, settled to DONE/CRY when the run ends.`
      : "Emoji ack: disabled (REACT_EMOJI is empty).",
  );

  console.log("");
  console.log("Next steps");
  console.log("1. Developer console → your app → 版本管理与发布: create a version and publish it,");
  console.log("   then have an admin approve it. The bot receives nothing before that.");
  console.log("2. Events & Callbacks → Event Configuration: keep the long-connection mode and add");
  console.log("   the event im.message.receive_v1 and (for the card stop button) card.action.trigger.");
  console.log("   Features → Bot: enable the bot capability. After the first publish the bridge also");
  console.log("   registers /help, /status, /sched, /model and /new in the `/` dropdown (logged as feishu.slash_registered).");
  if (result.webhookMissing) {
    console.log(`3. The automation URL is still missing: click Copy URL on the automation card and`);
    console.log(`   run: npm run setup -- --orca-webhook '<url>'`);
  } else {
    console.log("3. Automation URL is in .env — the Orca automation it points at must exist (README, step 4).");
  }
  console.log("4. npm start");
  console.log("5. In Feishu, DM the bot (or @mention it in a group). That first message is captured as");
  console.log("   FEISHU_NOTIFY_CHAT_ID, so later POST /notify calls land in the same chat; the bridge");
  console.log("   logs `bridge.notify_chat_captured` and writes the id into .env.");
  console.log("   Override it any time with: npm run setup -- --notify-chat oc_xxx");
  if (secret && (result.webhookMissing || !result.webhookUrl)) {
    printAutomationCommand();
  }

  // The registerApp poll loop leaves no handles behind, but do not hang if it did.
  process.exit(0);
}

// Only run when executed directly (runSetup/registerFeishuApp are importable in tests).
const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
const self = resolve(fileURLToPath(import.meta.url));
if (invoked === self || invoked === self.replace(/\.ts$/, ".js")) {
  main().catch((error) => {
    console.error("");
    console.error(`Setup failed: ${error instanceof Error ? error.message : String(error)}`);
    console.error("Nothing else was written to .env. You can also create the app by hand");
    console.error("(developer console → create custom app) and run setup again with --orca-webhook.");
    process.exit(1);
  });
}
