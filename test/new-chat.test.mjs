/**
 * /new: the owner asks for a fresh conversation; the automation RUN rotates it.
 *
 * The bridge cannot create an Orca chat itself (LaunchAgent, no Orca caller
 * identity), so /new forwards a synthetic mention with rotate:true through the
 * SAME path as a real @mention. Nothing here touches a real Orca or Feishu:
 * the forwarder is a fake that records payloads, the CLI guard is exercised
 * with a stub runner and a harmless /bin/echo spawn, and the prompt text is
 * asserted against README.md / setup.ts so the live automation's instructions
 * cannot drift from the code.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { createBridgeHandlers } from "../src/handlers.ts";
import { buildRotateText, createNewChatPanel } from "../src/new-chat.ts";
import { callOrca, createSpawnRunner } from "../src/orca-cli.ts";
import { NOT_OWNER_TEXT } from "../src/sched-panel.ts";
import { parseSlashCommand } from "../src/slash-commands.ts";

const OWNER = "ou_owner";
const OTHER = "ou_someone";
const MENTION_ID = "892781ed-1ab0-4212-be9a-77a5306cb984";
const SRC_DIR = fileURLToPath(new URL("../src/", import.meta.url));
const README = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8");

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

/** A panel whose forwarder is a fake recording every payload it is handed. */
function panel(overrides = {}, { forwardImpl } = {}) {
  const replies = [];
  const logs = [];
  const forwarded = [];
  const instance = createNewChatPanel({
    ownerOpenId: OWNER,
    mentionAutomationId: MENTION_ID,
    botName: "gh",
    log: (event, data) => logs.push({ event, ...data }),
    ...overrides,
  });
  const actions = {
    replyText: async (messageId, text) => {
      replies.push({ messageId, text });
      return "om_reply";
    },
    forwardMention: forwardImpl ?? (async (payload) => {
      forwarded.push(payload);
    }),
  };
  return { panel: instance, actions, replies, logs, forwarded };
}

// ---------------------------------------------------------------------------
// The synthetic rotate payload: same path as a mention, original ids kept
// ---------------------------------------------------------------------------

test("/new forwards a synthetic rotate mention and answers nothing itself (the run does)", async () => {
  const { panel: instance, actions, replies, logs, forwarded } = panel();

  assert.equal(await instance.handleCommand(slashEvent(), actions), true);

  assert.equal(forwarded.length, 1, "exactly one synthetic mention is forwarded");
  const payload = forwarded[0];
  assert.equal(payload.rotate, true, "the run sees rotate=true and takes the rotate branch");
  assert.equal(payload.chat_id, "oc_group");
  assert.equal(payload.sender_open_id, OWNER);
  assert.match(payload.text, /\/new/, "the text says the owner asked for a new conversation");
  assert.match(payload.text, /新会话/);
  assert.match(payload.text, /ORCA_BOT_NAME=gh/, "the configured bot rides in the text");
  assert.match(payload.text, new RegExp(`ORCA_MENTION_AUTOMATION_ID=${MENTION_ID}`), "the automation to repoint rides in the text");

  // No bridge success reply: the run reports the new chat id in the card.
  assert.deepEqual(replies, []);
  const success = logs.find((entry) => entry.event === "bridge.new_chat_forwarded");
  assert.ok(success, "bridge.new_chat_forwarded is logged");
  assert.equal(success.automationId, MENTION_ID);
  assert.equal(success.messageId, "om_in");
  assert.ok(!logs.some((entry) => entry.event === "bridge.new_chat_failed"));
});

test("the rotate payload threads under the original message: message_id and root_id ride along", async () => {
  // In a thread: the card must hang under the /new message, root preserved.
  const threaded = panel();
  assert.equal(await threaded.panel.handleCommand(slashEvent({ messageId: "om_new", rootId: "om_root" }), threaded.actions), true);
  assert.equal(threaded.forwarded[0].message_id, "om_new", "the original message id is kept so the card threads correctly");
  assert.equal(threaded.forwarded[0].root_id, "om_root");

  // Top-level message: it is its own thread root.
  const topLevel = panel();
  assert.equal(await topLevel.panel.handleCommand(slashEvent({ messageId: "om_top" }), topLevel.actions), true);
  assert.equal(topLevel.forwarded[0].message_id, "om_top");
  assert.equal(topLevel.forwarded[0].root_id, "om_top", "a top-level /new is its own root");
});

