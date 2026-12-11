/**
 * Webhook forwarding: the shared secret must travel in the JSON body as
 * `bridge_secret`, because Orca excludes credential-like headers (such as
 * x-bridge-secret) from webhook filter paths — a `where=headers.x-bridge-secret`
 * rule never matches. The header is still sent for compatibility with older
 * rules. A local HTTP server captures the real request; no network involved.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { forwardMention } from "../src/forwarder.ts";

const SECRET = "test-secret-0123456789";

const payload = {
  chat_id: "oc_chat",
  message_id: "om_mention",
  root_id: "om_root",
  sender_name: "Alice",
  sender_open_id: "ou_alice",
  chat_type: "group",
  text: "帮我看看这个报错",
  quote: "上一条被引用的消息",
  attachments: [{ kind: "image", path: "/tmp/inbox/om_mention/image-1.png", name: "image-1.png", bytes: 42 }],
};

let server;
let baseUrl;
let captured;
let respond;
let requests = 0;
const logs = [];

before(async () => {
  server = createServer((req, res) => {
    requests++;
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured = { headers: req.headers, raw: Buffer.concat(chunks).toString("utf8") };
      const action = respond();
      // Simulate a network-level failure: kill the socket mid-exchange.
      if (action.destroy) {
        req.socket.destroy();
        return;
      }
      const { status, text } = action;
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/webhook`;
  respond = () => ({ status: 200, text: "ok" });
});

after(() => new Promise((resolve) => server.close(resolve)));

function forward(overrides = {}) {
  return forwardMention({
    webhookUrl: baseUrl,
    secret: SECRET,
    payload,
    log: (event, data) => logs.push({ event, ...data }),
    ...overrides,
  });
}

test("the secret travels in the body as bridge_secret (Orca filters cannot see the header)", async () => {
  await forward();
  const body = JSON.parse(captured.raw);
  assert.equal(body.bridge_secret, SECRET);
});

test("the x-bridge-secret header is still sent for compatibility", async () => {
  await forward();
  assert.equal(captured.headers["x-bridge-secret"], SECRET);
  assert.equal(captured.headers["content-type"], "application/json");
});

test("every payload field survives next to bridge_secret", async () => {
  await forward();
  const body = JSON.parse(captured.raw);
  assert.deepEqual(body, { ...payload, bridge_secret: SECRET });
});

test("the caller's payload object is not mutated", async () => {
  await forward();
  assert.equal("bridge_secret" in payload, false);
});

test("a non-OK webhook response throws with status and response excerpt", async () => {
  respond = () => ({ status: 403, text: "secret mismatch" });
  try {
    await assert.rejects(forward(), /orca webhook responded 403: secret mismatch/);
  } finally {
    respond = () => ({ status: 200, text: "ok" });
  }
});

test("a successful forward logs orca.forwarded with the message id", async () => {
  logs.length = 0;
  await forward();
  const entry = logs.find((l) => l.event === "orca.forwarded");
  assert.ok(entry);
  assert.equal(entry.messageId, payload.message_id);
  assert.equal(entry.status, 200);
});

// ---------------------------------------------------------------------------
// Bounded retry: network errors/timeouts and 5xx get up to 3 attempts total;
// 4xx is a bad request and is never retried. Tests shrink the backoff to 0.
// ---------------------------------------------------------------------------

test("a 5xx is retried and a later success wins", async () => {
  requests = 0;
  logs.length = 0;
  let calls = 0;
  respond = () => (++calls < 3 ? { status: 503, text: "busy" } : { status: 200, text: "ok" });
  try {
    await forward({ retryDelaysMs: [0, 0] });
    assert.equal(requests, 3);
    const done = logs.find((l) => l.event === "orca.forwarded");
    assert.ok(done, "the eventual success is logged");
    assert.equal(done.attempt, 3);
    assert.equal(logs.filter((l) => l.event === "orca.forward_retry").length, 2);
  } finally {
    respond = () => ({ status: 200, text: "ok" });
  }
});

test("a network error (socket killed mid-request) is retried", async () => {
  requests = 0;
  let calls = 0;
  respond = () => (++calls === 1 ? { destroy: true } : { status: 200, text: "ok" });
  try {
    await forward({ retryDelaysMs: [0, 0] });
    assert.equal(requests, 2);
  } finally {
    respond = () => ({ status: 200, text: "ok" });
  }
});

test("retries are bounded: 3 attempts, the backoff is honoured, then the error surfaces", async () => {
  requests = 0;
  logs.length = 0;
  respond = () => ({ status: 503, text: "still busy" });
  const started = Date.now();
  try {
    await assert.rejects(forward({ retryDelaysMs: [20, 40] }), /orca webhook responded 503: still busy/);
    assert.equal(requests, 3, "exactly 3 attempts, no more");
    assert.ok(Date.now() - started >= 55, "the 20ms + 40ms backoff actually elapsed");
    const retries = logs.filter((l) => l.event === "orca.forward_retry");
    assert.deepEqual(retries.map((r) => r.delayMs), [20, 40]);
    assert.equal(logs.some((l) => l.event === "orca.forwarded"), false);
  } finally {
    respond = () => ({ status: 200, text: "ok" });
  }
});

test("a 4xx is never retried", async () => {
  requests = 0;
  logs.length = 0;
  respond = () => ({ status: 403, text: "secret mismatch" });
  try {
    await assert.rejects(forward({ retryDelaysMs: [0, 0] }), /orca webhook responded 403/);
    assert.equal(requests, 1, "one attempt only");
    assert.equal(logs.some((l) => l.event === "orca.forward_retry"), false);
  } finally {
    respond = () => ({ status: 200, text: "ok" });
  }
});