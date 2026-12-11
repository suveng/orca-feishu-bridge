/**
 * A forward that fails after its bounded retries must not leave the Feishu
 * user in silence: the bridge logs feishu.forward_failed (as before) and
 * posts a one-line plain-text notice back into the same thread through the
 * normal reply path. Drives the real handleEvent with a stubbed SDK client;
 * the last test wires the real forwardMention against a local 503 server.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { FeishuBridge } from "../src/feishu.ts";
import { forwardMention } from "../src/forwarder.ts";

function makeEvent({ messageId = "om_in", chatType = "p2p", text = "帮我看看这个报错" } = {}) {
  return {
    event: {
      message: {
        message_id: messageId,
        chat_id: "oc_chat",
        chat_type: chatType,
        message_type: "text",
        content: JSON.stringify({ text }),
        mentions: [],
      },
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
    },
  };
}

function makeBridge({ onMention, replyImpl } = {}) {
  const logs = [];
  const replies = [];
  const instance = Object.create(FeishuBridge.prototype);
  instance.options = {
    log: (event, data) => logs.push({ event, ...data }),
    inboxDir: "/tmp/bridge-forward-failure-test",
    onMention,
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
        reply:
          replyImpl ??
          (async (payload) => {
            replies.push(payload);
            return { data: { message_id: `om_notice_${replies.length}` } };
          }),
        create: async () => ({ data: { message_id: "om_created" } }),
      },
    },
  };
  return { instance, logs, replies };
}

/** handleEvent acks early and finishes in the background; poll for a condition. */
async function waitFor(condition, ms = 1000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition(), "condition not met in time");
}

test("a failed forward posts a one-line notice into the same thread", async () => {
  const { instance, logs, replies } = makeBridge({
    onMention: async () => {
      throw new Error("orca webhook responded 503: busy");
    },
  });
  await instance.handleEvent(makeEvent());
  await waitFor(() => replies.length > 0);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].path.message_id, "om_in", "replies to the mention, same thread");
  assert.equal(replies[0].data.msg_type, "text", "plain text, not a card");
  const { text } = JSON.parse(replies[0].data.content);
  assert.match(text, /转发.*失败/);
  assert.match(text, /重试/);
  assert.equal(text.includes("\n"), false, "one line");
  const failed = logs.find((l) => l.event === "feishu.forward_failed");
  assert.ok(failed, "feishu.forward_failed is still logged");
  assert.equal(failed.messageId, "om_in");
  assert.match(failed.error, /503/);
});

test("a successful forward sends no failure notice", async () => {
  const { instance, logs, replies } = makeBridge({ onMention: async () => {} });
  await instance.handleEvent(makeEvent());
  await waitFor(() => logs.some((l) => l.event === "feishu.mention"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(replies.length, 0);
  assert.equal(logs.some((l) => l.event === "feishu.forward_failed"), false);
});

test("a notice that cannot be delivered is logged, never an unhandled rejection", async () => {
  const { instance, logs } = makeBridge({
    onMention: async () => {
      throw new Error("fetch failed");
    },
    replyImpl: async () => {
      throw new Error("feishu api down");
    },
  });
  await instance.handleEvent(makeEvent());
  await waitFor(() => logs.some((l) => l.event === "feishu.forward_failed_notice_failed"));
  const failed = logs.find((l) => l.event === "feishu.forward_failed");
  assert.ok(failed);
  const noticeFailed = logs.find((l) => l.event === "feishu.forward_failed_notice_failed");
  assert.equal(noticeFailed.messageId, "om_in");
  assert.match(noticeFailed.error, /feishu api down/);
});

// ---------------------------------------------------------------------------
// End to end: real forwardMention (bounded retry) wired as onMention against
// a local webhook that always answers 503. Exhaustion must reach the user.
// ---------------------------------------------------------------------------

let server;
let baseUrl;
let webhookHits = 0;

before(async () => {
  server = createServer((req, res) => {
    webhookHits++;
    req.resume();
    req.on("end", () => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("automation unavailable");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/webhook`;
});

after(() => new Promise((resolve) => server.close(resolve)));

test("retry exhaustion through the real forwarder notifies the user", async () => {
  webhookHits = 0;
  const { instance, logs, replies } = makeBridge({
    onMention: (payload) =>
      forwardMention({
        webhookUrl: baseUrl,
        secret: "test-secret-0123456789",
        payload,
        log: (event, data) => logs.push({ event, ...data }),
        retryDelaysMs: [0, 0],
      }),
  });
  await instance.handleEvent(makeEvent({ messageId: "om_e2e" }));
  await waitFor(() => replies.length > 0);
  assert.equal(webhookHits, 3, "3 attempts total, then give up");
  assert.equal(logs.filter((l) => l.event === "orca.forward_retry").length, 2);
  const failed = logs.find((l) => l.event === "feishu.forward_failed");
  assert.ok(failed);
  assert.match(failed.error, /orca webhook responded 503/);
  assert.equal(replies[0].path.message_id, "om_e2e");
  const { text } = JSON.parse(replies[0].data.content);
  assert.match(text, /转发.*失败/);
  assert.match(text, /重试/);
});