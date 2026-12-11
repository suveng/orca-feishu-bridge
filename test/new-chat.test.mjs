/**
 * /new: rotate the Orca conversation the @mention automation reuses.
 *
 * Nothing here touches a real Orca or Feishu: `stubOrca()` answers
 * `orchestration send`, `bot chats` and `automations edit` in memory and
 * records every argv, so the tests prove the three commands run in order,
 * that each failing step stops the rest, and that the automation is never
 * edited unless the new chat's id was found by its exact subject.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createBridgeHandlers } from "../src/handlers.ts";
import {
  NEW_CHAT_BODY,
  NEW_CHAT_OK_TEXT,
  createNewChatPanel,
} from "../src/new-chat.ts";
import { NOT_OWNER_TEXT } from "../src/sched-panel.ts";
import { parseSlashCommand } from "../src/slash-commands.ts";

const OWNER = "ou_owner";
const OTHER = "ou_someone";
const MENTION_ID = "892781ed-1ab0-4212-be9a-77a5306cb984";
const NEW_CHAT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_CHAT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NOW = new Date("2026-11-24T08:00:00.000Z");
const SUBJECT = `Feishu: 新会话 ${NOW.toISOString()}`;

// ---------------------------------------------------------------------------
// A stub `orca` CLI: same JSON envelope, same argv, no real chats/automations
// ---------------------------------------------------------------------------

function envelopeOk(result) {
  return { code: 0, stdout: JSON.stringify({ id: "stub", ok: true, result }), stderr: "" };
}

function envelopeError(message) {
  return { code: 1, stdout: JSON.stringify({ id: "stub", ok: false, error: { code: "runtime_error", message } }), stderr: "" };
}

/**
 * `send --chat new` really appends the titled chat, `bot chats` lists them,
 * `edit` records the flags. `fail` makes one named step return a CLI error;
 * `dropCreated` simulates the id never showing up in the list.
 */
function stubOrca({ chats = [], fail = {}, dropCreated = false } = {}) {
  const calls = [];
  const list = chats.map((chat) => ({ ...chat }));
  let clock = 1_000;

  const run = async (args) => {
    calls.push(args);
    if (args.at(-1) !== "--json") throw new Error(`stub got a call without --json: ${args.join(" ")}`);
    const [head, sub] = args;
    if (head === "orchestration" && sub === "send") {
      if (fail.create) return envelopeError(fail.create);
      const subject = args[args.indexOf("--subject") + 1];
      if (!dropCreated) {
        list.unshift({ id: NEW_CHAT_ID, title: subject, lastActivityAt: (clock += 10), closed: false });
      }
      return envelopeOk({ delivered: true });
    }
    if (head === "bot" && sub === "chats") {
      if (fail.discover) return envelopeError(fail.discover);
      return envelopeOk({ bot: args[args.indexOf("--bot") + 1], chats: list });
    }
    if (head === "automations" && sub === "edit") {
      if (fail.edit) return envelopeError(fail.edit);
      return envelopeOk({ automation: { id: args[2], name: "Feishu: answer @mention", enabled: true } });
    }
    return envelopeError(`stub does not understand ${args.join(" ")}`);
  };

  return {
    run,
    calls,
    edits: () => calls.filter((args) => args[0] === "automations" && args[1] === "edit"),
  };
}

function slashEvent(overrides = {}) {
  return {
    name: "new",
    args: "",
    messageId: "om_in",
    chatId: "oc_group",
    chatType: "group",
    senderOpenId: OWNER,
    ...overrides,
  };
}

function panel(cli, overrides = {}) {
  const replies = [];
  const logs = [];
  const instance = createNewChatPanel({
    run: cli.run,
    ownerOpenId: OWNER,
    mentionAutomationId: MENTION_ID,
    botName: "gh",
    log: (event, data) => logs.push({ event, ...data }),
    now: () => NOW,
    ...overrides,
  });
  const actions = {
    replyText: async (messageId, text) => {
      replies.push({ messageId, text });
      return "om_reply";
    },
  };
  return { panel: instance, actions, replies, logs };
}

// ---------------------------------------------------------------------------
// Success path: three commands, in order, then one short line
// ---------------------------------------------------------------------------

