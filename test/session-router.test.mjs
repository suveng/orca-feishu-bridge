/**
 * Session routing (src/session-router.ts): the dispatch decision (session vs
 * webhook), the unbound-topic prompt, and a full bound turn driven by a fake
 * orca CLI + a real CardService with a fake CardKit API — send → incremental
 * read/diff/render → wait → final, the stop button standing down, send
 * failures, and the per-session FIFO. No real Orca, no Feishu, no live chat.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CardService } from "../src/card-kit.ts";
import { loadConfig } from "../src/config.ts";
import { SentMessageStore } from "../src/sent-messages.ts";
import { SessionBindingStore } from "../src/session-bindings.ts";
import { buildSessionText, createSessionRouter, routesToSession } from "../src/session-router.ts";

const SID = "fbf15bf9-f78c-46d8-9ddf-b3ee6f2e0770";
const ADDR = `orca_session_id:${SID}`;
const KEY = "topic:oc_group:om_root";

const payload = (overrides = {}) => ({
  chat_id: "oc_group",
  message_id: "om_in",
  root_id: "om_root",
  sender_name: "Tester",
  sender_open_id: "ou_owner",
  chat_type: "group",
  text: "hello",
  ...overrides,
});

const msg = (role, text) => ({ kind: "message", role, text });
const tool = (name, state = "completed") => ({ kind: "tool", name, state });

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeApi(events = []) {
  let seq = 0;
  return {
    createCard: async () => ({ card_id: `card-${++seq}`, code: 0 }),
    replyCard: async (replyToMessageId, cardId) => ({ message_id: `om_${cardId}`, code: 0 }),
    putContent: async (cardId, elementId, content, sequence) => {
      events.push({ type: "content", cardId, content, sequence });
      return { code: 0 };
    },
    putSettings: async () => ({ code: 0 }),
    putCard: async (cardId, card, sequence) => {
      events.push({ type: "final", cardId, status: card.header.template, text: card.body.elements[0].content });
      return { code: 0 };
    },
  };
}

/**
 * A stub orca CLI: `reads` is the scripted history per read call (the last
 * one repeats), `waits` the scripted wait results. Errors are envelopes with
 * ok:false, exactly like the real CLI prints.
 */
function fakeOrca({ reads, waits, send, events = [] }) {
  let readIndex = 0;
  let waitIndex = 0;
  let sendCount = 0;
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    const cmd = args.slice(0, 2).join(" ");
    let result;
    if (cmd === "agent read") {
      result = reads[Math.min(readIndex++, reads.length - 1)];
    } else if (cmd === "agent send") {
      sendCount += 1;
      events.push({ type: "send", n: sendCount, addr: args[2], text: args[3] });
      result = send ?? { status: "accepted", receipt: { requestId: `req-${sendCount}` } };
    } else if (cmd === "agent wait") {
      result = waits[Math.min(waitIndex++, waits.length - 1)];
    } else {
      throw new Error(`unexpected command: ${args.join(" ")}`);
    }
    if (result.__error) {
      return { code: 1, stdout: JSON.stringify({ id: "cli", ok: false, error: result.__error }), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ id: "cli", ok: true, result }), stderr: "" };
  };
  return { run, calls };
}

function setup({ reads, waits, send, bindings: preset, routerOverrides = {} } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-router-")), ".bridge-state.json");
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  const bindings = new SessionBindingStore(sent);
  if (preset) for (const [key, value] of Object.entries(preset)) bindings.bind(key, value);
  const events = [];
  const cards = new CardService({ api: fakeApi(events), log: () => {} });
  const { run, calls } = fakeOrca({ reads, waits, send, events });
  const replies = [];
  const promptCards = [];
  const settled = [];
  const acked = [];
  const logs = [];
  const cardIdsByMessage = {};
  const router = createSessionRouter({
    run,
    bindings,
    cards,
    createCard: async (input) => {
      const state = await cards.create(input);
      cardIdsByMessage[input.replyToMessageId] = state.cardId;
      return { cardId: state.cardId, messageId: state.messageId };
    },
    replyCard: async (messageId, card) => { promptCards.push({ messageId, card }); return "om_prompt"; },
    replyText: async (messageId, text) => { replies.push({ messageId, text }); return "om_text"; },
    ack: (messageId) => acked.push(messageId),
    settle: (messageId, outcome) => settled.push({ messageId, outcome }),
    log: (event, data) => logs.push({ event, ...data }),
    sleep: async () => {},
    ...routerOverrides,
  });
  return { router, bindings, cards, events, calls, replies, promptCards, settled, acked, logs, cardIdsByMessage };
}

