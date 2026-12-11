/**
 * Session bindings (src/session-bindings.ts): the conversation key choice,
 * the round-trip through the SHARED .bridge-state.json (one atomic writer,
 * existing keys keep their shape), and POST /session/bind — the endpoint the
 * automation run calls after 新建一条. All on tmp files / an ephemeral port.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SentMessageStore } from "../src/sent-messages.ts";
import {
  BINDINGS_STATE_KEY,
  SessionBindingStore,
  bindingKeyFor,
  parseBindingKey,
} from "../src/session-bindings.ts";
import { startReplyServer } from "../src/server.ts";

const SID = "fbf15bf9-f78c-46d8-9ddf-b3ee6f2e0770";
const SID2 = "6c629ee0-dcfe-42e5-9e30-10dbb44a5ccc";

function tmpState() {
  return join(mkdtempSync(join(tmpdir(), "bridge-bindings-")), ".bridge-state.json");
}

function stores(path) {
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  return { sent, bindings: new SessionBindingStore(sent) };
}

// ---------------------------------------------------------------------------
// The conversation key: topics vs p2p, same folding as the mention payload
// ---------------------------------------------------------------------------

test("binding keys distinguish p2p chats, group topics and top-level messages", () => {
  assert.equal(
    bindingKeyFor({ chatId: "oc_dm", chatType: "p2p", messageId: "om_1" }),
    "p2p:oc_dm",
    "a DM chat is ONE conversation, whatever message arrives",
  );
  assert.equal(
    bindingKeyFor({ chatId: "oc_dm", chatType: "p2p", rootId: "om_root", messageId: "om_2" }),
    "p2p:oc_dm",
    "p2p ignores thread ids",
  );
  assert.equal(
    bindingKeyFor({ chatId: "oc_g", chatType: "group", rootId: "om_root", messageId: "om_2" }),
    "topic:oc_g:om_root",
    "a group topic is keyed by its thread root",
  );
  assert.equal(
    bindingKeyFor({ chatId: "oc_g", chatType: "group", parentId: "om_parent", messageId: "om_2" }),
    "topic:oc_g:om_parent",
    "normal-group replies fold parent_id like the payload does",
  );
  assert.equal(
    bindingKeyFor({ chatId: "oc_g", chatType: "group", messageId: "om_top" }),
    "topic:oc_g:om_top",
    "a top-level group message is its own topic root",
  );
  assert.throws(() => bindingKeyFor({ chatId: "", chatType: "p2p", messageId: "om_1" }), /chat_id/);
});

test("parseBindingKey validates both shapes and rejects junk", () => {
  assert.deepEqual(parseBindingKey("p2p:oc_dm"), { kind: "p2p", chatId: "oc_dm" });
  assert.deepEqual(parseBindingKey("topic:oc_g:om_root"), { kind: "topic", chatId: "oc_g", rootId: "om_root" });
  for (const junk of ["", "oc_g", "topic:oc_g", "topic:a:b:c", "p2p:", null, 42]) {
    assert.equal(parseBindingKey(junk), undefined, `rejected: ${JSON.stringify(junk)}`);
  }
});

// ---------------------------------------------------------------------------
// Round-trip through the shared state file
// ---------------------------------------------------------------------------

test("bind → flush → reload: the binding survives, sent ids are untouched", () => {
  const path = tmpState();
  const a = stores(path);
  a.sent.remember("om_out_1");
  assert.equal(a.bindings.bind("topic:oc_g:om_root", { sessionId: SID, title: "T", boundAt: 123, boundBy: "ou_owner" }), true);
  a.bindings.flush();

  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(onDisk.version, 1, "existing keys keep their shape");
  assert.deepEqual(onDisk.sent_message_ids, ["om_out_1"]);
  assert.equal(onDisk[BINDINGS_STATE_KEY]["topic:oc_g:om_root"].sessionId, SID);

  // A fresh process (restart) sees both features' state.
  const b = stores(path);
  assert.equal(b.sent.has("om_out_1"), true);
  assert.deepEqual(b.bindings.get("topic:oc_g:om_root"), { sessionId: SID, title: "T", boundAt: 123, boundBy: "ou_owner" });
  assert.equal(b.bindings.get("p2p:oc_dm"), undefined);

  // The restarted process writes sent ids WITHOUT clobbering the bindings.
  b.sent.remember("om_out_2");
  b.sent.flush();
  const after = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(after.sent_message_ids, ["om_out_1", "om_out_2"]);
  assert.equal(after[BINDINGS_STATE_KEY]["topic:oc_g:om_root"].sessionId, SID);
});

test("an old state file (no bindings key) loads unchanged and gains bindings", () => {
  const path = tmpState();
  writeFileSync(path, JSON.stringify({ version: 1, sent_message_ids: ["om_old"] }));
  const { sent, bindings } = stores(path);
  assert.equal(sent.has("om_old"), true);
  assert.deepEqual(bindings.list(), {});
  bindings.bind("p2p:oc_dm", { sessionId: SID, boundAt: 1 });
  bindings.flush();
  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(onDisk.sent_message_ids, ["om_old"]);
  assert.equal(onDisk[BINDINGS_STATE_KEY]["p2p:oc_dm"].sessionId, SID);
});

test("bind is idempotent; rebinding another session replaces; unbind removes", () => {
  const path = tmpState();
  const { bindings } = stores(path);
  const key = "topic:oc_g:om_root";
  assert.equal(bindings.bind(key, { sessionId: SID, title: "T", boundAt: 1 }), true);
  assert.equal(bindings.bind(key, { sessionId: SID, title: "T", boundAt: 2 }), false, "same session+title is a no-op");
  assert.equal(bindings.bind(key, { sessionId: SID2, boundAt: 3 }), true, "rebind replaces");
  assert.equal(bindings.get(key).sessionId, SID2);
  assert.deepEqual([...bindings.boundSessionIds()], [SID2]);
  assert.equal(bindings.unbind(key), true);
  assert.equal(bindings.unbind(key), false, "second unbind is a no-op");
  assert.equal(bindings.get(key), undefined);
  bindings.flush();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))[BINDINGS_STATE_KEY], {});
});

test("bind normalizes a prefixed/uppercase session id to the bare lowercase UUID (review nit 5)", () => {
  const path = tmpState();
  const { bindings } = stores(path);
  const key = "topic:oc_g:om_root";
  assert.equal(bindings.bind(key, { sessionId: `orca_session_id:${SID.toUpperCase()}`, title: "T", boundAt: 1 }), true);
  assert.equal(bindings.get(key).sessionId, SID, "stored bare, like bot chats ids");
  assert.equal(bindings.bind(key, { sessionId: SID, title: "T", boundAt: 2 }), false, "prefixed and bare are the SAME session");
  assert.deepEqual([...bindings.boundSessionIds()], [SID], "the /chats 已绑定 mark compares bare ids");
  bindings.flush();
  assert.equal(stores(path).bindings.get(key).sessionId, SID);
});

test("invalid keys, ids and corrupt entries are refused or dropped, never guessed", () => {
  const path = tmpState();
  const { bindings } = stores(path);
  assert.throws(() => bindings.bind("junk", { sessionId: SID, boundAt: 1 }), /conversation key/);
  assert.throws(() => bindings.bind("p2p:oc_dm", { sessionId: "not-a-uuid", boundAt: 1 }), /session id/);

  writeFileSync(path, JSON.stringify({
    version: 1,
    sent_message_ids: [],
    [BINDINGS_STATE_KEY]: {
      "p2p:oc_ok": { sessionId: SID, boundAt: 1 },
      "p2p:oc_bad_id": { sessionId: "junk", boundAt: 1 },
      "bad-key": { sessionId: SID, boundAt: 1 },
      "p2p:oc_no_time": { sessionId: SID },
    },
  }));
  const reloaded = stores(path);
  assert.deepEqual(Object.keys(reloaded.bindings.list()), ["p2p:oc_ok"]);
});

test("a corrupt state file still starts clean (bindings and ids together)", () => {
  const path = tmpState();
  writeFileSync(path, "{corrupt");
  const { sent, bindings } = stores(path);
  assert.equal(sent.size, 0);
  assert.deepEqual(bindings.list(), {});
  bindings.bind("p2p:oc_dm", { sessionId: SID, boundAt: 1 });
  bindings.flush();
  assert.equal(JSON.parse(readFileSync(path, "utf8"))[BINDINGS_STATE_KEY]["p2p:oc_dm"].sessionId, SID);
});

// ---------------------------------------------------------------------------
// POST /session/bind: the run reports the chat it created (bearer-authenticated)
// ---------------------------------------------------------------------------

async function withServer(sessionBind, fn) {
  const server = await startReplyServer({
    port: 0,
    secret: "test-secret",
    reply: async () => undefined,
    notify: async () => [],
    health: () => ({ feishu_connected: true, feishu_connection_state: "connected", feishu_reconnect_attempts: 0 }),
    log: () => {},
    ...(sessionBind ? { sessionBind } : {}),
  });
  try {
    await fn(`http://127.0.0.1:${server.port}`);
  } finally {
    await server.close();
  }
}

const post = (base, path, body, secret = "test-secret") =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });

test("/session/bind stores the binding the run reports", async () => {
  const bound = [];
  await withServer((input) => bound.push(input), async (base) => {
    const res = await post(base, "/session/bind", { key: "topic:oc_g:om_root", session_id: SID, title: "Feishu: 新会话" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, key: "topic:oc_g:om_root", session_id: SID });
    assert.deepEqual(bound, [{ key: "topic:oc_g:om_root", sessionId: SID, title: "Feishu: 新会话" }]);
  });
});

test("/session/bind validates the key and the session id, and requires the secret", async () => {
  await withServer(() => {}, async (base) => {
    assert.equal((await post(base, "/session/bind", { key: "junk", session_id: SID })).status, 400);
    assert.equal((await post(base, "/session/bind", { key: "p2p:oc_dm", session_id: "junk" })).status, 400);
    assert.equal((await post(base, "/session/bind", { key: "p2p:oc_dm", session_id: SID }, "wrong")).status, 401);
    const noAuth = await fetch(`${base}/session/bind`, { method: "POST", body: "{}" });
    assert.equal(noAuth.status, 401);
  });
});

test("/session/bind is 501 when the bridge did not wire it, 404-ish for unknown paths", async () => {
  await withServer(undefined, async (base) => {
    assert.equal((await post(base, "/session/bind", { key: "p2p:oc_dm", session_id: SID })).status, 501);
  });
});

test("/session/bind end-to-end: endpoint → binding store → state file → reload", async () => {
  const path = tmpState();
  const { bindings } = stores(path);
  await withServer(
    ({ key, sessionId, title }) => {
      bindings.bind(key, { sessionId, ...(title ? { title } : {}), boundAt: Date.now(), boundBy: "automation" });
      bindings.flush();
    },
    async (base) => {
      const res = await post(base, "/session/bind", { key: "topic:oc_g:om_root", session_id: SID2, title: "新会话" });
      assert.equal(res.status, 200);
    },
  );
  const reloaded = stores(path);
  assert.equal(reloaded.bindings.get("topic:oc_g:om_root").sessionId, SID2);
  assert.equal(reloaded.bindings.get("topic:oc_g:om_root").boundBy, "automation");
});