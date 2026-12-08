#!/usr/bin/env node
/**
 * `npm run setup` — create a Feishu/Lark app by scanning a QR code, then write
 * its credentials into `.env`.
 *
 * Ported from pi-feishu-bridge `src/feishu/app-register.ts`, minus the
 * pi-extension parts: the QR is printed in the terminal and progress goes to
 * stdout instead of the Pi TUI. The HTTP/polling half is the SDK's
 * `registerApp()`; nothing here depends on Pi.
 */
import qrcode from "qrcode-terminal";
import * as lark from "@larksuiteoapi/node-sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvValue, upsertEnv } from "./env-file.ts";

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
      `The QR flow did not finish with the extra permissions (${reason}). Retrying with the platform default scopes — you can add 「获取群组中所有消息」 (im:message.group_msg) later in the developer console.`,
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
function mask(value: string): string {
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** Placeholder values from .env.example do not count as "filled in". */
function looksUnset(value: string | undefined): boolean {
  if (!value) return true;
  return /^(change-me.*|x{4,}|<.*>|cli_x+)$/i.test(value);
}

type EnvCredentials = {
  envPath: string;
  examplePath: string;
  app: RegisteredFeishuApp;
};

/**
 * Persist the credentials: only FEISHU_APP_ID/FEISHU_APP_SECRET/FEISHU_DOMAIN
 * are touched. BRIDGE_SECRET, PORT, ORCA_WEBHOOK_URL, FEISHU_NOTIFY_CHAT_ID and
 * comments stay exactly as they were.
 */
export function writeEnvCredentials(options: EnvCredentials): {
  envPath: string;
  existed: boolean;
  seededFromExample: boolean;
  replaced: string[];
  added: string[];
  text: string;
} {
  const existed = existsSync(options.envPath);
  const seededFromExample = !existed && existsSync(options.examplePath);
  const base = existed
    ? readFileSync(options.envPath, "utf8")
    : seededFromExample
      ? readFileSync(options.examplePath, "utf8")
      : "";

  const { text, replaced, added } = upsertEnv(base, {
    FEISHU_APP_ID: options.app.appId,
    FEISHU_APP_SECRET: options.app.appSecret,
    FEISHU_DOMAIN: options.app.domain,
  });

  if (existed) {
    writeFileSync(options.envPath, text);
  } else {
    // .env holds the app secret and the bridge secret: new files are owner-only.
    writeFileSync(options.envPath, text, { mode: 0o600 });
  }
  return { envPath: options.envPath, existed, seededFromExample, replaced, added, text };
}

async function main(): Promise<void> {
  const cwd = process.cwd();
  const envPath = resolve(cwd, ".env");
  const examplePath = resolve(cwd, ".env.example");

  let wroteEnv = false;
  process.on("SIGINT", () => {
    console.log("");
    console.log(wroteEnv ? "Setup interrupted after writing .env." : "Setup cancelled; .env was not modified.");
    process.exit(130);
  });

  console.log("Feishu app setup by QR code");
  console.log("---------------------------");
  console.log("This creates a NEW Feishu/Lark app (do not reuse the app of another bridge: two");
  console.log("bridges on one app id split the long-connection events between them).");
  console.log("");

  const app = await registerFeishuApp({ notify: (text) => console.log(text) });

  const written = writeEnvCredentials({ envPath, examplePath, app });
  wroteEnv = true;
  const { text, replaced } = written;

  console.log("");
  console.log(`App created: ${app.appId} (secret ${mask(app.appSecret)}, domain ${app.domain})`);
  const origin = written.existed ? "" : written.seededFromExample ? " (seeded from .env.example)" : " (new file)";
  console.log(`Wrote ${written.envPath}${origin}`);
  console.log(
    replaced.length > 0
      ? `Replaced: ${replaced.join(", ")} — every other line was left alone.`
      : "Added: FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_DOMAIN — every other line was left alone.",
  );

  const missing = (["ORCA_WEBHOOK_URL", "BRIDGE_SECRET"] as const).filter((key) => looksUnset(readEnvValue(text, key)));
  console.log("");
  console.log("Next steps");
  console.log("1. Developer console → your app → 版本管理与发布: create a version and publish it,");
  console.log("   then have an admin approve it. The bot receives nothing before that.");
  console.log("2. Events & Callbacks → Event Configuration: keep the long-connection mode and add");
  console.log("   the event im.message.receive_v1. Features → Bot: enable the bot capability.");
  if (missing.length > 0) {
    console.log(`3. Fill in .env: ${missing.join(", ")} (see .env.example for what each one is).`);
  } else {
    console.log("3. .env already has ORCA_WEBHOOK_URL and BRIDGE_SECRET — nothing to fill in.");
  }
  console.log("4. npm start");
  console.log("5. In Feishu, DM the bot or @mention it in the target chat, then read chat_id from the");
  console.log("   bridge's feishu.mention log line and put it in FEISHU_NOTIFY_CHAT_ID for /notify.");
  console.log("");
  console.log("Kept as is: BRIDGE_SECRET, PORT, ORCA_WEBHOOK_URL, FEISHU_NOTIFY_CHAT_ID.");
  console.log("npm run check verifies the code still type-checks.");

  // The registerApp poll loop leaves no handles behind, but do not hang if it did.
  process.exit(0);
}

// Only run when executed directly (registerFeishuApp is importable in tests).
const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
const self = resolve(fileURLToPath(import.meta.url));
if (invoked === self || invoked === self.replace(/\.ts$/, ".js")) {
  main().catch((error) => {
    console.error("");
    console.error(`Setup failed: ${error instanceof Error ? error.message : String(error)}`);
    console.error("Nothing was written to .env. You can also create the app by hand");
    console.error("(developer console → create custom app) and fill FEISHU_APP_ID/FEISHU_APP_SECRET yourself.");
    process.exit(1);
  });
}