const HISTORY = [msg("user", "old question"), msg("assistant", "old answer")];
const TURN_READS = [
  { entries: HISTORY, state: "done" },
  { entries: [...HISTORY, msg("user", "[飞书群聊] Tester（ou_owner）:\nhello"), tool("bash", "running")], state: "working" },
  { entries: [...HISTORY, msg("user", "[飞书群聊] Tester（ou_owner）:\nhello"), tool("bash"), msg("assistant", "new answer")], state: "done" },
];
const DONE_WAITS = [{ status: "timed_out", stage: "running" }, { status: "done", outcome: "success" }];

// ---------------------------------------------------------------------------
// The dispatch decision: session vs webhook (Step 5's config switch)
// ---------------------------------------------------------------------------

test("routesToSession: webhook mode never routes; session mode skips rotate/new_session", () => {
  assert.equal(routesToSession("webhook", payload()), false);
  assert.equal(routesToSession("webhook", payload({ rotate: true })), false);
  assert.equal(routesToSession("session", payload()), true);
  assert.equal(routesToSession("session", payload({ rotate: true })), false, "/new still goes to the automation");
  assert.equal(routesToSession("session", payload({ new_session: true })), false, "新建一条 still goes to the automation");
});

test("ROUTING config: default webhook, session accepted, junk is a config error", () => {
  const base = {
    FEISHU_APP_ID: "cli_x", FEISHU_APP_SECRET: "s", ORCA_WEBHOOK_URL: "https://orca/hook", BRIDGE_SECRET: "b",
  };
  assert.equal(loadConfig(base).routing, "webhook");
  assert.equal(loadConfig({ ...base, ROUTING: "session" }).routing, "session");
  assert.equal(loadConfig({ ...base, ROUTING: " SESSION " }).routing, "session");
  assert.throws(() => loadConfig({ ...base, ROUTING: "banana" }), /ROUTING must be webhook or session/);
  assert.equal(loadConfig({ ...base, ROUTING: "session" }).sessionPollMs, 1500);
  assert.throws(() => loadConfig({ ...base, SESSION_POLL_MS: "5" }), /SESSION_POLL_MS/);
  assert.throws(() => loadConfig({ ...base, SESSION_TURN_TIMEOUT_MS: "1000" }), /SESSION_TURN_TIMEOUT_MS/);
});

// ---------------------------------------------------------------------------
// The text agent send delivers
// ---------------------------------------------------------------------------

test("buildSessionText folds sender, quote and attachments into one message", () => {
  const text = buildSessionText(payload({
    quote: "the quoted message",
    attachments: [{ kind: "image", name: "shot.png", path: "/inbox/om_in/shot.png", bytes: 10 }],
  }));
  assert.match(text, /\[飞书群聊\] Tester（ou_owner）:/);
  assert.match(text, /hello/);
  assert.match(text, /引用：the quoted message/);
  assert.match(text, /image shot\.png: \/inbox\/om_in\/shot\.png/);
  assert.match(buildSessionText(payload({ chat_type: "p2p" })), /\[飞书私聊\]/);
});

// ---------------------------------------------------------------------------
// Unbound topic: the prompt card, never the shared conversation
// ---------------------------------------------------------------------------

test("an unbound topic gets the pick-or-create prompt card and NO Orca call", async () => {
  const { router, promptCards, calls, events } = setup({ reads: TURN_READS, waits: DONE_WAITS });
  await router.route(payload());
  assert.equal(promptCards.length, 1);
  assert.equal(promptCards[0].messageId, "om_in");
  assert.equal(promptCards[0].card.header.title.content, "本话题未绑定会话");
  const buttons = promptCards[0].card.elements.filter((e) => e.tag === "action").flatMap((e) => e.actions);
  assert.deepEqual(buttons.map((b) => b.text.content), ["选一条已有会话", "新建一条"]);
  assert.equal(buttons[0].value.key, KEY);
  assert.deepEqual(calls, [], "nothing is sent to Orca for an unbound topic");
  assert.deepEqual(events, []);
});