test("/new creates the chat, finds its id by subject, and repoints the automation", async () => {
  const cli = stubOrca();
  const { panel: instance, actions, replies, logs } = panel(cli);

  assert.equal(await instance.handleCommand(slashEvent(), actions), true);

  assert.deepEqual(cli.calls, [
    [
      "orchestration", "send",
      "--to", "bot:gh",
      "--chat", "new",
      "--type", "handoff",
      "--subject", SUBJECT,
      "--body", NEW_CHAT_BODY,
      "--json",
    ],
    ["bot", "chats", "--bot", "gh", "--json"],
    ["automations", "edit", MENTION_ID, "--runs-in", `chat:${NEW_CHAT_ID}`, "--json"],
  ], "the three commands run in exactly this order");

  assert.deepEqual(replies, [{ messageId: "om_in", text: NEW_CHAT_OK_TEXT }]);
  const success = logs.find((entry) => entry.event === "bridge.new_chat");
  assert.ok(success, "bridge.new_chat is logged");
  assert.equal(success.automationId, MENTION_ID);
  assert.equal(success.chatId, NEW_CHAT_ID);
  assert.equal(success.bot, "gh");
  assert.ok(!logs.some((entry) => entry.event === "bridge.new_chat_failed"));
});

test("a concurrently created newer chat is not mistaken for ours: the subject decides", async () => {
  const cli = stubOrca({
    chats: [
      // Newer than anything /new creates, but a different title.
      { id: OTHER_CHAT_ID, title: "someone else's chat", lastActivityAt: 99_999, closed: false },
      // An older chat with a similar-but-not-equal title must not match either.
      { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", title: `${SUBJECT} (old)`, lastActivityAt: 5, closed: false },
    ],
  });
  const { panel: instance, actions, replies } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.deepEqual(cli.edits()[0].slice(3, 5), ["--runs-in", `chat:${NEW_CHAT_ID}`]);
  assert.equal(replies[0].text, NEW_CHAT_OK_TEXT);
});

test("the bot name is config: /new mails bot:<ORCA_BOT_NAME>, not a hardcoded gh", async () => {
  const cli = stubOrca();
  const { panel: instance, actions } = panel(cli, { botName: "medusa" });
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(cli.calls[0][cli.calls[0].indexOf("--to") + 1], "bot:medusa");
  assert.equal(cli.calls[1][cli.calls[1].indexOf("--bot") + 1], "medusa");
});

// ---------------------------------------------------------------------------
// Owner gate: same rule as the mutating /sched and /model buttons
// ---------------------------------------------------------------------------

test("a non-owner is refused and nothing is sent to orca", async () => {
  const cli = stubOrca();
  const { panel: instance, actions, replies, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent({ senderOpenId: OTHER }), actions), true);
  assert.deepEqual(replies, [{ messageId: "om_in", text: NOT_OWNER_TEXT }]);
  assert.equal(cli.calls.length, 0, "the rotation never starts for a non-owner");
  assert.ok(logs.some((entry) => entry.event === "bridge.new_chat_denied" && entry.operator === OTHER));
});

