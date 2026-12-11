/**
 * Slash commands: the `/` panel registration (idempotent, silent on failure)
 * and the `/help` + `/status` answers.
 *
 * No Feishu app and no network: the SDK client is a fake that records requests,
 * so these cover the registration contract and the panel wiring, not the live
 * API. What still needs the real app is listed in the README.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FeishuBridge } from "../src/feishu.ts";
import {
  SLASH_COMMANDS,
  autoSyncSlashCommands,
  parseSlashCommand,
  resetSlashAutoSyncFlag,
  syncSlashCommands,
} from "../src/slash-commands.ts";
import {
  buildHelpCard,
  buildStatusCard,
  createSlashHandler,
  helpMarkdown,
  statusMarkdown,
  statusText,
} from "../src/slash-panel.ts";

const HEALTH_UP = { feishu_connected: true, feishu_connection_state: "connected", feishu_reconnect_attempts: 0 };
const HEALTH_DOWN = { feishu_connected: false, feishu_connection_state: "reconnecting", feishu_reconnect_attempts: 3 };

const GROUP = { policy: "mention", keywords: ["报警"], replyTrigger: true };

function event(overrides = {}) {
  return { name: "help", args: "", messageId: "om_in", chatId: "oc_1", chatType: "p2p", ...overrides };
}

function harness(overrides = {}) {
  const cards = [];
  const texts = [];
  const logs = [];
  let notifyConfigured = true;
  const handler = createSlashHandler({
    health: () => HEALTH_UP,
    notifyChatConfigured: () => notifyConfigured,
    notifyChatId: () => "oc_notify",
    inboxDir: "/repo/inbox",
    group: GROUP,
    log: (name, data) => logs.push({ event: name, ...data }),
    ...overrides,
  });
  const actions = {
    replyCard: async (messageId, card) => {
      cards.push({ messageId, card });
      return "om_card";
    },
    replyText: async (messageId, text) => {
      texts.push({ messageId, text });
      return "om_text";
    },
  };
  return {
    handler,
    actions,
    cards,
    texts,
    logs,
    setNotifyConfigured(value) {
      notifyConfigured = value;
    },
  };
}

// ---------------------------------------------------------------------------
// Command text
// ---------------------------------------------------------------------------

test("parseSlashCommand accepts the two panel commands and tolerates arguments", () => {
  assert.deepEqual(parseSlashCommand("/help"), { name: "help", args: "" });
  assert.deepEqual(parseSlashCommand("  /status  "), { name: "status", args: "" });
  assert.deepEqual(parseSlashCommand("/status now"), { name: "status", args: "now" });
  // The panel only advertises lower-case names; an unknown one is still parsed
  // so the bridge can let it fall through to Orca.
  assert.deepEqual(parseSlashCommand("/model gpt"), { name: "model", args: "gpt" });
});

test("parseSlashCommand ignores ordinary text and malformed commands", () => {
  for (const text of ["hello", "", "/", "//help", "/Help", "/ help", "/help-me!"]) {
    assert.equal(parseSlashCommand(text), undefined, JSON.stringify(text));
  }
});

// ---------------------------------------------------------------------------
// /help
// ---------------------------------------------------------------------------

test("the help card lists every panel command and no secrets", () => {
  const card = buildHelpCard();
  assert.equal(card.schema, "2.0");
  assert.equal(card.header.template, "turquoise");
  const content = card.body.elements[0].content;
  assert.match(content, /\/help/);
  assert.match(content, /\/status/);
  assert.match(content, /@机器人/);
  assert.match(helpMarkdown(), /图片/);
  // The help card is informational; it must not mention the bridge secret.
  assert.equal(/BRIDGE_SECRET|oc_[A-Za-z0-9]/.test(content), false);
});

test("/help replies a card and never touches Orca state", async () => {
  const { handler, actions, cards, texts, logs } = harness();
  assert.equal(await handler(event({ name: "help" }), actions), true);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].messageId, "om_in");
  assert.equal(cards[0].card.header.template, "turquoise");
  assert.equal(texts.length, 0);
  assert.ok(logs.some((entry) => entry.event === "feishu.slash_command" && entry.command === "help"));
});

test("/help falls back to text when the tenant rejects the card", async () => {
  const { handler, actions, texts } = harness();
  actions.replyCard = async () => {
    throw new Error("card schema not enabled");
  };
  assert.equal(await handler(event({ name: "help" }), actions), true);
  assert.equal(texts.length, 1);
  assert.match(texts[0].text, /\/status/);
});

// ---------------------------------------------------------------------------
// /status
// ---------------------------------------------------------------------------

test("status body reports connection, notify chat, inbox and the group policy", () => {
  const markdown = statusMarkdown({
    health: HEALTH_UP,
    notifyChatConfigured: true,
    notifyChatId: "oc_notify",
    inboxDir: "/repo/inbox",
    group: GROUP,
  });
  assert.match(markdown, /已连接/);
  assert.match(markdown, /connected/);
  assert.match(markdown, /oc_notify/);
  assert.match(markdown, /\/repo\/inbox/);
  assert.match(markdown, /mention/);
  assert.match(markdown, /报警/);
  assert.match(markdown, /回复续聊.*开/);
});

test("status body says what is missing instead of pretending to be healthy", () => {
  const markdown = statusMarkdown({
    health: HEALTH_DOWN,
    notifyChatConfigured: false,
    inboxDir: "/repo/inbox",
    group: { policy: "open", keywords: [], replyTrigger: false },
  });
  assert.match(markdown, /未连接/);
  assert.match(markdown, /reconnecting/);
  assert.match(markdown, /重连 3 次/);
  assert.match(markdown, /未配置/);
  assert.match(markdown, /open/);
  assert.match(markdown, /关键词触发.*（无）/);
  assert.match(markdown, /回复续聊.*关/);
});

test("/status reads /health's data source on every call", async () => {
  let health = HEALTH_DOWN;
  const seen = [];
  const { handler, actions, cards } = harness({
    health: () => {
      seen.push(Date.now());
      return health;
    },
  });
  await handler(event({ name: "status" }), actions);
  assert.equal(seen.length, 1);
  assert.equal(cards[0].card.header.template, "blue");
  assert.match(cards[0].card.body.elements[0].content, /未连接/);

  health = HEALTH_UP;
  await handler(event({ name: "status" }), actions);
  assert.match(cards[1].card.body.elements[0].content, /已连接/);
});

test("/status reflects a notify chat captured after start", async () => {
  const { handler, actions, cards, setNotifyConfigured } = harness();
  setNotifyConfigured(false);
  await handler(event({ name: "status" }), actions);
  assert.match(cards[0].card.body.elements[0].content, /未配置/);
  setNotifyConfigured(true);
  await handler(event({ name: "status" }), actions);
  assert.match(cards[1].card.body.elements[0].content, /oc_notify/);
});

test("/status falls back to plain text when the card reply fails", async () => {
  const { handler, actions, texts } = harness();
  actions.replyCard = async () => {
    throw new Error("boom");
  };
  assert.equal(await handler(event({ name: "status" }), actions), true);
  assert.equal(texts.length, 1);
  assert.match(texts[0].text, /飞书长连接/);
  assert.equal(texts[0].text.includes("`"), false, "plain text has no markdown backticks");
});

test("statusText strips the markdown markers", () => {
  const text = statusText({
    health: HEALTH_UP,
    notifyChatConfigured: true,
    notifyChatId: "oc_notify",
    inboxDir: "/repo/inbox",
    group: GROUP,
  });
  assert.equal(text.includes("**"), false);
  assert.equal(text.includes("`"), false);
  assert.match(text, /已连接/);
});

// ---------------------------------------------------------------------------
// Unknown commands fall through to Orca
// ---------------------------------------------------------------------------

test("an unknown /command is not answered by the panel", async () => {
  const { handler, actions, cards, texts } = harness();
  assert.equal(await handler(event({ name: "model" }), actions), false);
  assert.equal(cards.length, 0);
  assert.equal(texts.length, 0);
});

test("buildStatusCard wraps the same status text as the fallback", () => {
  const snapshot = {
    health: HEALTH_UP,
    notifyChatConfigured: true,
    notifyChatId: "oc_notify",
    inboxDir: "/repo/inbox",
    group: GROUP,
  };
  const card = buildStatusCard(snapshot);
  assert.equal(card.body.elements[0].content, statusMarkdown(snapshot));
});

// ---------------------------------------------------------------------------
// Panel registration
// ---------------------------------------------------------------------------

const API_PATH = "/open-apis/application/v7/app_slash_commands";

function fakeApi(initial = []) {
  const items = new Map(initial.map((item) => [item.command, item]));
  const calls = [];
  return {
    calls,
    items,
    request: async (args) => {
      calls.push(args);
      if (args.method === "GET") {
        assert.equal(args.url, API_PATH);
        return { code: 0, data: { items: [...items.values()], has_more: false } };
      }
      if (args.method === "POST") {
        const item = {
          command_id: `cmd_${args.data.command}`,
          command: args.data.command,
          description: args.data.description,
        };
        items.set(item.command, item);
        return { code: 0 };
      }
      if (args.method === "PATCH") {
        const command = args.url.slice(`${API_PATH}/cmd_`.length);
        const current = items.get(command);
        items.set(command, { ...current, description: args.data.description });
        return { code: 0 };
      }
      throw new Error(`unexpected ${args.method} ${args.url}`);
    },
  };
}

test("the panel registers every advertised command, then skips them on a second run", async () => {
  const names = SLASH_COMMANDS.map((spec) => spec.command);
  const api = fakeApi();
  const first = await syncSlashCommands(api);
  assert.equal(first.ok, true);
  assert.deepEqual(first.created, names);
  assert.deepEqual(first.updated, []);
  const posts = api.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, names.length);
  assert.deepEqual(posts.map((call) => call.data.command), names);
  // Description carries both locales; the panel is what the user reads.
  assert.ok(posts[0].data.description.i18n.zh_cn);
  assert.ok(posts[0].data.description.i18n.en_us);

  api.calls.length = 0;
  const second = await syncSlashCommands(api);
  assert.equal(second.ok, true);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.skipped, names);
  assert.equal(api.calls.filter((call) => call.method !== "GET").length, 0, "nothing to rewrite");
});

test("a changed description is PATCHed in place", async () => {
  const api = fakeApi([
    { command_id: "cmd_help", command: "help", description: { default_value: "old", i18n: {} } },
  ]);
  const result = await syncSlashCommands(api);
  assert.deepEqual(result.updated, ["help"]);
  assert.deepEqual(result.created, SLASH_COMMANDS.map((spec) => spec.command).filter((name) => name !== "help"));
  const patch = api.calls.find((call) => call.method === "PATCH");
  assert.equal(patch.url, `${API_PATH}/cmd_help`);
  assert.ok(patch.data.description.default_value);
});

test("a platform error is reported, not thrown (app not published / scope missing)", async () => {
  const logs = [];
  const api = {
    request: async () => ({ code: 40000000, msg: "no permission" }),
  };
  const result = await syncSlashCommands(api, { log: (event, data) => logs.push({ event, ...data }) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /code=40000000/);
  const failure = logs.find((entry) => entry.event === "feishu.slash_register_failed");
  assert.match(failure.hint, /app_slash_command:write/);

  const throwing = {
    request: async () => {
      throw new Error("network down");
    },
  };
  const second = await syncSlashCommands(throwing);
  assert.equal(second.ok, false);
  assert.match(second.reason, /network down/);
});

test("no client means the panel is skipped without failing the bridge start", async () => {
  const result = await syncSlashCommands(undefined);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "lark client unavailable");
});

test("the panel syncs once per process, so a reconnect does not hammer the API", async () => {
  resetSlashAutoSyncFlag();
  let gets = 0;
  const api = {
    request: async (args) => {
      if (args.method === "GET") gets += 1;
      return { code: 0, data: { items: [], has_more: false } };
    },
  };
  autoSyncSlashCommands(api);
  autoSyncSlashCommands(api);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gets, 1);

  resetSlashAutoSyncFlag();
  autoSyncSlashCommands(api);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gets, 2);
});

test("the registered command names match the specs the handler answers", () => {
  // /sched and /model are answered by sched-panel.ts, /new by new-chat.ts,
  // /chats and /where by chats-panel.ts, the other two here; the panel
  // advertises exactly the set the bridge recognises.
  assert.deepEqual(SLASH_COMMANDS.map((spec) => spec.command).sort(), ["chats", "help", "model", "new", "sched", "status", "where"]);
  for (const spec of SLASH_COMMANDS) {
    assert.match(spec.command, /^[a-z][a-z0-9_-]{0,31}$/);
    assert.ok(spec.zh && spec.en);
  }
});

// ---------------------------------------------------------------------------
// Slash commands through the WS handler (group policy applies first)
// ---------------------------------------------------------------------------

function makeBridge({ group = { policy: "mention" }, onSlashCommand } = {}) {
  const forwards = [];
  const handled = [];
  const logs = [];
  const instance = Object.create(FeishuBridge.prototype);
  instance.options = {
    log: (name, data) => logs.push({ event: name, ...data }),
    inboxDir: "/tmp/bridge-slash-test",
    group,
    onMention: async (payload) => forwards.push(payload),
    onSlashCommand:
      onSlashCommand ??
      (async (slashEvent) => {
        handled.push(slashEvent);
        return true;
      }),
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
        reply: async () => ({ data: { message_id: "om_bot_reply" } }),
        create: async () => ({ data: { message_id: "om_bot_created" } }),
      },
    },
  };
  return { instance, forwards, handled, logs };
}

function messageEvent(text, overrides = {}) {
  return {
    event: {
      message: {
        message_id: "om_in",
        chat_id: "oc_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text }),
        mentions: [],
        ...overrides,
      },
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test("a group /help without @ is dropped by the mention policy before the panel sees it", async () => {
  const { instance, handled, forwards, logs } = makeBridge();
  await instance.handleEvent(messageEvent("/help"));
  await settle();
  assert.equal(handled.length, 0);
  assert.equal(forwards.length, 0);
  assert.ok(logs.some((entry) => entry.reason === "not_mentioned"));
});

test("the same /help is answered when the policy lets the message through", async () => {
  const open = makeBridge({ group: { policy: "open" } });
  await open.instance.handleEvent(messageEvent("/help"));
  assert.equal(open.handled.length, 1);
  assert.equal(open.handled[0].name, "help");
  assert.equal(open.handled[0].chatId, "oc_group");
  assert.equal(open.forwards.length, 0, "a slash command is never forwarded to Orca");

  const mentioned = makeBridge();
  await mentioned.instance.handleEvent(messageEvent("/status", { mentions: [{ id: { open_id: "ou_bot" } }] }));
  assert.equal(mentioned.handled.length, 1);
  assert.equal(mentioned.handled[0].name, "status");
});

test("an unknown /command continues to Orca as ordinary text", async () => {
  const { instance, handled, forwards } = makeBridge({
    group: { policy: "open" },
    onSlashCommand: async () => false,
  });
  await instance.handleEvent(messageEvent("/deploy-test quasar"));
  await settle();
  assert.equal(handled.length, 0);
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0].text, "/deploy-test quasar");
});

test("a slash handler that throws does not swallow the message", async () => {
  const { instance, forwards, logs } = makeBridge({
    group: { policy: "open" },
    onSlashCommand: async () => {
      throw new Error("card exploded");
    },
  });
  await instance.handleEvent(messageEvent("/help"));
  assert.ok(logs.some((entry) => entry.event === "feishu.slash_failed"));
  await settle();
  // The handler returned false on error, so the text is still forwarded.
  assert.equal(forwards.length, 1);
});