test("a p2p message uses the p2p key (one session per DM chat)", async () => {
  const { router, promptCards } = setup({
    reads: TURN_READS, waits: DONE_WAITS,
    bindings: { "p2p:oc_dm": { sessionId: SID, boundAt: 1 } },
  });
  // Bound p2p: routes into the session (a send happens), not the prompt.
  await router.route(payload({ chat_type: "p2p", chat_id: "oc_dm", root_id: "om_in" }));
  assert.equal(promptCards.length, 0);
});

// ---------------------------------------------------------------------------
// A bound turn: send → stream → wait → final
// ---------------------------------------------------------------------------

test("a bound turn sends into the session, streams only NEW entries, finalizes done", async () => {
  const { router, events, calls, settled, acked, bindings } = setup({
    reads: TURN_READS, waits: DONE_WAITS,
    bindings: { [KEY]: { sessionId: SID, title: "T", boundAt: 1 } },
  });
  await router.route(payload());

  // The send: one argv element, the composed text, the bound session's address.
  const sendCall = calls.find((args) => args[0] === "agent" && args[1] === "send");
  assert.deepEqual(sendCall.slice(0, 3), ["agent", "send", ADDR]);
  assert.match(sendCall[3], /hello/);
  assert.equal(sendCall.at(-1), "--json");
  // The wait used the send's receipt.
  const waitCall = calls.find((args) => args[0] === "agent" && args[1] === "wait");
  assert.equal(waitCall[2], "req-1");
  // Every read asked for the maximum window.
  for (const args of calls.filter((a) => a[0] === "agent" && a[1] === "read")) {
    assert.deepEqual(args.slice(2, 5), [ADDR, "--limit", "100"]);
  }

  // Streaming: the card saw the tool step and the new answer, NEVER old history.
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  assert.ok(contents.length >= 1, "at least one streaming push");
  assert.ok(contents.some((c) => c.includes("bash")), "tool steps are rendered");
  assert.ok(contents.some((c) => c.includes("new answer")), "the assistant text is rendered");
  for (const content of contents) {
    assert.ok(!content.includes("old answer"), "pre-bind history is never re-rendered");
    assert.ok(!content.includes("[飞书群聊]"), "the user echo is not rendered");
  }

  // The final card: done, the turn's answer, reaction settled, ack fired.
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /new answer/);
  assert.ok(!finals[0].text.includes("old answer"));
  assert.deepEqual(settled, [{ messageId: "om_in", outcome: "done" }]);
  assert.deepEqual(acked, ["om_in"]);
  assert.equal(bindings.get(KEY).sessionId, SID, "the binding is untouched by the turn");
});

test("a failed send (agent_unknown) finalizes the card failed with the rebind hint", async () => {
  const { router, events, settled } = setup({
    reads: TURN_READS, waits: DONE_WAITS,
    send: { __error: { code: "agent_unknown", message: "No agent … on this Orca." } },
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].text, /发送失败/);
  assert.match(finals[0].text, /\/chats 重新接入/);
  assert.deepEqual(settled, [{ messageId: "om_in", outcome: "failed" }]);
});

test("a refused turn finalizes failed with the refusal reason", async () => {
  const { router, events } = setup({
    reads: TURN_READS,
    waits: [{ status: "refused", reason: "busy", message: "the agent refused it" }],
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].text, /拒绝/);
});

test("the stop button wins: the streamer stands down without touching the card", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-router-stop-")), ".bridge-state.json");
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  const bindings = new SessionBindingStore(sent);
  bindings.bind(KEY, { sessionId: SID, boundAt: 1 });
  const events = [];
  const cards = new CardService({ api: fakeApi(events), log: () => {} });
  const { run } = fakeOrca({ reads: TURN_READS, waits: [{ status: "timed_out", stage: "running" }], events });
  let cardId;
  const router = createSessionRouter({
    run, bindings, cards,
    createCard: async (input) => {
      const state = await cards.create(input);
      cardId = state.cardId;
      return { cardId: state.cardId, messageId: state.messageId };
    },
    replyCard: async () => "om_prompt",
    replyText: async () => "om_text",
    log: () => {},
    // The first sleep is where the user presses stop: finalize externally
    // (once — both the render loop and the waiter breathe through sleep).
    sleep: async () => {
      if (cards.get(cardId).status === "running") await cards.final(cardId, "stopped by user", "stopped");
    },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1, "only the external stop finalized the card");
  assert.equal(finals[0].status, "grey");
  assert.equal(cards.get(cardId).status, "stopped");
  assert.equal(router.activeTurns, 0);
});