test("an unset OWNER_OPEN_ID locks /new instead of opening it", async () => {
  const cli = stubOrca();
  const { panel: instance, actions, replies } = panel(cli, { ownerOpenId: undefined });
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.deepEqual(replies, [{ messageId: "om_in", text: NOT_OWNER_TEXT }]);
  assert.equal(cli.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Each failing step reports itself and never runs the later steps
// ---------------------------------------------------------------------------

test("a failing chat creation stops before the list and the edit", async () => {
  const cli = stubOrca({ fail: { create: "bot gh has no Home Chat" } });
  const { panel: instance, actions, replies, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(cli.calls.length, 1, "only the send was attempted");
  assert.equal(cli.edits().length, 0, "the automation is untouched");
  assert.match(replies[0].text, /创建新会话/);
  assert.match(replies[0].text, /bot gh has no Home Chat/);
  assert.match(replies[0].text, /仍走原会话/);
  const failure = logs.find((entry) => entry.event === "bridge.new_chat_failed");
  assert.equal(failure.step, "create");
  assert.equal(failure.automationId, MENTION_ID);
});

test("a failing chat list stops before the edit", async () => {
  const cli = stubOrca({ fail: { discover: "orca is busy" } });
  const { panel: instance, actions, replies, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(cli.calls.length, 2, "send + chats, no edit");
  assert.equal(cli.edits().length, 0);
  assert.match(replies[0].text, /读取新会话 id/);
  assert.match(replies[0].text, /orca is busy/);
  assert.equal(logs.find((entry) => entry.event === "bridge.new_chat_failed").step, "discover");
});

test("a subject that never shows up in the list is a discover failure, not a wrong id", async () => {
  const cli = stubOrca({ dropCreated: true });
  const { panel: instance, actions, replies, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(cli.calls.length, 2);
  assert.equal(cli.edits().length, 0, "no id means no edit — mentions stay routed");
  assert.match(replies[0].text, /读取新会话 id/);
  assert.match(replies[0].text, /找不到新会话 id/);
  assert.equal(logs.find((entry) => entry.event === "bridge.new_chat_failed").step, "discover");
});

test("a closed chat with our subject is not picked even when it is newer", async () => {
  // A closed chat titled exactly like the one /new creates, and newer than it:
  // pointing the automation at a closed chat would fail every run.
  const cli = stubOrca({
    chats: [{ id: OTHER_CHAT_ID, title: SUBJECT, lastActivityAt: 99_999, closed: true }],
  });
  const { panel: instance, actions, replies } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.deepEqual(cli.edits()[0].slice(3, 5), ["--runs-in", `chat:${NEW_CHAT_ID}`]);
  assert.equal(replies[0].text, NEW_CHAT_OK_TEXT);
});

test("a failing automation edit reports the step and the id it tried", async () => {
  const cli = stubOrca({ fail: { edit: "Automation not found." } });
  const { panel: instance, actions, replies, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(cli.calls.length, 3, "all three were attempted, in order");
  assert.match(replies[0].text, /切换自动化到新会话/);
  assert.match(replies[0].text, /Automation not found\./);
  assert.match(replies[0].text, /仍走原会话/);
  const failure = logs.find((entry) => entry.event === "bridge.new_chat_failed");
  assert.equal(failure.step, "edit");
  assert.equal(failure.chatId, NEW_CHAT_ID);
  assert.ok(!logs.some((entry) => entry.event === "bridge.new_chat"));
});

test("without ORCA_MENTION_AUTOMATION_ID /new refuses before touching orca", async () => {
  const cli = stubOrca();
  const { panel: instance, actions, replies, logs } = panel(cli, { mentionAutomationId: undefined });
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(cli.calls.length, 0);
  assert.match(replies[0].text, /ORCA_MENTION_AUTOMATION_ID/);
  assert.equal(logs.find((entry) => entry.event === "bridge.new_chat_failed").step, "config");
});

test("anything but /new falls through untouched", async () => {
  const cli = stubOrca();
  const { panel: instance, actions, replies } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent({ name: "help" }), actions), false);
  assert.equal(await instance.handleCommand(slashEvent({ name: "deploy" }), actions), false);
  assert.equal(cli.calls.length, 0);
  assert.equal(replies.length, 0);
});

// ---------------------------------------------------------------------------
// Interception: /new is answered by the bridge, never forwarded to Orca
// ---------------------------------------------------------------------------

test("the dispatch chain answers /new before the help/status handler sees it", async () => {
  const cli = stubOrca();
  const { panel: newChatPanel, actions } = panel(cli);
  const slashCalls = [];
  const beforeSlash = [];
  const handlers = createBridgeHandlers({
    sched: { handleCommand: async () => false, handleCardAction: async () => undefined },
    newChat: newChatPanel,
    slash: async (event) => {
      slashCalls.push(event.name);
      return event.name === "help" || event.name === "status";
    },
    beforeSlash: (event) => beforeSlash.push(event.name),
    stop: async () => undefined,
    replyText: async () => "om_text",
    log: () => {},
  });

  assert.equal(await handlers.onSlashCommand(slashEvent(), actions), true);
  assert.deepEqual(slashCalls, [], "/new never reaches the help/status handler");
  assert.deepEqual(beforeSlash, ["new"], "the notify-chat capture still runs first");
  assert.equal(cli.calls.length, 3);

  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "help" }), actions), true);
  assert.deepEqual(slashCalls, ["help"]);
  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "deploy" }), actions), false, "unknown commands go to Orca");
});

