/**
 * `npm run setup` writes only the app credentials into .env; the chunking it
 * reuses for /notify must stay under Feishu's 6000-character limit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readEnvValue, upsertEnv } from "../src/env-file.ts";
import { splitText } from "../src/feishu.ts";

const TEMPLATE = `# Feishu app
FEISHU_APP_ID=cli_old
FEISHU_APP_SECRET=old-secret
FEISHU_DOMAIN=feishu

# Orca
ORCA_WEBHOOK_URL=https://orca.example/hook
BRIDGE_SECRET=keep-me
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
  assert.match(text, /^BRIDGE_SECRET=keep-me$/m);
  assert.match(text, /^PORT=19800$/m);
  assert.match(text, /^ORCA_WEBHOOK_URL=https:\/\/orca\.example\/hook$/m);
  assert.match(text, /^FEISHU_NOTIFY_CHAT_ID=$/m);
  assert.match(text, /^# Orca$/m);
  assert.ok(text.endsWith("\n"));
  assert.equal(text, TEMPLATE.replace("cli_old", "cli_new").replace("old-secret", "new-secret").replace("FEISHU_DOMAIN=feishu", "FEISHU_DOMAIN=lark"));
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

// Real write path used by `npm run setup`: a temp cwd, an existing .env that
// already carries the owner's other settings.
test("writeEnvCredentials only rewrites the app credentials", async () => {
  const { mkdtempSync, readFileSync, writeFileSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { writeEnvCredentials } = await import("../src/setup.ts");

  const dir = mkdtempSync(join(tmpdir(), "bridge-setup-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  writeFileSync(examplePath, "FEISHU_APP_ID=cli_placeholder\nBRIDGE_SECRET=change-me-to-a-long-random-string\n");
  const before = [
    "# my bridge",
    "FEISHU_APP_ID=cli_old",
    "FEISHU_APP_SECRET=old",
    "FEISHU_DOMAIN=feishu",
    "",
    "ORCA_WEBHOOK_URL=https://orca.example/hook",
    "BRIDGE_SECRET=my-real-secret",
    "PORT=19999",
    "FEISHU_NOTIFY_CHAT_ID=oc_owner_dm",
    "",
  ].join("\n");
  writeFileSync(envPath, before);

  const result = writeEnvCredentials({
    envPath,
    examplePath,
    app: { appId: "cli_abc123", appSecret: "s3cr3t", domain: "lark" },
  });
  const after = readFileSync(envPath, "utf8");

  assert.equal(result.existed, true);
  assert.deepEqual(result.replaced, ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_DOMAIN"]);
  assert.deepEqual(result.added, []);
  assert.match(after, /^FEISHU_APP_ID=cli_abc123$/m);
  assert.match(after, /^FEISHU_APP_SECRET=s3cr3t$/m);
  assert.match(after, /^FEISHU_DOMAIN=lark$/m);
  for (const kept of [
    "# my bridge",
    "ORCA_WEBHOOK_URL=https://orca.example/hook",
    "BRIDGE_SECRET=my-real-secret",
    "PORT=19999",
    "FEISHU_NOTIFY_CHAT_ID=oc_owner_dm",
  ]) {
    assert.ok(after.includes(kept), `kept ${kept}`);
  }
  assert.equal(after, before.replace("cli_old", "cli_abc123").replace("FEISHU_APP_SECRET=old", "FEISHU_APP_SECRET=s3cr3t").replace("FEISHU_DOMAIN=feishu", "FEISHU_DOMAIN=lark"));

  // A fresh `.env` is seeded from .env.example and stays owner-only.
  const freshDir = mkdtempSync(join(tmpdir(), "bridge-setup-new-"));
  const freshPath = join(freshDir, ".env");
  writeFileSync(join(freshDir, ".env.example"), "FEISHU_APP_ID=cli_x\nBRIDGE_SECRET=change-me\n");
  const fresh = writeEnvCredentials({
    envPath: freshPath,
    examplePath: join(freshDir, ".env.example"),
    app: { appId: "cli_new", appSecret: "sec", domain: "feishu" },
  });
  assert.equal(fresh.existed, false);
  assert.equal(fresh.seededFromExample, true);
  assert.equal(statSync(freshPath).mode & 0o777, 0o600);
  assert.match(readFileSync(freshPath, "utf8"), /^BRIDGE_SECRET=change-me$/m);
});