test("turns in the same session are serialized; different sessions run independently", async () => {
  const SID2 = "6c629ee0-dcfe-42e5-9e30-10dbb44a5ccc";
  const { router, events, cardIdsByMessage } = setup({
    reads: TURN_READS, waits: DONE_WAITS,
    bindings: {
      [KEY]: { sessionId: SID, boundAt: 1 },
      "topic:oc_group:om_other": { sessionId: SID2, boundAt: 1 },
    },
  });
  await Promise.all([
    router.route(payload()),
    router.route(payload({ message_id: "om_in2" })),
    router.route(payload({ message_id: "om_in3", root_id: "om_other" })),
  ]);
  const sends = events.filter((e) => e.type === "send");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(sends.length, 3);
  assert.equal(finals.length, 3);
  // Same-session FIFO: turn 2's send waits for turn 1's final.
  const sidSends = sends.filter((s) => s.addr.endsWith(SID.slice(-4)));
  assert.equal(sidSends.length, 2);
  const order = events
    .filter((e) => e.type === "send" || e.type === "final")
    .map((e) => (e.type === "send" ? `send:${e.addr.slice(-4)}:${e.n}` : `final:${e.cardId}`));
  const at = (label) => order.indexOf(label);
  const turn1Final = at(`final:${cardIdsByMessage["om_in"]}`);
  const turn2Send = at(`send:${SID.slice(-4)}:${sidSends[1].n}`);
  const turn2Final = at(`final:${cardIdsByMessage["om_in2"]}`);
  assert.ok(at(`send:${SID.slice(-4)}:${sidSends[0].n}`) < turn1Final, "turn 1 sends before it finalizes");
  assert.ok(turn1Final < turn2Send, `turn 2 sends only after turn 1 finalized: ${order.join(" → ")}`);
  assert.ok(turn2Send < turn2Final);
  // The other session's turn was not blocked behind them.
  const otherSend = sends.find((s) => s.addr.endsWith(SID2.slice(-4)));
  assert.ok(at(`send:${SID2.slice(-4)}:${otherSend.n}`) < turn1Final, "a different session runs independently");
});

test("the turn deadline finalizes honestly instead of streaming forever", async () => {
  let clock = 1_000_000;
  const { router, events } = setup({
    reads: [{ entries: HISTORY, state: "working" }],
    waits: [{ status: "timed_out", stage: "running" }],
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
    routerOverrides: {
      turnTimeoutMs: 5_000,
      now: () => clock,
      sleep: async () => { clock += 10_000; },
    },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].text, /等待超时/);
});

test("stopAll stands every active stream down (bridge shutdown)", async () => {
  const { router } = setup({
    reads: [{ entries: HISTORY, state: "working" }],
    waits: [{ status: "timed_out", stage: "running" }],
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
    routerOverrides: {
      turnTimeoutMs: 60_000,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    },
  });
  const running = router.route(payload());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(router.activeTurns, 1);
  router.stopAll();
  await running;
  assert.equal(router.activeTurns, 0);
});

// ---------------------------------------------------------------------------
// Review regressions: baseline failure, realignment with history, tool states
// ---------------------------------------------------------------------------

/** A runner whose `agent wait` only reports done after `readsDone` reads. */
function gatedRunner(reads, readsDone, events = []) {
  let readIndex = 0;
  const calls = [];
  const env = (result) => ({
    code: result.__error ? 1 : 0,
    stdout: JSON.stringify(result.__error ? { id: "cli", ok: false, error: result.__error } : { id: "cli", ok: true, result }),
    stderr: "",
  });
  const run = async (args) => {
    calls.push(args);
    const cmd = args.slice(0, 2).join(" ");
    if (cmd === "agent read") return env(reads[Math.min(readIndex++, reads.length - 1)]);
    if (cmd === "agent send") {
      events.push({ type: "send", text: args[3] });
      return env({ status: "accepted", receipt: { requestId: "req-1" } });
    }
    if (cmd === "agent wait") {
      return env(readIndex >= readsDone ? { status: "done", outcome: "success" } : { status: "timed_out", stage: "running" });
    }
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };
  return { run, calls };
}