test("parseSlashCommand recognises /new and the WS handler never forwards it", async () => {
  assert.deepEqual(parseSlashCommand("/new"), { name: "new", args: "" });

  // Same shape as slash.test.mjs's makeBridge: a FeishuBridge instance with
  // fakes, driven through handleEvent so the real dispatch path is exercised.
  const { FeishuBridge } = await import("../src/feishu.ts");
  const cli = stubOrca();
  const { panel: newChatPanel } = panel(cli);
  const forwards = [];
  const replies = [];
  const handlers = createBridgeHandlers({
    sched: { handleCommand: async () => false, handleCardAction: async () => undefined },
    newChat: newChatPanel,
    slash: async () => false,
    stop: async () => undefined,
    replyText: async () => "om_text",
    log: () => {},
  });
  const instance = Object.create(FeishuBridge.prototype);
  instance.options = {
    log: () => {},
    inboxDir: "/tmp/bridge-new-test",
    group: { policy: "open" },
    onMention: async (payload) => forwards.push(payload),
    onSlashCommand: (event, actions) => handlers.onSlashCommand(event, actions),
  };
  instance.botOpenId = "ou_bot";
  instance.seenEvents = new Map();
  instance.nameCache = new Map();
  instance.outboundIds = new Set();
  instance.outboundOrder = [];
  instance.client = {
    request: async () => ({ data: { user: { name: "Tester" } } }),
    im: {
      message: {
        get: async () => ({ data: { items: [] } }),
        reply: async (args) => {
          replies.push(args);
          return { data: { message_id: "om_bot_reply" } };
        },
        create: async () => ({ data: { message_id: "om_bot_created" } }),
      },
    },
  };

  await instance.handleEvent({
    event: {
      message: {
        message_id: "om_new",
        chat_id: "oc_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "/new" }),
        mentions: [],
      },
      sender: { sender_type: "user", sender_id: { open_id: OWNER } },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(forwards.length, 0, "/new is intercepted, never forwarded to Orca");
  assert.equal(cli.calls.length, 3, "the rotation ran");
  assert.equal(replies.length, 1, "the answer went back as a Feishu reply");
  assert.match(JSON.stringify(replies[0]), /已开新会话/);
});

// ---------------------------------------------------------------------------
// Config + setup: the bot name is a setting, default gh
// ---------------------------------------------------------------------------

const BASE_ENV = {
  FEISHU_APP_ID: "cli_x",
  FEISHU_APP_SECRET: "secret",
  ORCA_WEBHOOK_URL: "https://orca.example/hook",
  BRIDGE_SECRET: "s3cret",
};

test("config defaults the bot name to gh and validates an explicit one", () => {
  assert.equal(loadConfig({ ...BASE_ENV }).botName, "gh");
  assert.equal(loadConfig({ ...BASE_ENV, ORCA_BOT_NAME: "medusa" }).botName, "medusa");
  assert.equal(loadConfig({ ...BASE_ENV, ORCA_BOT_NAME: "  " }).botName, "gh");
  assert.throws(() => loadConfig({ ...BASE_ENV, ORCA_BOT_NAME: "bad name" }), /ORCA_BOT_NAME/);
  assert.throws(() => loadConfig({ ...BASE_ENV, ORCA_BOT_NAME: "../escape" }), /ORCA_BOT_NAME/);
});

test("setup learns --bot-name and writes ORCA_BOT_NAME", async () => {
  const { parseArgs, USAGE, runSetup } = await import("../src/setup.ts");
  assert.deepEqual(parseArgs(["--bot-name", "medusa"]), { rescan: false, help: false, botName: "medusa" });
  assert.match(USAGE, /--bot-name/);
  assert.throws(() => parseArgs(["--bot-name"]), /--bot-name needs a value/);

  const dir = mkdtempSync(join(tmpdir(), "orca-new-setup-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  writeFileSync(examplePath, `${Object.entries(BASE_ENV).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, "utf8");
  const result = await runSetup({
    envPath,
    examplePath,
    interactive: false,
    notify: () => {},
    ask: async () => undefined,
    registerApp: async () => ({ appId: "cli_test", appSecret: "test_secret", domain: "feishu" }),
    args: parseArgs(["--orca-webhook", "https://orca.example/hook", "--bot-name", "medusa"]),
  });
  assert.equal(result.botName, "medusa");
  assert.match(readFileSync(envPath, "utf8"), /ORCA_BOT_NAME=medusa/);

  // Without the flag the default stands and nothing is written for it.
  const second = await runSetup({
    envPath,
    examplePath,
    interactive: false,
    notify: () => {},
    ask: async () => undefined,
    registerApp: async () => ({ appId: "cli_test", appSecret: "test_secret", domain: "feishu" }),
    args: parseArgs([]),
  });
  assert.equal(second.botName, "medusa", "the value already in .env is kept");
  assert.ok(!second.updatedKeys.includes("ORCA_BOT_NAME"));

  await assert.rejects(
    () => runSetup({
      envPath,
      examplePath,
      interactive: false,
      notify: () => {},
      ask: async () => undefined,
      registerApp: async () => ({ appId: "cli_test", appSecret: "test_secret", domain: "feishu" }),
      args: parseArgs(["--bot-name", "bad name"]),
    }),
    /--bot-name must be an Orca bot name/,
  );
});