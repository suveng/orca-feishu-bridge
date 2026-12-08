/**
 * Local HTTP endpoint tests: auth and validation of /reply and /notify, plus
 * /health. No Feishu app and no network: the send/reply functions are stubs,
 * so this proves the endpoint contract, not the live API call.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startReplyServer } from "../src/server.ts";

const SECRET = "test-secret-0123456789";
const DEFAULT_CHAT = "oc_default_chat";

let server;
let baseUrl;
let sent = [];
let replied = [];
const logs = [];

before(async () => {
  server = await startReplyServer({
    port: 0,
    secret: SECRET,
    notifyChatId: () => DEFAULT_CHAT,
    reply: async (chatId, replyToMessageId, text) => {
      replied.push({ chatId, replyToMessageId, text });
      return "om_reply";
    },
    notify: async (chatId, text) => {
      sent.push({ chatId, text });
      return ["om_1"];
    },
    health: () => ({
      feishu_connected: false,
      feishu_connection_state: "connecting",
      feishu_reconnect_attempts: 0,
    }),
    log: (event, data) => logs.push({ event, ...data }),
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  await server.close();
});

function post(path, body, headers = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const auth = { authorization: `Bearer ${SECRET}` };

test("GET /health reports connection and notify-chat state", async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.feishu_connected, false);
  assert.equal(body.feishu_connection_state, "connecting");
  assert.equal(body.notify_chat_configured, true);
});

test("POST /notify without a bearer is 401 and never sends", async () => {
  sent = [];
  const res = await post("/notify", { text: "hi" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { ok: false, error: "unauthorized" });
  assert.equal(sent.length, 0);
});

test("POST /notify with a wrong bearer is 401", async () => {
  const res = await post("/notify", { text: "hi" }, { authorization: "Bearer nope" });
  assert.equal(res.status, 401);
});

test("POST /notify falls back to FEISHU_NOTIFY_CHAT_ID", async () => {
  sent = [];
  const res = await post("/notify", { text: "background done" }, auth);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, chat_id: DEFAULT_CHAT, message_ids: ["om_1"] });
  assert.deepEqual(sent, [{ chatId: DEFAULT_CHAT, text: "background done" }]);
});

test("POST /notify honours an explicit chat_id and trims it", async () => {
  sent = [];
  const res = await post("/notify", { chat_id: "  oc_group  ", text: "explicit" }, auth);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).chat_id, "oc_group");
  assert.deepEqual(sent, [{ chatId: "oc_group", text: "explicit" }]);
});

test("POST /notify accepts X-Bridge-Secret like /reply does", async () => {
  sent = [];
  const res = await post("/notify", { text: "via header" }, { "x-bridge-secret": SECRET });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
});

test("POST /notify rejects a missing or empty text", async () => {
  for (const body of [{}, { text: "" }, { text: "   " }, { text: 42 }]) {
    const res = await post("/notify", body, auth);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, /text is required/);
  }
});

test("POST /notify rejects a non-string chat_id", async () => {
  const res = await post("/notify", { chat_id: 123, text: "hi" }, auth);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /chat_id must be a string/);
});

test("POST /notify rejects a non-object body", async () => {
  const res = await post("/notify", "[1,2]", auth);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /JSON object/);
});

test("POST /notify surfaces a Feishu send failure as 502", async () => {
  const failing = await startReplyServer({
    port: 0,
    secret: SECRET,
    notify: async () => {
      throw new Error("feishu said no");
    },
    reply: async () => undefined,
    health: () => ({ feishu_connected: true, feishu_connection_state: "connected", feishu_reconnect_attempts: 0 }),
    log: () => {},
  });
  try {
    const res = await fetch(`http://127.0.0.1:${failing.port}/notify`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ chat_id: "oc_1", text: "boom" }),
    });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, error: "feishu said no" });
  } finally {
    await failing.close();
  }
});

test("without a default chat, /notify without chat_id explains what to set", async () => {
  const bare = await startReplyServer({
    port: 0,
    secret: SECRET,
    notify: async () => [],
    reply: async () => undefined,
    health: () => ({ feishu_connected: false, feishu_connection_state: "idle", feishu_reconnect_attempts: 0 }),
    log: () => {},
  });
  try {
    const base = `http://127.0.0.1:${bare.port}`;
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.notify_chat_configured, false);

    const res = await fetch(`${base}/notify`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ text: "no chat" }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /FEISHU_NOTIFY_CHAT_ID is not set/);
  } finally {
    await bare.close();
  }
});

test("POST /reply still works and keeps its own validation", async () => {
  replied = [];
  const ok = await post("/reply", { chat_id: "oc_1", reply_to_message_id: "om_1", text: "answer" }, auth);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, message_id: "om_reply" });
  assert.deepEqual(replied, [{ chatId: "oc_1", replyToMessageId: "om_1", text: "answer" }]);

  const missing = await post("/reply", { chat_id: "oc_1", text: "answer" }, auth);
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /reply_to_message_id is required/);
});

test("unknown paths are 404 and GET on a POST route is 405", async () => {
  assert.equal((await fetch(`${baseUrl}/nope`)).status, 404);
  const res = await fetch(`${baseUrl}/notify`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
});
