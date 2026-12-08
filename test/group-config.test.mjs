/**
 * The group-policy / slash surface of the configuration: env parsing (strict
 * on purpose) and the setup flags that write it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseEnvFlag } from "../src/config.ts";
import { parseArgs, runSetup, USAGE } from "../src/setup.ts";

const REQUIRED_ENV = {
  FEISHU_APP_ID: "cli_test",
  FEISHU_APP_SECRET: "secret",
  ORCA_WEBHOOK_URL: "https://orca.example/hook",
  BRIDGE_SECRET: "bridge-secret",
};

/** A minimal .env with usable credentials: setup reuses it and never scans. */
function compactEnv() {
  return Object.entries(REQUIRED_ENV).map(([key, value]) => `${key}=${value}\n`).join("");
}

test("group settings default to the safe side: mention, no keywords, reply trigger off", () => {
  const config = loadConfig({ ...REQUIRED_ENV });
  assert.equal(config.groupPolicy, "mention");
  assert.deepEqual(config.groupKeywords, []);
  assert.equal(config.replyTrigger, false);
  // The state file lives next to .env so it travels with the bridge config.
  assert.equal(config.stateFile, join(process.cwd(), ".bridge-state.json"));
});

test("group settings are read from GROUP_POLICY / GROUP_KEYWORDS / REPLY_TRIGGER", () => {
  const config = loadConfig({
    ...REQUIRED_ENV,
    GROUP_POLICY: "OPEN",
    GROUP_KEYWORDS: "报警, 告警;build broken",
    REPLY_TRIGGER: "on",
    BRIDGE_ENV_FILE: "/srv/bridge/.env",
  });
  assert.equal(config.groupPolicy, "open");
  assert.deepEqual(config.groupKeywords, ["报警", "告警", "build broken"]);
  assert.equal(config.replyTrigger, true);
  assert.equal(config.stateFile, "/srv/bridge/.bridge-state.json");
});

test("BRIDGE_STATE_FILE overrides where outbound ids are remembered", () => {
  const config = loadConfig({ ...REQUIRED_ENV, BRIDGE_STATE_FILE: "/tmp/state.json" });
  assert.equal(config.stateFile, "/tmp/state.json");
});

test("a bad policy or flag is a config error, not a silent fallback", () => {
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, GROUP_POLICY: "everyone" }), /GROUP_POLICY must be mention or open/);
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, REPLY_TRIGGER: "maybe" }), /REPLY_TRIGGER must be on\/off/);
  assert.equal(parseEnvFlag(undefined, "X"), false);
  assert.equal(parseEnvFlag("", "X"), false);
  assert.equal(parseEnvFlag("yes", "X"), true);
  assert.equal(parseEnvFlag("0", "X"), false);
});

test("setup flags write GROUP_POLICY / GROUP_KEYWORDS / REPLY_TRIGGER", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-group-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  const base = compactEnv();
  writeFileSync(envPath, base);
  writeFileSync(examplePath, base);

  const result = await runSetup({
    envPath,
    examplePath,
    interactive: false,
    notify: () => {},
    ask: async () => undefined,
    registerApp: async () => ({ appId: "cli_t", appSecret: "s", domain: "feishu" }),
    generateSecret: () => "f".repeat(64),
    args: { rescan: false, help: false, groupPolicy: "open", groupKeywords: "报警, 告警", replyTrigger: "on" },
  });

  const env = readFileSync(envPath, "utf8");
  assert.match(env, /^GROUP_POLICY=open$/m);
  // Normalised to a plain comma list, so a later run reads the same words back.
  assert.match(env, /^GROUP_KEYWORDS=报警,告警$/m);
  assert.match(env, /^REPLY_TRIGGER=on$/m);
  assert.equal(result.groupPolicy, "open");
  assert.deepEqual(result.groupKeywords, ["报警", "告警"]);
  assert.equal(result.replyTrigger, true);
});

test("setup leaves group keys untouched without flags and rejects bad values", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-group-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  const before = `${compactEnv()}PORT=19800\nGROUP_POLICY=mention\nGROUP_KEYWORDS=报警\nREPLY_TRIGGER=off\n`;
  writeFileSync(envPath, before);
  writeFileSync(examplePath, compactEnv());

  const result = await runSetup({
    envPath,
    examplePath,
    interactive: false,
    notify: () => {},
    ask: async () => undefined,
    registerApp: async () => ({ appId: "cli_t", appSecret: "s", domain: "feishu" }),
    generateSecret: () => "f".repeat(64),
    args: { rescan: false, help: false },
  });
  assert.equal(readFileSync(envPath, "utf8"), before);
  assert.deepEqual(result.updatedKeys, []);
  assert.equal(result.groupPolicy, "mention");
  assert.deepEqual(result.groupKeywords, ["报警"]);
  assert.equal(result.replyTrigger, false);

  for (const args of [
    { rescan: false, help: false, groupPolicy: "everyone" },
    { rescan: false, help: false, replyTrigger: "maybe" },
  ]) {
    await assert.rejects(
      runSetup({
        envPath,
        examplePath,
        interactive: false,
        notify: () => {},
        ask: async () => undefined,
        registerApp: async () => ({ appId: "cli_t", appSecret: "s", domain: "feishu" }),
        generateSecret: () => "f".repeat(64),
        args,
      }),
      /--group-policy must be mention or open|--reply-trigger must be on or off/,
    );
  }
  assert.equal(readFileSync(envPath, "utf8"), before, "a rejected flag writes nothing");
});

test("parseArgs understands the group flags and still rejects unknown ones", () => {
  assert.deepEqual(parseArgs(["--group-policy", "open", "--group-keywords", "a,b", "--reply-trigger", "off"]), {
    rescan: false,
    help: false,
    groupPolicy: "open",
    groupKeywords: "a,b",
    replyTrigger: "off",
  });
  assert.deepEqual(parseArgs([]), { rescan: false, help: false });
  assert.throws(() => parseArgs(["--group-policy"]), /--group-policy needs a value/);
  assert.match(USAGE, /--group-policy/);
  assert.match(USAGE, /--group-keywords/);
  assert.match(USAGE, /--reply-trigger/);
});