function streamSetup({ reads, readsDone, bindings: preset }) {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-router-review-")), ".bridge-state.json");
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  const bindings = new SessionBindingStore(sent);
  if (preset) for (const [key, value] of Object.entries(preset)) bindings.bind(key, value);
  const events = [];
  const cards = new CardService({ api: fakeApi(events), log: () => {} });
  const { run, calls } = gatedRunner(reads, readsDone, events);
  const settled = [];
  const logs = [];
  const router = createSessionRouter({
    run, bindings, cards,
    createCard: async (input) => {
      const state = await cards.create(input);
      return { cardId: state.cardId, messageId: state.messageId };
    },
    replyCard: async () => "om_prompt",
    replyText: async () => "om_text",
    settle: (messageId, outcome) => settled.push({ messageId, outcome }),
    log: (event, data) => logs.push({ event, ...data }),
    sleep: async () => {},
  });
  return { router, events, calls, settled, logs };
}

test("baseline read failing twice: NOTHING is sent and the card fails honestly (review R3)", async () => {
  const { router, events, calls, settled } = streamSetup({
    reads: [
      { __error: { code: "timeout", message: "read timed out" } },
      { __error: { code: "timeout", message: "read timed out" } },
      { entries: [...HISTORY, msg("user", "echo"), msg("assistant", "fresh answer")], state: "done" },
    ],
    readsDone: 99, // never reached: no send may happen
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  assert.ok(!calls.some((args) => args[0] === "agent" && args[1] === "send"), "no baseline → no send");
  const contents = events.filter((e) => e.type === "content");
  for (const pushed of contents) {
    assert.ok(!pushed.content.includes("old answer"), "history is never streamed");
  }
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].text, /基线/);
  assert.match(finals[0].text, /未发送/);
  assert.ok(!finals[0].text.includes("old answer"), "history never reaches the final card");
  assert.deepEqual(settled, [{ messageId: "om_in", outcome: "failed" }]);
});

const H5 = [
  msg("user", "old q1"), msg("assistant", "OLD ANSWER 1"),
  msg("user", "old q2"), msg("assistant", "OLD ANSWER 2"), msg("assistant", "OLD ANSWER 3"),
];
const ECHO = msg("user", "[飞书群聊] Tester（ou_owner）:\nhello");

test("mid-window compaction realigns WITHOUT replaying history; the turn recovers (review R2)", async () => {
  const compacted = [msg("assistant", "[compacted summary]"), ...H5.slice(2), ECHO, msg("assistant", "partial")];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, msg("assistant", "partial")], state: "working" },
      { entries: compacted, state: "working" },
      { entries: [...compacted, msg("assistant", "fresh answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.ok(realign, "the compaction realigned");
  assert.equal(realign.accepted, 2, "only the turn tail after the last baseline match is accepted");
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  for (const content of contents) {
    assert.ok(!content.includes("OLD ANSWER"), "pre-turn history is never replayed");
    assert.ok(!content.includes("[compacted summary]"), "the compaction summary is pre-turn content too");
  }
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /fresh answer/);
  assert.ok(!finals[0].text.includes("OLD ANSWER"));
});

test("a rewritten window with NOTHING provably fresh ends failed, not done on replayed text (review R2)", async () => {
  const { router, events } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, msg("assistant", "partial")], state: "working" },
      // The turn tail itself got compacted away: only history + a summary left.
      { entries: [msg("assistant", "[compacted summary]"), ...H5], state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red", "wait said done, but nothing provably belongs to this turn");
  assert.match(finals[0].text, /重写/);
  assert.ok(!finals[0].text.includes("OLD ANSWER"));
  for (const content of events.filter((e) => e.type === "content").map((e) => e.content)) {
    assert.ok(!content.includes("OLD ANSWER"));
  }
});

test("a lone tool running → completed refreshes the card hint mid-turn (review R1)", async () => {
  const { router, events } = streamSetup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, ECHO, tool("bash", "running")], state: "working" },
      { entries: [...HISTORY, ECHO, tool("bash", "completed")], state: "working" },
      { entries: [...HISTORY, ECHO, tool("bash", "completed"), msg("assistant", "answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  assert.ok(contents.some((c) => c.includes("运行中")), "the running state was rendered");
  assert.ok(!contents.at(-1).includes("运行中"), "the finished tool no longer says 运行中");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /answer/);
});