test("buildRotateText names the configured bot and automation and the rotate branch", () => {
  const text = buildRotateText({ botName: "medusa", automationId: MENTION_ID });
  assert.match(text, /ORCA_BOT_NAME=medusa/);
  assert.match(text, new RegExp(`ORCA_MENTION_AUTOMATION_ID=${MENTION_ID}`));
  assert.match(text, /rotate/, "the text points the run at the prompt's rotate branch");
  assert.match(text, /\/new/);
  assert.match(text, /仍走原会话/, "failure reporting keeps mentions routed");
});

// ---------------------------------------------------------------------------
// Owner gate: same rule as the mutating /sched and /model buttons
// ---------------------------------------------------------------------------

test("a non-owner is refused and nothing is forwarded", async () => {
  const { panel: instance, actions, replies, logs, forwarded } = panel();
  assert.equal(await instance.handleCommand(slashEvent({ senderOpenId: OTHER }), actions), true);
  assert.deepEqual(replies, [{ messageId: "om_in", text: NOT_OWNER_TEXT }]);
  assert.equal(forwarded.length, 0, "the rotation never starts for a non-owner");
  assert.ok(logs.some((entry) => entry.event === "bridge.new_chat_denied" && entry.operator === OTHER));
});

test("an unset OWNER_OPEN_ID locks /new instead of opening it", async () => {
  const { panel: instance, actions, replies, forwarded } = panel({ ownerOpenId: undefined });
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.deepEqual(replies, [{ messageId: "om_in", text: NOT_OWNER_TEXT }]);
  assert.equal(forwarded.length, 0);
});

// ---------------------------------------------------------------------------
// Fail-closed config and forward errors: mentions stay on the old chat
// ---------------------------------------------------------------------------

test("without ORCA_MENTION_AUTOMATION_ID /new refuses before forwarding", async () => {
  const { panel: instance, actions, replies, logs, forwarded } = panel({ mentionAutomationId: undefined });
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(forwarded.length, 0);
  assert.match(replies[0].text, /ORCA_MENTION_AUTOMATION_ID/);
  assert.equal(logs.find((entry) => entry.event === "bridge.new_chat_failed").step, "config");
});

test("a missing forwardMention action is a config refusal, not a crash", async () => {
  const { panel: instance, replies, logs } = panel();
  // No forwardMention on the actions: a caller that never wired /new.
  const actions = {
    replyText: async (messageId, text) => {
      replies.push({ messageId, text });
      return "om_reply";
    },
  };
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.match(replies[0].text, /转发/);
  assert.match(replies[0].text, /仍走原会话/);
  assert.equal(logs.find((entry) => entry.event === "bridge.new_chat_failed").step, "config");
});

test("a failing forward reports itself and says mentions stay on the old chat", async () => {
  const { panel: instance, actions, replies, logs } = panel({}, {
    forwardImpl: async () => {
      throw new Error("webhook 502");
    },
  });
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.match(replies[0].text, /\/new 转发失败/);
  assert.match(replies[0].text, /webhook 502/);
  assert.match(replies[0].text, /仍走原会话/);
  const failure = logs.find((entry) => entry.event === "bridge.new_chat_failed");
  assert.equal(failure.step, "forward");
  assert.equal(failure.automationId, MENTION_ID);
  assert.ok(!logs.some((entry) => entry.event === "bridge.new_chat_forwarded"));
});

test("anything but /new falls through untouched", async () => {
  const { panel: instance, actions, replies, forwarded } = panel();
  assert.equal(await instance.handleCommand(slashEvent({ name: "help" }), actions), false);
  assert.equal(await instance.handleCommand(slashEvent({ name: "deploy" }), actions), false);
  assert.equal(forwarded.length, 0);
  assert.equal(replies.length, 0);
});

// ---------------------------------------------------------------------------
// Interception: /new is answered by the bridge, never forwarded as ordinary text
// ---------------------------------------------------------------------------

test("the dispatch chain answers /new before the help/status handler sees it", async () => {
  const { panel: newChatPanel, actions, forwarded } = panel();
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
  assert.equal(forwarded.length, 1, "the rotate payload went out");
  assert.equal(forwarded[0].rotate, true);

  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "help" }), actions), true);
  assert.deepEqual(slashCalls, ["help"]);
  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "deploy" }), actions), false, "unknown commands go to Orca");
});

