/**
 * /chats + /where panel (src/chats-panel.ts): command answers, the owner gate
 * on every mutating click, bind/unbind persistence, and 新建一条 reusing the
 * /new webhook machinery (synthetic new_session payload, never a CLI spawn).
 * All fakes: stub CLI runner, tmp state file, recording forwarder.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHATS_ACTION_PREFIX } from "../src/chats-card.ts";
import { createChatsPanel, buildNewSessionText, keyForSlashEvent } from "../src/chats-panel.ts";
import { createBridgeHandlers } from "../src/handlers.ts";
import { SentMessageStore } from "../src/sent-messages.ts";
import { NOT_OWNER_TEXT } from "../src/sched-panel.ts";
import { SessionBindingStore } from "../src/session-bindings.ts";

const OWNER = "ou_owner";
const OTHER = "ou_someone";
const SID = "fbf15bf9-f78c-46d8-9ddf-b3ee6f2e0770";
const SID2 = "6c629ee0-dcfe-42e5-9e30-10dbb44a5ccc";
const KEY = "topic:oc_group:om_root";

const CHATS_RESULT = {
  bot: "gh",
  chats: [
    { id: SID, title: "旧会话", lastActivityAt: 1000, lastSaid: "old" },
    { id: SID2, title: "新会话", lastActivityAt: 2000, lastSaid: "new" },
  ],
};

function stubRunner(result = CHATS_RESULT) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify({ id: "cli", ok: true, result }), stderr: "" };
  };
  return { run, calls };
}

function setup(overrides = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-chats-panel-")), ".bridge-state.json");
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  const bindings = new SessionBindingStore(sent);
  const { run, calls } = stubRunner(overrides.chatsResult ?? CHATS_RESULT);
  const replies = [];
  const cards = [];
  const forwarded = [];
  const logs = [];
  const panel = createChatsPanel({
    run,
    botName: "gh",
    bindings,
    ownerOpenId: OWNER,
    port: 19800,
    forwardMention: async (payload) => forwarded.push(payload),
    log: (event, data) => logs.push({ event, ...data }),
    ...overrides.panel,
  });
  const actions = {
    replyText: async (messageId, text) => { replies.push({ messageId, text }); return "om_reply"; },
    replyCard: async (messageId, card) => { cards.push({ messageId, card }); return "om_card"; },
  };
  return { panel, actions, replies, cards, forwarded, logs, bindings, calls };
}

const slashEvent = (overrides = {}) => ({
  name: "chats",
  args: "",
  messageId: "om_in",
  chatId: "oc_group",
  chatType: "group",
  rootId: "om_root",
  senderOpenId: OWNER,
  ...overrides,
});

const cardEvent = (value, overrides = {}) => ({
  messageId: "om_card",
  chatId: "oc_group",
  operatorOpenId: OWNER,
  value,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

test("/chats answers with the paged session list card, newest first", async () => {
  const { panel, actions, cards, calls } = setup();
  assert.equal(await panel.handleCommand(slashEvent(), actions), true);
  assert.deepEqual(calls[0], ["bot", "chats", "--bot", "gh", "--json"]);
  assert.equal(cards.length, 1);
  const text = cards[0].card.elements.filter((e) => e.tag === "markdown").map((e) => e.content).join("\n");
  assert.match(text, /新会话/);
  assert.ok(text.indexOf("新会话") < text.indexOf("旧会话"), "newest activity first");
  const bind = cards[0].card.elements.filter((e) => e.tag === "action").flatMap((e) => e.actions)
    .find((b) => b.value.action === `${CHATS_ACTION_PREFIX}bind`);
  assert.equal(bind.value.key, KEY, "the topic key is baked into the buttons");
});

test("/chats falls back to text when the CLI fails", async () => {
  const { panel, actions, replies } = setup({
    panel: { run: async () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: "runtime_error", message: "orca busy" } }), stderr: "" }) },
  });
  assert.equal(await panel.handleCommand(slashEvent(), actions), true);
  assert.match(replies[0].text, /读不到 Orca 的会话列表/);
  assert.match(replies[0].text, /orca busy/);
});

test("/where says which session this topic is bound to (and when it is not)", async () => {
  const { panel, actions, replies, bindings } = setup();
  assert.equal(await panel.handleCommand(slashEvent({ name: "where" }), actions), true);
  assert.match(replies[0].text, /尚未绑定/);

  bindings.bind(KEY, { sessionId: SID, title: "旧会话", boundAt: 1 });
  assert.equal(await panel.handleCommand(slashEvent({ name: "where" }), actions), true);
  assert.match(replies[1].text, /已绑定/);
  assert.match(replies[1].text, /旧会话/);
  assert.match(replies[1].text, new RegExp(SID));
});

test("the slash key folds root/parent/message exactly like the mention payload", () => {
  assert.equal(keyForSlashEvent(slashEvent()), KEY);
  assert.equal(keyForSlashEvent(slashEvent({ rootId: undefined, parentId: "om_parent" })), "topic:oc_group:om_parent");
  assert.equal(keyForSlashEvent(slashEvent({ rootId: undefined, messageId: "om_top" })), "topic:oc_group:om_top");
  assert.equal(keyForSlashEvent(slashEvent({ chatType: "p2p", chatId: "oc_dm" })), "p2p:oc_dm");
});

test("anything but /chats and /where falls through untouched", async () => {
  const { panel, actions, replies, cards } = setup();
  assert.equal(await panel.handleCommand(slashEvent({ name: "help" }), actions), false);
  assert.equal(await panel.handleCommand(slashEvent({ name: "new" }), actions), false);
  assert.equal(replies.length, 0);
  assert.equal(cards.length, 0);
});

// ---------------------------------------------------------------------------
// Binding clicks: owner-gated, persisted, idempotent
// ---------------------------------------------------------------------------

test("bind stores the mapping with the chat title and repaints with a note", async () => {
  const { panel, bindings, cards } = setup();
  const outcome = await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}bind`, session_id: SID2, key: KEY, page: 0 }));
  assert.ok(outcome.card, "the card is repainted in place");
  assert.equal(bindings.get(KEY).sessionId, SID2);
  assert.equal(bindings.get(KEY).title, "新会话");
  assert.equal(bindings.get(KEY).boundBy, OWNER);
  const note = outcome.card.elements.find((e) => e.tag === "markdown").content;
  assert.match(note, /✅ 已接入/);
});

test("a non-owner cannot bind, unbind or create; the refusal is on the card AND in the chat", async () => {
  for (const action of ["bind", "unbind", "new_session"]) {
    const { panel, bindings, forwarded } = setup();
    const outcome = await panel.handleCardAction(cardEvent(
      { action: `${CHATS_ACTION_PREFIX}${action}`, session_id: SID, key: KEY, page: 0 },
      { operatorOpenId: OTHER },
    ));
    assert.equal(outcome.text, NOT_OWNER_TEXT);
    assert.match(outcome.card.elements.find((e) => e.tag === "markdown").content, /❌/);
    assert.equal(bindings.get(KEY), undefined);
    assert.equal(forwarded.length, 0);
  }
});

test("an unset OWNER_OPEN_ID locks binding instead of opening it", async () => {
  const { panel, bindings } = setup({ panel: { ownerOpenId: undefined } });
  const outcome = await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}bind`, session_id: SID, key: KEY, page: 0 }));
  assert.equal(outcome.text, NOT_OWNER_TEXT);
  assert.equal(bindings.get(KEY), undefined);
});

test("binding a nonexistent/closed session is refused with a readable note", async () => {
  const { panel, bindings } = setup();
  const outcome = await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}bind`, session_id: "00000000-dead-beef-0000-000000000000", key: KEY, page: 0 }));
  assert.match(outcome.text, /不存在或已关闭/);
  assert.equal(bindings.get(KEY), undefined);
});

test("unbind removes the mapping and says so", async () => {
  const { panel, bindings } = setup();
  bindings.bind(KEY, { sessionId: SID, boundAt: 1 });
  const outcome = await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}unbind`, session_id: SID, key: KEY, page: 0 }));
  assert.equal(bindings.get(KEY), undefined);
  assert.match(outcome.card.elements.find((e) => e.tag === "markdown").content, /已解除绑定/);
});

test("paging and refresh are open to everyone and re-render the requested page", async () => {
  const { panel } = setup();
  const outcome = await panel.handleCardAction(cardEvent(
    { action: `${CHATS_ACTION_PREFIX}page`, key: KEY, page: 0 },
    { operatorOpenId: OTHER },
  ));
  assert.ok(outcome.card);
  assert.equal(outcome.text, undefined);
});

test("foreign callback values are not ours (the stop button gets them next)", async () => {
  const { panel } = setup();
  assert.equal(await panel.handleCardAction(cardEvent({ action: "orca_feishu_stop" })), undefined);
  assert.equal(await panel.handleCardAction(cardEvent({ action: "orca_feishu_sched_toggle", id: "x" })), undefined);
  assert.equal(await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}bind`, session_id: SID })), undefined, "missing key");
});

// ---------------------------------------------------------------------------
// 新建一条: the /new machinery, owner-gated, never a bridge CLI spawn
// ---------------------------------------------------------------------------

test("新建一条 forwards a synthetic new_session mention through the webhook path", async () => {
  const { panel, forwarded, logs } = setup();
  const outcome = await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}new_session`, key: KEY }));
  assert.deepEqual(outcome, {}, "the run answers in the streaming card, not the panel");
  assert.equal(forwarded.length, 1);
  const payload = forwarded[0];
  assert.equal(payload.new_session, true);
  assert.equal(payload.bind_key, KEY);
  assert.ok(!payload.rotate, "this is NOT the /new rotation: the automation is not repointed");
  assert.equal(payload.chat_id, "oc_group");
  assert.equal(payload.root_id, "om_root", "the card threads under the topic root");
  assert.equal(payload.sender_open_id, OWNER);
  assert.match(payload.text, /new_session 分支/);
  assert.match(payload.text, /ORCA_BOT_NAME=gh/);
  assert.match(payload.text, new RegExp(`BIND_KEY=${KEY}`));
  assert.match(payload.text, /BRIDGE_PORT=19800/);
  assert.ok(!payload.text.includes("BRIDGE_SECRET="), "the secret never rides in the text");
  assert.ok(logs.some((e) => e.event === "bridge.new_session_forwarded"));
});

test("新建一条 without a wired forwarder refuses instead of crashing", async () => {
  const { panel } = setup({ panel: { forwardMention: undefined } });
  const outcome = await panel.handleCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}new_session`, key: KEY }));
  assert.match(outcome.text, /转发通道/);
});

test("buildNewSessionText names the branch and never the secret", () => {
  const text = buildNewSessionText({ botName: "medusa", bindKey: "p2p:oc_dm", port: 1234 });
  assert.match(text, /ORCA_BOT_NAME=medusa/);
  assert.match(text, /BIND_KEY=p2p:oc_dm/);
  assert.match(text, /BRIDGE_PORT=1234/);
  assert.match(text, /new_session/);
  assert.match(text, /不要改动 @mention 自动化/);
  assert.ok(!text.includes("BRIDGE_SECRET="));
});

// ---------------------------------------------------------------------------
// Dispatch chain: /chats sits after /new and before /help; cards before stop
// ---------------------------------------------------------------------------

test("the dispatch chain answers /chats and /where before the help/status handler", async () => {
  const { panel, cards } = setup();
  const slashCalls = [];
  const handlers = createBridgeHandlers({
    sched: { handleCommand: async () => false, handleCardAction: async () => undefined },
    newChat: { handleCommand: async () => false },
    chats: panel,
    slash: async (event) => { slashCalls.push(event.name); return event.name === "help"; },
    stop: async () => undefined,
    replyText: async () => "om_text",
    log: () => {},
  });
  const actions = { replyText: async () => "om_t", replyCard: async (id, card) => { cards.push({ id, card }); return "om_c"; } };
  assert.equal(await handlers.onSlashCommand(slashEvent(), actions), true);
  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "where" }), actions), true);
  assert.deepEqual(slashCalls, []);
  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "help" }), actions), true);
  assert.deepEqual(slashCalls, ["help"]);
});

test("chats card actions are answered before the stop button sees them", async () => {
  const { panel, bindings } = setup();
  const stopCalls = [];
  const handlers = createBridgeHandlers({
    sched: { handleCommand: async () => false, handleCardAction: async () => undefined },
    chats: panel,
    slash: async () => false,
    stop: async (value) => { stopCalls.push(value); return undefined; },
    replyText: async () => "om_text",
    log: () => {},
  });
  const card = await handlers.onCardAction(cardEvent({ action: `${CHATS_ACTION_PREFIX}bind`, session_id: SID, key: KEY, page: 0 }));
  assert.ok(card, "the bind repaints the card");
  assert.equal(bindings.get(KEY).sessionId, SID);
  assert.deepEqual(stopCalls, []);
  // A stop value still reaches the stop handler.
  await handlers.onCardAction(cardEvent({ action: "orca_feishu_stop", reply_to_message_id: "om_x" }));
  assert.equal(stopCalls.length, 1);
});