/**
 * The instant "正在回复…" card: the bridge creates it the moment a mention
 * arrives (the Orca run's cold start would delay a run-created card by ~25s),
 * and its id rides in the forwarded webhook body as card_id so the run updates
 * that same card. A failed pre-create never blocks or drops the mention, and a
 * bridge-created card is a first-class citizen of /card/update, /card/final and
 * the stop button. The bounded forward retry (04bbe50) stays intact.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { CardService } from "../src/card-kit.ts";
import { STOP_ACTION } from "../src/card.ts";
import { forwardMention, forwardMentionWithCard } from "../src/forwarder.ts";
import { startReplyServer } from "../src/server.ts";

const SECRET = "test-secret-0123456789";

const payload = {
  chat_id: "oc_chat",
  message_id: "om_mention",
  root_id: "om_root",
  sender_name: "Alice",
  sender_open_id: "ou_alice",
  chat_type: "group",
  text: "帮我看看这个报错",
};

let server;
let baseUrl;
let captured;
let respond;
/** Ordered trace shared by the card stub and the webhook server. */
let trace;
const logs = [];

before(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      trace.push("forward");
      const { status, text } = respond();
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/webhook`;
  respond = () => ({ status: 200, text: "ok" });
});

after(() => new Promise((resolve) => server.close(resolve)));

function log(event, data) {
  logs.push({ event, ...data });
}

function withCard(overrides = {}) {
  trace = [];
  logs.length = 0;
  return forwardMentionWithCard({
    webhookUrl: baseUrl,
    secret: SECRET,
    payload,
    log,
    createCard: async (input) => {
      trace.push("createCard");
      assert.deepEqual(input, { chatId: payload.chat_id, replyToMessageId: payload.message_id });
      return { cardId: "card-pre", messageId: "om_card" };
    },
    ...overrides,
  });
}

test("the card is created before the forward and its id rides in the body", async () => {
  await withCard();
  assert.deepEqual(trace, ["createCard", "forward"], "card first, webhook second");
  assert.equal(captured.card_id, "card-pre");
  assert.equal(captured.bridge_secret, SECRET);
  const forwarded = logs.find((l) => l.event === "orca.forwarded");
  assert.ok(forwarded);
  assert.equal(forwarded.cardId, "card-pre");
});

test("every existing payload field survives next to card_id", async () => {
  await withCard();
  assert.deepEqual(captured, { ...payload, bridge_secret: SECRET, card_id: "card-pre" });
  assert.equal("card_id" in payload, false, "the caller's payload is not mutated");
});

test("a failed card pre-create still forwards, without card_id, and is logged", async () => {
  await withCard({
    createCard: async () => {
      trace.push("createCard");
      throw new Error("cardkit create failed: 99991663");
    },
  });
  assert.deepEqual(trace, ["createCard", "forward"], "the mention is never dropped");
  assert.equal("card_id" in captured, false, "the run falls back to /card/create");
  assert.equal(captured.message_id, payload.message_id);
  const failed = logs.find((l) => l.event === "bridge.card_precreate_failed");
  assert.ok(failed);
  assert.equal(failed.messageId, payload.message_id);
  assert.match(failed.error, /99991663/);
  assert.ok(logs.some((l) => l.event === "orca.forwarded"));
});

test("forwardMention without a card sends no card_id key at all", async () => {
  trace = [];
  await forwardMention({ webhookUrl: baseUrl, secret: SECRET, payload, log });
  assert.equal("card_id" in captured, false);
});

test("the bounded retry survives the pre-create path (5xx retried, card_id on every attempt)", async () => {
  let calls = 0;
  const bodies = [];
  respond = () => {
    bodies.push(captured);
    return ++calls < 3 ? { status: 503, text: "busy" } : { status: 200, text: "ok" };
  };
  try {
    await withCard({ retryDelaysMs: [0, 0] });
    assert.equal(calls, 3);
    assert.ok(bodies.every((body) => body.card_id === "card-pre"));
    assert.equal(logs.filter((l) => l.event === "orca.forward_retry").length, 2);
    assert.equal(logs.find((l) => l.event === "orca.forwarded").attempt, 3);
  } finally {
    respond = () => ({ status: 200, text: "ok" });
  }
});

// ---------------------------------------------------------------------------
// A bridge-created card through the real endpoints: same process map, so
// /card/update and /card/final work on it, and the stop button names its thread.
// ---------------------------------------------------------------------------

function fakeApi() {
  const calls = [];
  let seq = 0;
  return {
    calls,
    api: {
      createCard: async () => ({ card_id: `card-${++seq}`, code: 0 }),
      replyCard: async (replyToMessageId, cardId) => ({ message_id: `om_${cardId}`, code: 0 }),
      putContent: async (cardId, elementId, content, sequence, uuid) => {
        calls.push({ op: "putContent", cardId, elementId, content, sequence, uuid });
        return { code: 0 };
      },
      putSettings: async (cardId, settings, sequence, uuid) => {
        calls.push({ op: "putSettings", cardId, settings, sequence, uuid });
        return { code: 0 };
      },
      putCard: async (cardId, card, sequence, uuid) => {
        calls.push({ op: "putCard", cardId, card, sequence, uuid });
        return { code: 0 };
      },
    },
  };
}

test("a pre-created card streams and finalizes through /card/update and /card/final", async () => {
  const { calls, api } = fakeApi();
  const cardLogs = [];
  const mentions = new Map([["om_mention", { rootId: "om_root", chatId: "oc_chat" }]]);
  const cardService = new CardService({
    api,
    log: (event, data) => cardLogs.push({ event, ...data }),
    rootIdFor: (replyToMessageId) => mentions.get(replyToMessageId)?.rootId,
  });

  // What index.ts does on the mention, before forwarding.
  const state = await cardService.create({ chatId: "oc_chat", replyToMessageId: "om_mention" });
  assert.ok(cardLogs.some((l) => l.event === "card.created" && l.rootId === "om_root"));

  const bridge = await startReplyServer({
    port: 0,
    secret: SECRET,
    reply: async () => "om_reply",
    notify: async () => ["om_1"],
    cards: {
      create: async (input) => {
        const created = await cardService.create(input);
        return { cardId: created.cardId, messageId: created.messageId };
      },
      update: async (cardId, text) => {
        const updated = await cardService.update(cardId, text);
        return { chars: updated.card.fullText.length, pushed: updated.pushed };
      },
      final: async (cardId, text, status) => {
        const finalized = await cardService.final(cardId, text, status);
        return { status: finalized.status, replyToMessageId: finalized.replyToMessageId };
      },
    },
    health: () => ({ feishu_connected: true, feishu_connection_state: "connected", feishu_reconnect_attempts: 0 }),
    log: () => {},
  });
  const post = (path, body) =>
    fetch(`http://127.0.0.1:${bridge.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  try {
    const update = await post("/card/update", { card_id: state.cardId, text: "正在检查…" });
    assert.equal(update.status, 200);
    assert.deepEqual(await update.json(), { ok: true, card_id: state.cardId, chars: 5, pushed: true });

    const final = await post("/card/final", { card_id: state.cardId, text: "答案全文", status: "done" });
    assert.equal(final.status, 200);
    assert.deepEqual(await final.json(), { ok: true, card_id: state.cardId, status: "done" });
    assert.equal(calls.find((c) => c.op === "putCard").card.header.title.content, "回复");
  } finally {
    await bridge.close();
  }
});

test("the stop button on a pre-created card resolves its thread via rootIdFor", async () => {
  const { api } = fakeApi();
  const cardLogs = [];
  const cardService = new CardService({
    api,
    log: (event, data) => cardLogs.push({ event, ...data }),
    rootIdFor: (replyToMessageId) => (replyToMessageId === "om_mention" ? "om_root" : undefined),
  });
  const state = await cardService.create({ chatId: "oc_chat", replyToMessageId: "om_mention" });

  // The stop callback value the card carries (card_id added at create time).
  const result = await cardService.handleStop(
    { action: STOP_ACTION, reply_to_message_id: "om_mention", card_id: state.cardId, root_id: "om_root" },
    "ou_operator",
  );
  assert.ok(result);
  assert.equal(result.state.status, "stopped");
  const request = cardLogs.find((l) => l.event === "bridge.stop_requested");
  assert.equal(request.rootId, "om_root", "the thread comes from the remembered mention");
  assert.equal(request.cardId, state.cardId);
});