test("the WS handler intercepts /new: only the rotate payload goes out, ordinary text still forwards", async () => {
  assert.deepEqual(parseSlashCommand("/new"), { name: "new", args: "" });

  // Same shape as slash.test.mjs's makeBridge: a FeishuBridge instance with
  // fakes, driven through handleEvent so the real dispatch path is exercised.
  const { FeishuBridge } = await import("../src/feishu.ts");
  const { panel: newChatPanel } = panel();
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

  const messageEvent = (messageId, text) => ({
    event: {
      message: {
        message_id: messageId,
        chat_id: "oc_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text }),
        mentions: [],
      },
      sender: { sender_type: "user", sender_id: { open_id: OWNER } },
    },
  });

  await instance.handleEvent(messageEvent("om_new", "/new"));
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(forwards.length, 1, "/new produced exactly one forward: the synthetic rotate mention");
  assert.equal(forwards[0].rotate, true);
  assert.equal(forwards[0].message_id, "om_new", "the card threads under the /new message");
  assert.equal(forwards[0].sender_name, "Tester", "the sender name is resolved like a normal mention");
  assert.equal(replies.length, 0, "no ordinary bridge reply: the run answers in the streaming card");

  // An ordinary message in the same chat still forwards as ordinary text —
  // /new is intercepted specifically, not everything.
  await instance.handleEvent(messageEvent("om_hello", "hello there"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(forwards.length, 2);
  assert.equal(forwards[1].text, "hello there");
  assert.ok(!forwards[1].rotate, "ordinary text carries no rotate flag");
});

// ---------------------------------------------------------------------------
// The bridge can never spawn `orchestration send`: guard at both seams
// ---------------------------------------------------------------------------

test("callOrca refuses orchestration send before the runner is touched", async () => {
  const run = async () => {
    throw new Error("the runner must never be reached for orchestration send");
  };
  await assert.rejects(
    () => callOrca(run, ["orchestration", "send", "--to", "bot:gh", "--chat", "new", "--type", "handoff", "--subject", "s", "--body", "b"]),
    /must never run/,
  );
});

test("createSpawnRunner refuses orchestration send at the spawn seam; other commands still spawn", async () => {
  const run = createSpawnRunner("/bin/echo");
  await assert.rejects(() => run(["orchestration", "send", "--chat", "new"]), /must never run/);
  // A harmless allowed command proves the guard is specific, not a blanket ban.
  const ok = await run(["automations", "list"]);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /automations list/);
});

test("no bridge source constructs an orchestration send argv", () => {
  // The only place allowed to even name the command as a string literal is the
  // guard in orca-cli.ts; every other module would be a new spawn path.
  const offenders = readdirSync(SRC_DIR)
    .filter((name) => name.endsWith(".ts"))
    .filter((name) => name !== "orca-cli.ts")
    .filter((name) => readFileSync(join(SRC_DIR, name), "utf8").includes('"orchestration"'));
  assert.deepEqual(offenders, [], "only orca-cli.ts's guard may reference the orchestration argv");

  // /new itself must not import the CLI at all: it only forwards a payload.
  const newChatSource = readFileSync(join(SRC_DIR, "new-chat.ts"), "utf8");
  assert.ok(!/from "\.\/orca-cli/.test(newChatSource), "new-chat.ts never imports the CLI runner");
});

// ---------------------------------------------------------------------------
// The prompt the run follows: README §4 and setup guidance carry the rotate branch
// ---------------------------------------------------------------------------

test("README §4's prompt carries the rotate branch with the exact two commands", () => {
  assert.match(README, /rotate=true/, "the branch triggers on the rotate flag");
  assert.match(README, /--chat new --type handoff/, "step 1 creates the fresh chat");
  assert.match(README, /Feishu: 新会话/, "the subject the run matches on");
  assert.match(README, /从飞书 \/new 轮换出来的新会话。/, "the exact handoff body");
  assert.match(README, /bot chats --bot/, "step 2 reads the id back");
  assert.match(README, /完全相等/, "the id is matched by exact subject, never the newest");
  assert.match(README, /automations edit/, "step 2 repoints the automation");
  assert.match(README, /--runs-in chat:/);
  assert.match(README, /仍走原会话/, "a failure says the old session is still in use");
  assert.match(README, /body\.rotate/, "the --on pick list hands the flag to the run");
});

test("setup's automation guidance prints the rotate branch and body.rotate", async () => {
  const { printAutomationCommand } = await import("../src/setup.ts");
  const lines = [];
  printAutomationCommand((line) => lines.push(line));
  const text = lines.join("\n");
  assert.match(text, /body\.rotate/, "the printed --on pick list includes the rotate flag");
  assert.match(text, /rotate=true/, "the guidance names the rotate trigger");
  assert.match(text, /README §4/, "the guidance points at the prompt template");
  assert.match(text, /never runs `orchestration send`/, "the guidance says the bridge never spawns it");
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