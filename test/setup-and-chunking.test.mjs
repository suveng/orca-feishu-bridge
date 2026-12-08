/**
 * `npm run setup` writes only the app credentials into .env; the chunking it
 * reuses for /notify must stay under Feishu's 6000-character limit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readEnvValue, upsertEnv } from "../src/env-file.ts";
import { splitText } from "../src/feishu.ts";

// Same shape/placeholders as the real .env.example.
const TEMPLATE = `# Feishu app
FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
FEISHU_DOMAIN=feishu

# Orca
ORCA_WEBHOOK_URL=https://<orca-webhook-host>/<automation-key>
BRIDGE_SECRET=change-me-to-a-long-random-string
PORT=19800
FEISHU_NOTIFY_CHAT_ID=
`;

test("upsertEnv replaces only the keys it owns", () => {
  const { text, replaced, added } = upsertEnv(TEMPLATE, {
    FEISHU_APP_ID: "cli_new",
    FEISHU_APP_SECRET: "new-secret",
    FEISHU_DOMAIN: "lark",
  });
  assert.deepEqual(replaced, ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_DOMAIN"]);
  assert.deepEqual(added, []);
  assert.match(text, /^FEISHU_APP_ID=cli_new$/m);
  assert.match(text, /^FEISHU_APP_SECRET=new-secret$/m);
  assert.match(text, /^FEISHU_DOMAIN=lark$/m);
  // Everything the setup flow does not own must survive byte-for-byte.
  assert.match(text, /^BRIDGE_SECRET=change-me-to-a-long-random-string$/m);
  assert.match(text, /^PORT=19800$/m);
  assert.match(text, /^ORCA_WEBHOOK_URL=https:\/\/<orca-webhook-host>\/<automation-key>$/m);
  assert.match(text, /^FEISHU_NOTIFY_CHAT_ID=$/m);
  assert.match(text, /^# Orca$/m);
  assert.ok(text.endsWith("\n"));
  assert.equal(
    text,
    TEMPLATE.replace("cli_xxxxxxxxxxxxxxxx", "cli_new")
      .replace("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "new-secret")
      .replace("FEISHU_DOMAIN=feishu", "FEISHU_DOMAIN=lark"),
  );
});

test("upsertEnv appends keys that are missing and keeps the file tidy", () => {
  const { text, replaced, added } = upsertEnv("BRIDGE_SECRET=keep-me\nPORT=19800\n", {
    FEISHU_APP_ID: "cli_new",
    FEISHU_APP_SECRET: "s3cr3t",
  });
  assert.deepEqual(replaced, []);
  assert.deepEqual(added, ["FEISHU_APP_ID", "FEISHU_APP_SECRET"]);
  assert.equal(text, "BRIDGE_SECRET=keep-me\nPORT=19800\nFEISHU_APP_ID=cli_new\nFEISHU_APP_SECRET=s3cr3t\n");
  assert.equal(readEnvValue(text, "BRIDGE_SECRET"), "keep-me");
});

test("upsertEnv quotes values that need it and keeps export prefixes", () => {
  const { text } = upsertEnv("export FEISHU_APP_ID=old\n", {
    FEISHU_APP_ID: "cli_new",
    FEISHU_APP_SECRET: 'has space#and"quote',
    FEISHU_DOMAIN: "",
  });
  assert.match(text, /^export FEISHU_APP_ID=cli_new$/m);
  assert.match(text, /^FEISHU_APP_SECRET="has space#and\\"quote"$/m);
  assert.match(text, /^FEISHU_DOMAIN=""$/m);
});

test("upsertEnv refuses newlines and bad keys", () => {
  assert.throws(() => upsertEnv("", { FEISHU_APP_ID: "a\nb" }), /must not contain a newline/);
  assert.throws(() => upsertEnv("", { "bad key": "x" }), /invalid env key/);
});

test("splitText keeps /notify chunks under Feishu's 6000-character limit", () => {
  const line = "x".repeat(99) + "\n"; // newline breaks are preferred
  const long = line.repeat(200); // ~20k chars
  const chunks = splitText(long, 6000);
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) assert.ok(chunk.length <= 6000, `chunk of ${chunk.length}`);
  assert.equal(chunks.join("").replace(/\s/g, ""), long.replace(/\s/g, ""));

  assert.deepEqual(splitText("short", 6000), ["short"]);
  assert.deepEqual(splitText("   ", 6000), ["(empty reply)"]);
});

// ---------------------------------------------------------------------------
// Interactive setup: one command, no hand-editing. The QR flow is stubbed so
// these run offline; everything else is the real code path.
// ---------------------------------------------------------------------------

async function tempEnv(name, content) {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), `bridge-${name}-`));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  writeFileSync(examplePath, TEMPLATE);
  if (content !== undefined) writeFileSync(envPath, content);
  return { dir, envPath, examplePath };
}

function stubSetup(overrides = {}) {
  const answers = [...(overrides.answers ?? [])];
  const asked = [];
  const notes = [];
  let registered = 0;
  return {
    asked,
    notes,
    get registered() {
      return registered;
    },
    options: {
      interactive: true,
      notify: (text) => notes.push(text),
      ask: async (question) => {
        asked.push(question);
        return answers.length > 0 ? answers.shift() : undefined;
      },
      registerApp: async () => {
        registered += 1;
        return { appId: "cli_from_qr", appSecret: "qr-secret", domain: "lark" };
      },
      generateSecret: () => "f".repeat(64),
      args: { rescan: false, help: false },
      ...overrides,
    },
  };
}

const URL_ANSWER = "https://orca.example/automation/abc123";

test("setup completes the whole .env in one run: QR app, secret, port, URL", async () => {
  const { readFileSync, statSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const { envPath, examplePath } = await tempEnv("fresh");
  const harness = stubSetup({ answers: [URL_ANSWER] });

  const result = await runSetup({ envPath, examplePath, ...harness.options });
  const env = readFileSync(envPath, "utf8");

  assert.equal(result.appCreated, true);
  assert.equal(result.secretGenerated, true);
  assert.equal(result.port, 19800);
  assert.equal(result.webhookUrl, URL_ANSWER);
  assert.equal(result.webhookMissing, false);
  assert.equal(result.notifyChatPending, true);
  assert.deepEqual(
    result.updatedKeys.sort(),
    // PORT=19800 is already valid in the seeded template, so it is kept, not rewritten.
    ["BRIDGE_SECRET", "FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_DOMAIN", "ORCA_WEBHOOK_URL"].sort(),
  );
  assert.match(env, /^FEISHU_APP_ID=cli_from_qr$/m);
  assert.match(env, /^FEISHU_APP_SECRET=qr-secret$/m);
  assert.match(env, /^FEISHU_DOMAIN=lark$/m);
  assert.match(env, /^BRIDGE_SECRET=f{64}$/m);
  assert.match(env, /^PORT=19800$/m);
  assert.match(env, new RegExp(`^ORCA_WEBHOOK_URL=${URL_ANSWER}$`, "m"));
  // Chat id stays empty on purpose: the bridge captures it from the first message.
  assert.match(env, /^FEISHU_NOTIFY_CHAT_ID=$/m);
  assert.equal(statSync(envPath).mode & 0o777, 0o600);
  assert.equal(harness.asked.length, 1);
  assert.match(harness.asked[0], /webhook URL/i);
});

test("setup writes the secret before asking for the URL, so the automation can be created in between", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const { envPath, examplePath } = await tempEnv("ordering");
  const harness = stubSetup({ answers: [URL_ANSWER] });

  let atPrompt = "";
  let wroteBeforePrompt = false;
  const result = await runSetup({
    envPath,
    examplePath,
    ...harness.options,
    onEnvWritten: () => {
      wroteBeforePrompt = true;
    },
    onWebhookPrompt: () => {
      atPrompt = readFileSync(envPath, "utf8");
    },
  });

  assert.equal(wroteBeforePrompt, true);
  assert.equal(atPrompt.includes("BRIDGE_SECRET=" + "f".repeat(64)), true, "secret must be on disk before the prompt");
  assert.equal(atPrompt.includes("ORCA_WEBHOOK_URL=" + URL_ANSWER), false, "URL only lands after the answer");
  assert.equal(result.webhookUrl, URL_ANSWER);
  assert.equal(existsSync(envPath), true);
  assert.match(readFileSync(envPath, "utf8"), new RegExp(`^ORCA_WEBHOOK_URL=${URL_ANSWER}$`, "m"));
});

test("setup re-prompts until the pasted URL parses", async () => {
  const { readFileSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const { envPath, examplePath } = await tempEnv("retry");
  const harness = stubSetup({ answers: ["not a url", "ftp://wrong/scheme", URL_ANSWER] });

  const result = await runSetup({ envPath, examplePath, ...harness.options });

  assert.equal(result.webhookUrl, URL_ANSWER);
  assert.equal(harness.asked.length, 3);
  assert.match(readFileSync(envPath, "utf8"), new RegExp(`^ORCA_WEBHOOK_URL=${URL_ANSWER}$`, "m"));
  assert.ok(harness.notes.some((note) => /does not look like an http\(s\) URL/.test(note)));
});

test("setup keeps values the owner already set and does not re-scan the app", async () => {
  const { readFileSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const before = [
    "# my bridge",
    "FEISHU_APP_ID=cli_existing",
    "FEISHU_APP_SECRET=existing-secret",
    "FEISHU_DOMAIN=feishu",
    "ORCA_WEBHOOK_URL=https://orca.example/already",
    "BRIDGE_SECRET=my-real-secret",
    "PORT=19999",
    "FEISHU_NOTIFY_CHAT_ID=oc_owner_dm",
    "",
  ].join("\n");
  const { envPath, examplePath } = await tempEnv("reuse", before);
  const harness = stubSetup({ answers: [] });

  const result = await runSetup({ envPath, examplePath, ...harness.options });

  assert.equal(result.appCreated, false);
  assert.equal(result.secretGenerated, false);
  assert.equal(result.port, 19999);
  assert.equal(result.webhookUrl, "https://orca.example/already");
  assert.equal(result.notifyChatId, "oc_owner_dm");
  assert.equal(result.notifyChatPending, false);
  assert.deepEqual(result.updatedKeys, []);
  assert.equal(harness.registered, 0);
  assert.equal(harness.asked.length, 0);
  // Byte-for-byte unchanged: reuse must not churn the file.
  assert.equal(readFileSync(envPath, "utf8"), before);
});

test("setup replaces placeholder secrets and a broken port", async () => {
  const { readFileSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const before = [
    "FEISHU_APP_ID=cli_existing",
    "FEISHU_APP_SECRET=existing-secret",
    "ORCA_WEBHOOK_URL=https://orca.example/already",
    "BRIDGE_SECRET=change-me-to-a-long-random-string",
    "PORT=not-a-port",
    "FEISHU_NOTIFY_CHAT_ID=",
    "",
  ].join("\n");
  const { envPath, examplePath } = await tempEnv("placeholder", before);
  const harness = stubSetup({ answers: [] });

  const result = await runSetup({ envPath, examplePath, ...harness.options });
  const env = readFileSync(envPath, "utf8");

  assert.equal(result.appCreated, false);
  assert.equal(result.secretGenerated, true);
  assert.equal(result.port, 19800);
  assert.match(env, /^BRIDGE_SECRET=f{64}$/m);
  assert.match(env, /^PORT=19800$/m);
  assert.match(env, /^FEISHU_APP_ID=cli_existing$/m);
});

test("setup flags set the values without prompting", async () => {
  const { readFileSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const { envPath, examplePath } = await tempEnv("flags");
  const harness = stubSetup({
    answers: [],
    args: {
      rescan: false,
      help: false,
      orcaWebhook: "https://orca.example/from/flag",
      notifyChat: "oc_flag_chat",
      port: "20001",
    },
  });

  const result = await runSetup({ envPath, examplePath, ...harness.options });
  const env = readFileSync(envPath, "utf8");

  assert.equal(harness.asked.length, 0);
  assert.equal(result.port, 20001);
  assert.equal(result.notifyChatId, "oc_flag_chat");
  assert.equal(result.notifyChatPending, false);
  assert.match(env, /^PORT=20001$/m);
  assert.match(env, /^FEISHU_NOTIFY_CHAT_ID=oc_flag_chat$/m);
  assert.match(env, /^ORCA_WEBHOOK_URL=https:\/\/orca\.example\/from\/flag$/m);
});

test("setup without a terminal (or with no answer) reports the missing URL instead of failing", async () => {
  const { runSetup } = await import("../src/setup.ts");
  const { envPath, examplePath } = await tempEnv("noninteractive");
  const harness = stubSetup({ interactive: false, answers: [] });

  const result = await runSetup({ envPath, examplePath, ...harness.options });

  assert.equal(result.webhookMissing, true);
  assert.equal(result.webhookUrl, undefined);
  assert.ok(harness.notes.some((note) => /--orca-webhook/.test(note)));

  const skipped = stubSetup({ answers: [""] });
  const second = await tempEnv("skip");
  const skippedResult = await runSetup({ envPath: second.envPath, examplePath: second.examplePath, ...skipped.options });
  assert.equal(skippedResult.webhookMissing, true);
});

test("setup rejects bad flag values instead of writing them", async () => {
  const { runSetup } = await import("../src/setup.ts");
  const { envPath, examplePath } = await tempEnv("badflags");
  const harness = stubSetup({ answers: [] });

  await assert.rejects(
    runSetup({ envPath, examplePath, ...harness.options, args: { rescan: false, help: false, port: "70000" } }),
    /--port must be an integer/,
  );
  await assert.rejects(
    runSetup({ envPath, examplePath, ...harness.options, args: { rescan: false, help: false, orcaWebhook: "nope" } }),
    /--orca-webhook must be an http\(s\) URL/,
  );
  await assert.rejects(
    runSetup({ envPath, examplePath, ...harness.options, args: { rescan: false, help: false, notifyChat: "张三" } }),
    /--notify-chat must look like a Feishu chat id/,
  );
});

test("setup --rescan creates a new app even with credentials in .env", async () => {
  const { readFileSync } = await import("node:fs");
  const { runSetup } = await import("../src/setup.ts");
  const before = "FEISHU_APP_ID=cli_existing\nFEISHU_APP_SECRET=old\nORCA_WEBHOOK_URL=https://orca.example/a\nBRIDGE_SECRET=s\n";
  const { envPath, examplePath } = await tempEnv("rescan", before);
  const harness = stubSetup({ answers: [], args: { rescan: true, help: false } });

  const result = await runSetup({ envPath, examplePath, ...harness.options });

  assert.equal(result.appCreated, true);
  assert.match(readFileSync(envPath, "utf8"), /^FEISHU_APP_ID=cli_from_qr$/m);
});

test("parseArgs reads flags and rejects unknown ones", async () => {
  const { parseArgs } = await import("../src/setup.ts");
  assert.deepEqual(parseArgs([]), { rescan: false, help: false });
  assert.deepEqual(parseArgs(["--orca-webhook", "https://x/y", "--notify-chat", "oc_1", "--port", "20000", "--rescan"]), {
    orcaWebhook: "https://x/y",
    notifyChat: "oc_1",
    port: "20000",
    rescan: true,
    help: false,
  });
  assert.throws(() => parseArgs(["--port"]), /--port needs a value/);
  assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
});

test("validators keep placeholders and junk out of .env", async () => {
  const { isValidChatId, isValidPort, isValidWebhookUrl, looksUnset } = await import("../src/setup.ts");
  assert.equal(looksUnset("change-me-to-a-long-random-string"), true);
  assert.equal(looksUnset("cli_xxxxxxxxxxxxxxxx"), true);
  assert.equal(looksUnset("real-value"), false);
  assert.equal(isValidWebhookUrl("https://orca.example/hook"), true);
  assert.equal(isValidWebhookUrl("http://127.0.0.1:9/hook"), true);
  assert.equal(isValidWebhookUrl("javascript:alert(1)"), false);
  assert.equal(isValidWebhookUrl("orca.example/hook"), false);
  assert.equal(isValidPort("19800"), true);
  assert.equal(isValidPort("019800"), false);
  assert.equal(isValidPort("70000"), false);
  assert.equal(isValidChatId("oc_abc123"), true);
  assert.equal(isValidChatId("owner DM"), false);
});

// ---------------------------------------------------------------------------
// Runtime capture of FEISHU_NOTIFY_CHAT_ID: the first DM/@mention becomes the
// notify target and is remembered in .env.
// ---------------------------------------------------------------------------

test("captureNotifyChatId writes the id into .env and keeps every other line", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { captureNotifyChatId } = await import("../src/notify-chat.ts");
  const { dir } = await tempEnv("capture");
  const { join } = await import("node:path");
  const envPath = join(dir, ".env");
  const before = 'FEISHU_APP_ID=cli_x\nBRIDGE_SECRET=keep\nPORT=19800\nFEISHU_NOTIFY_CHAT_ID=\n';
  writeFileSync(envPath, before);

  const logs = [];
  const result = captureNotifyChatId({ envPath, chatId: "oc_first_dm", chatType: "p2p", log: (event, data) => logs.push({ event, ...data }) });

  assert.equal(result.persisted, true);
  assert.equal(readFileSync(envPath, "utf8"), before.replace("FEISHU_NOTIFY_CHAT_ID=", "FEISHU_NOTIFY_CHAT_ID=oc_first_dm"));
  const captured = logs.find((entry) => entry.event === "bridge.notify_chat_captured");
  assert.equal(captured.chatId, "oc_first_dm");
  assert.equal(captured.chatType, "p2p");
  assert.equal(captured.persisted, true);
});

test("captureNotifyChatId reports when there is no .env file to write", async () => {
  const { captureNotifyChatId } = await import("../src/notify-chat.ts");
  const logs = [];
  const result = captureNotifyChatId({
    envPath: "/nonexistent/bridge/.env",
    chatId: "oc_group",
    chatType: "group",
    log: (event, data) => logs.push({ event, ...data }),
  });

  assert.equal(result.persisted, false);
  assert.match(result.envPath, /nonexistent/);
  assert.ok(logs.some((entry) => entry.event === "bridge.notify_chat_captured" && entry.persisted === false));
});
