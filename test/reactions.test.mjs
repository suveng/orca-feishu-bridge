/**
 * Emoji reactions (表情回复), the pi-feishu-bridge parity ack:
 *  - ReactionService: instant Get on the mention, settled to DONE/CRY when the
 *    run ends; only reactions the bot itself added are deleted; every failure
 *    is best effort (feishu.reaction_failed), never a throw.
 *  - The wiring: ack fires on the mention, /reply and /card/final settle it.
 *  - REACT_EMOJI: default Get, empty disables, setup flag writes it.
 * No Feishu app: the reaction API is injected.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { FeishuBridge } from "../src/feishu.ts";
import { createSdkReactionApi, ReactionService } from "../src/reactions.ts";
import { startReplyServer } from "../src/server.ts";

function fakeApi() {
  const calls = [];
  let seq = 0;
  return {
    calls,
    api: {
      create: async (messageId, emojiType) => {
        calls.push({ op: "create", messageId, emojiType });
        return { reaction_id: `reaction-${++seq}`, code: 0 };
      },
      delete: async (messageId, reactionId) => {
        calls.push({ op: "delete", messageId, reactionId });
        return { code: 0 };
      },
    },
  };
}

function service(overrides = {}) {
  const { calls, api } = fakeApi();
  const logs = [];
  const reactions = new ReactionService({
    api,
    emoji: "Get",
    log: (event, data) => logs.push({ event, ...data }),
    ...overrides,
  });
  return { reactions, calls, logs, api };
}

test("ack reacts to the mention with the configured emoji and remembers the reaction_id", async () => {
  const { reactions, calls, logs } = service();
  await reactions.ack("om_in");
  assert.deepEqual(calls, [{ op: "create", messageId: "om_in", emojiType: "Get" }]);
  const added = logs.find((l) => l.event === "feishu.reaction_added");
  assert.equal(added.messageId, "om_in");
  assert.equal(added.emoji, "Get");
  assert.equal(added.reactionId, "reaction-1");
});

test("a failed ack is logged and never throws", async () => {
  const { reactions, logs } = service({
    api: {
      create: async () => {
        throw new Error("231001 invalid emoji_type");
      },
      delete: async () => ({ code: 0 }),
    },
  });
  await reactions.ack("om_in"); // must not reject
  const failed = logs.find((l) => l.event === "feishu.reaction_failed");
  assert.equal(failed.messageId, "om_in");
  assert.equal(failed.phase, "ack");
  assert.match(failed.error, /231001/);
});

test("a non-zero code or a missing reaction_id counts as a failure, not a silent success", async () => {
  const { reactions, logs } = service({
    api: {
      create: async () => ({ code: 231001, msg: "invalid emoji_type" }),
      delete: async () => ({ code: 0 }),
    },
  });
  await reactions.ack("om_in");
  assert.match(logs.find((l) => l.event === "feishu.reaction_failed").error, /invalid emoji_type/);

  const second = service({
    api: { create: async () => ({ code: 0 }), delete: async () => ({ code: 0 }) },
  });
  await second.reactions.ack("om_in");
  assert.match(second.logs.find((l) => l.event === "feishu.reaction_failed").error, /no reaction_id/);
});

test("settle(done) removes only our own reaction, then adds DONE", async () => {
  const { reactions, calls } = service();
  await reactions.ack("om_in");
  await reactions.settle("om_in", "done");
  assert.deepEqual(calls, [
    { op: "create", messageId: "om_in", emojiType: "Get" },
    { op: "delete", messageId: "om_in", reactionId: "reaction-1" },
    { op: "create", messageId: "om_in", emojiType: "DONE" },
  ]);
});

test("settle(failed) marks CRY instead", async () => {
  const { reactions, calls } = service();
  await reactions.ack("om_in");
  await reactions.settle("om_in", "failed");
  assert.equal(calls.at(-1).emojiType, "CRY");
});

test("settle without a remembered ack deletes nothing (never somebody else's reaction)", async () => {
  const { reactions, calls } = service();
  await reactions.settle("om_unknown", "done");
  assert.deepEqual(calls, [{ op: "create", messageId: "om_unknown", emojiType: "DONE" }]);
});

test("a failed delete still adds the outcome mark; both failures stay best effort", async () => {
  const { calls } = fakeApi();
  const logs = [];
  const reactions = new ReactionService({
    api: {
      create: async (messageId, emojiType) => {
        calls.push({ op: "create", messageId, emojiType });
        return { reaction_id: `r-${emojiType}`, code: 0 };
      },
      delete: async (messageId, reactionId) => {
        calls.push({ op: "delete", messageId, reactionId });
        throw new Error("reaction already gone");
      },
    },
    emoji: "Get",
    log: (event, data) => logs.push({ event, ...data }),
  });
  await reactions.ack("om_in");
  await reactions.settle("om_in", "done");
  assert.equal(calls.at(-1).emojiType, "DONE");
  const failed = logs.find((l) => l.event === "feishu.reaction_failed");
  assert.equal(failed.phase, "settle_delete");
});

test("REACT_EMOJI empty disables ack and settle entirely", async () => {
  const { reactions, calls } = service({ emoji: "" });
  await reactions.ack("om_in");
  await reactions.settle("om_in", "done");
  assert.deepEqual(calls, []);
});

test("the pending map is bounded: an evicted ack is not deleted on settle", async () => {
  const { reactions, calls } = service({ maxPending: 2 });
  await reactions.ack("om_1");
  await reactions.ack("om_2");
  await reactions.ack("om_3"); // evicts om_1
  await reactions.settle("om_1", "done");
  assert.equal(calls.some((c) => c.op === "delete"), false, "ownership was forgotten, so nothing is deleted");
  await reactions.settle("om_3", "done");
  assert.deepEqual(
    calls.filter((c) => c.op === "delete"),
    [{ op: "delete", messageId: "om_3", reactionId: "reaction-3" }],
  );
});

test("createSdkReactionApi sends the documented path/data shapes", async () => {
  const seen = [];
  const client = {
    im: {
      messageReaction: {
        create: async (payload) => {
          seen.push({ op: "create", ...payload });
          return { data: { reaction_id: "r-1" }, code: 0 };
        },
        delete: async (payload) => {
          seen.push({ op: "delete", ...payload });
          return { code: 0 };
        },
      },
    },
  };
  const api = createSdkReactionApi(client);
  assert.deepEqual(await api.create("om_in", "Get"), { reaction_id: "r-1", code: 0, msg: undefined });
  await api.delete("om_in", "r-1");
  assert.deepEqual(seen[0], {
    op: "create",
    path: { message_id: "om_in" },
    data: { reaction_type: { emoji_type: "Get" } },
  });
  assert.deepEqual(seen[1], { op: "delete", path: { message_id: "om_in", reaction_id: "r-1" } });
});

// ---------------------------------------------------------------------------
// Wiring: the ack fires on the mention (index.ts onMention), and a failing
// reaction never costs the mention. Same stub-bridge pattern as the
// forward-failure tests.
// ---------------------------------------------------------------------------

function makeEvent(messageId = "om_in") {
  return {
    event: {
      message: {
        message_id: messageId,
        chat_id: "oc_chat",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "帮我看看这个报错" }),
        mentions: [],
      },
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
    },
  };
}

function makeBridge(onMention) {
  const logs = [];
  const instance = Object.create(FeishuBridge.prototype);
  instance.options = {
    log: (event, data) => logs.push({ event, ...data }),
    inboxDir: "/tmp/bridge-reactions-test",
    onMention,
  };
  instance.botOpenId = "ou_bot";
  instance.seenEvents = new Map();
  instance.nameCache = new Map();
  instance.client = {
    request: async () => ({ data: { user: { name: "Tester" } } }),
    im: { message: { get: async () => ({ data: { items: [] } }), reply: async () => ({ data: { message_id: "om_out" } }) } },
  };
  return { instance, logs };
}

async function waitFor(condition, ms = 1000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition(), "condition not met in time");
}

test("the mention gets the instant ack, and the forward still happens", async () => {
  const { reactions, calls } = service();
  const forwarded = [];
  const { instance } = makeBridge(async (payload) => {
    void reactions.ack(payload.message_id);
    forwarded.push(payload.message_id);
  });
  await instance.handleEvent(makeEvent());
  await waitFor(() => calls.length > 0 && forwarded.length > 0);
  assert.deepEqual(calls, [{ op: "create", messageId: "om_in", emojiType: "Get" }]);
  assert.deepEqual(forwarded, ["om_in"]);
});

test("a failing reaction API never blocks or drops the mention", async () => {
  const { reactions, logs } = service({
    api: {
      create: async () => {
        throw new Error("feishu api down");
      },
      delete: async () => ({ code: 0 }),
    },
  });
  const forwarded = [];
  const { instance } = makeBridge(async (payload) => {
    void reactions.ack(payload.message_id);
    forwarded.push(payload.message_id);
  });
  await instance.handleEvent(makeEvent());
  await waitFor(() => forwarded.length > 0 && logs.some((l) => l.event === "feishu.reaction_failed"));
  assert.deepEqual(forwarded, ["om_in"]);
});

// ---------------------------------------------------------------------------
// Endpoints: /reply and /card/final settle the ack (fire-and-forget, so the
// answer is never delayed); stopped keeps it, and a settle failure is invisible
// to the caller.
// ---------------------------------------------------------------------------

const SECRET = "test-secret-0123456789";

async function endpointBridge(settleImpl) {
  const settled = [];
  const server = await startReplyServer({
    port: 0,
    secret: SECRET,
    reply: async () => "om_reply",
    notify: async () => ["om_1"],
    cards: {
      create: async () => ({ cardId: "card-1", messageId: "om_card" }),
      update: async () => ({ chars: 1, pushed: true }),
      final: async (cardId, text, status) => ({ status, replyToMessageId: "om_in" }),
    },
    reactions: {
      settle: async (messageId, outcome) => {
        settled.push({ messageId, outcome });
        if (settleImpl) await settleImpl(messageId, outcome);
      },
    },
    health: () => ({ feishu_connected: true, feishu_connection_state: "connected", feishu_reconnect_attempts: 0 }),
    log: () => {},
  });
  const post = (path, body) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });
  return { server, settled, post };
}

test("/reply settles the mention's ack to DONE", async () => {
  const { server, settled, post } = await endpointBridge();
  try {
    const res = await post("/reply", { chat_id: "oc_chat", reply_to_message_id: "om_in", text: "答案" });
    assert.equal(res.status, 200);
    await waitFor(() => settled.length > 0);
    assert.deepEqual(settled, [{ messageId: "om_in", outcome: "done" }]);
  } finally {
    await server.close();
  }
});

test("/card/final done settles to DONE, failed to CRY, stopped not at all", async () => {
  const { server, settled, post } = await endpointBridge();
  try {
    assert.equal((await post("/card/final", { card_id: "card-1", text: "答案", status: "done" })).status, 200);
    await waitFor(() => settled.length === 1);
    assert.deepEqual(settled[0], { messageId: "om_in", outcome: "done" });

    assert.equal((await post("/card/final", { card_id: "card-1", text: "boom", status: "failed" })).status, 200);
    await waitFor(() => settled.length === 2);
    assert.deepEqual(settled[1], { messageId: "om_in", outcome: "failed" });

    assert.equal((await post("/card/final", { card_id: "card-1", status: "stopped" })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(settled.length, 2, "stopped keeps the ack as it is");
  } finally {
    await server.close();
  }
});

test("a failing settle never changes the endpoint's answer", async () => {
  const { server, post } = await endpointBridge(async () => {
    throw new Error("reaction api down");
  });
  try {
    const reply = await post("/reply", { chat_id: "oc_chat", reply_to_message_id: "om_in", text: "答案" });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { ok: true, message_id: "om_reply" });
    const final = await post("/card/final", { card_id: "card-1", text: "答案", status: "done" });
    assert.equal(final.status, 200);
    assert.deepEqual(await final.json(), { ok: true, card_id: "card-1", status: "done" });
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Config + setup knob.
// ---------------------------------------------------------------------------

const MIN_ENV = {
  FEISHU_APP_ID: "cli_test",
  FEISHU_APP_SECRET: "secret",
  ORCA_WEBHOOK_URL: "https://orca.example/hook",
  BRIDGE_SECRET: "s".repeat(32),
};

test("REACT_EMOJI defaults to Get, an empty value disables, a custom value is kept", () => {
  assert.equal(loadConfig({ ...MIN_ENV }).reactEmoji, "Get");
  assert.equal(loadConfig({ ...MIN_ENV, REACT_EMOJI: "" }).reactEmoji, "");
  assert.equal(loadConfig({ ...MIN_ENV, REACT_EMOJI: "  " }).reactEmoji, "");
  assert.equal(loadConfig({ ...MIN_ENV, REACT_EMOJI: "THUMBSUP" }).reactEmoji, "THUMBSUP");
});

test("setup --react-emoji writes the knob; empty disables; unset keeps the default", async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runSetup, parseArgs } = await import("../src/setup.ts");

  const dir = mkdtempSync(join(tmpdir(), "bridge-react-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  writeFileSync(examplePath, "FEISHU_APP_ID=cli_xxx\nFEISHU_APP_SECRET=xxx\nBRIDGE_SECRET=change-me\nPORT=19800\n");
  const base = {
    interactive: false,
    notify: () => {},
    ask: async () => undefined,
    registerApp: async () => ({ appId: "cli_from_qr", appSecret: "qr-secret", domain: "feishu" }),
    generateSecret: () => "f".repeat(64),
    args: { rescan: false, help: false, orcaWebhook: "https://orca.example/hook" },
  };

  const fresh = await runSetup({ envPath, examplePath, ...base });
  assert.equal(fresh.reactEmoji, "Get", "unset means the default");
  assert.equal(readFileSync(envPath, "utf8").includes("REACT_EMOJI"), false, "not written without the flag");

  const custom = await runSetup({
    envPath,
    examplePath,
    ...base,
    args: { ...base.args, ...parseArgs(["--react-emoji", "THUMBSUP"]) },
  });
  assert.equal(custom.reactEmoji, "THUMBSUP");
  assert.match(readFileSync(envPath, "utf8"), /^REACT_EMOJI=THUMBSUP$/m);

  const disabled = await runSetup({
    envPath,
    examplePath,
    ...base,
    args: { ...base.args, ...parseArgs(["--react-emoji", ""]) },
  });
  assert.equal(disabled.reactEmoji, "");
  // upsertEnv quotes the empty value; node --env-file and readEnvValue both
  // read it back as an empty string (reactions disabled).
  assert.match(readFileSync(envPath, "utf8"), /^REACT_EMOJI=""$/m);
});