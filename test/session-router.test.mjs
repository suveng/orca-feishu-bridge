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
import { buildFinalCard, CARD_MAX_BYTES, cardByteSize, STOP_ACTION } from "../src/card.ts";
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

/** Style A final card: the answer is the top-level markdown without the notation footer. */
const answerOf = (card) => card.body.elements.find((e) => e.tag === "markdown" && !e.text_size)?.content;
/** The collapsed steps panel, when the turn had steps. */
const panelOf = (card) => card.body.elements.find((e) => e.tag === "collapsible_panel");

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
      events.push({ type: "final", cardId, status: card.header.template, card, text: answerOf(card) });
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
    botName: "gh",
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

  // Streaming: RUNNING frames are steps-only — the answer appears once, in
  // the final card. The LAST content push is closeStreaming's final flush
  // (the answer body sent just before the card freezes). Old history never
  // renders, and neither does the user echo.
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  assert.ok(contents.length >= 2, "at least one streaming push plus the final flush");
  const runningFrames = contents.slice(0, -1);
  assert.ok(runningFrames.every((c) => c.includes("🔧 bash")), "tool steps are rendered");
  assert.ok(runningFrames.every((c) => !c.includes("new answer")), "no assistant text while running");
  assert.equal(contents.at(-1), "new answer", "the final flush carries the answer");
  for (const content of contents) {
    assert.ok(!content.includes("old answer"), "pre-bind history is never re-rendered");
    assert.ok(!content.includes("[飞书群聊]"), "the user echo is not rendered");
  }

  // The final card: done, the turn's answer, reaction settled, ack fired.
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].card.header.title.content, /^gh · 完成/);
  assert.match(finals[0].text, /new answer/);
  assert.ok(!finals[0].text.includes("old answer"));
  assert.deepEqual(settled, [{ messageId: "om_in", outcome: "done" }]);
  assert.deepEqual(acked, ["om_in"]);
  assert.equal(bindings.get(KEY).sessionId, SID, "the binding is untouched by the turn");
});

test("identical mid-turn polls push once: an unchanged render never re-sends (no repaint loop)", async () => {
  const ECHO = msg("user", "[飞书群聊] Tester（ou_owner）:\nhello");
  const WORKING = [...HISTORY, ECHO, tool("bash", "running"), msg("assistant", "partial answer")];
  const { router, events, calls } = setup({
    // The last read repeats forever: every mid-turn poll sees the SAME window.
    reads: [{ entries: HISTORY, state: "done" }, { entries: WORKING, state: "working" }],
    waits: [
      { status: "timed_out", stage: "running" },
      { status: "timed_out", stage: "running" },
      { status: "timed_out", stage: "running" },
      { status: "done", outcome: "success" },
    ],
    bindings: { [KEY]: { sessionId: SID, title: "T", boundAt: 1 } },
    // Real timer fairness so the render loop and the waiter interleave poll by
    // poll (a noop sleep would busy-spin the microtask queue).
    routerOverrides: { sleep: () => new Promise((resolve) => setTimeout(resolve, 0)) },
  });
  await router.route(payload());

  const reads = calls.filter((a) => a[0] === "agent" && a[1] === "read");
  assert.ok(reads.length >= 4, "the turn really polled the same unchanged window several times");
  const contents = events.filter((e) => e.type === "content");
  // Exactly one streaming push for the unchanged render, plus the final
  // content flush (the answer-only body closeStreaming sends before freezing).
  assert.equal(contents.length, 2, "identical polls never re-push the same body");
  assert.equal(contents.filter((c) => c.content.includes("bash")).length, 1, "the step render was sent once");
  assert.equal(contents[1].content, "partial answer", "the second push is the final flush, not a repaint");
  assert.equal(contents[1].sequence, contents[0].sequence + 1, "the skipped polls consumed no sequence numbers");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
});

// ---------------------------------------------------------------------------
// RUNNING frames: steps only; the answer appears once, in the final card
// ---------------------------------------------------------------------------

test("steps + growing text: every running frame is steps-only; the final card keeps steps + answer", async () => {
  const { router, events } = streamSetup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, ECHO, tool("bash", "running"), msg("assistant", "partial answer")], state: "working" },
      { entries: [...HISTORY, ECHO, tool("bash"), msg("assistant", "partial answer"), msg("assistant", "more answer")], state: "working" },
      { entries: [...HISTORY, ECHO, tool("bash"), tool("read"), msg("assistant", "partial answer"), msg("assistant", "more answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  // Three running frames (one per working/done poll) + the final flush.
  assert.equal(contents.length, 4);
  const runningFrames = contents.slice(0, -1);
  assert.deepEqual(runningFrames, ["🔧 bash: 运行中", "🔧 bash", "🔧 bash\n🔧 read"]);
  for (const frame of runningFrames) {
    assert.doesNotMatch(frame, /partial answer|more answer/, "no assistant text while running");
  }
  assert.equal(contents.at(-1), "partial answer\n\nmore answer", "the final flush carries the answer");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  assert.equal(panelOf(finals[0].card).elements[0].content, "🔧 bash\n🔧 read", "the steps panel survives");
  assert.equal(finals[0].text, "partial answer\n\nmore answer", "the answer survives");
});

test("steps but no text: running frames show the steps (unchanged)", async () => {
  const { router, events } = streamSetup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, ECHO, tool("bash", "running")], state: "working" },
      { entries: [...HISTORY, ECHO, tool("bash")], state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  assert.deepEqual(contents.slice(0, 2), ["🔧 bash: 运行中", "🔧 bash"]);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(panelOf(finals[0].card).elements[0].content, "🔧 bash");
  assert.match(finals[0].text, /没有文本回答/, "never an empty card");
});

test("text and no steps: running frames keep streaming the growing text (deliberate fallback)", async () => {
  const { router, events } = streamSetup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, ECHO, msg("assistant", "first")], state: "working" },
      { entries: [...HISTORY, ECHO, msg("assistant", "first"), msg("assistant", "second")], state: "working" },
      { entries: [...HISTORY, ECHO, msg("assistant", "first"), msg("assistant", "second")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  // Without steps the card would sit at 「正在回复…」 with nothing to show,
  // so the growing text keeps streaming — exactly today's behaviour. The
  // final flush is deduped here (the last frame already IS the answer).
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  assert.deepEqual(contents, ["first", "first\n\nsecond"]);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].text, "first\n\nsecond");
  assert.equal(panelOf(finals[0].card), undefined, "no panel at zero steps");
});

test("running frames keep the maxSteps cap and the omission marker (steps-only)", async () => {
  const tools = Array.from({ length: 13 }, (_, i) => tool(`tool_${i}`));
  const turn = [...HISTORY, ECHO, ...tools, msg("assistant", "answer")];
  const { router, events } = streamSetup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: turn, state: "working" },
      { entries: turn, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const contents = events.filter((e) => e.type === "content").map((e) => e.content);
  const frame = contents[0];
  assert.match(frame, /…\(1 earlier steps omitted\)/, "default cap 12 of 13 steps");
  assert.match(frame, /🔧 tool_12/);
  assert.doesNotMatch(frame, /tool_0\b/, "the oldest step is omitted");
  assert.doesNotMatch(frame, /answer/, "still no assistant text while running");
  const finals = events.filter((e) => e.type === "final");
  assert.match(panelOf(finals[0].card).elements[0].content, /1 earlier steps omitted/);
  assert.equal(finals[0].text, "answer");
});

// ---------------------------------------------------------------------------
// The FINAL card is style A: collapsed steps panel + one answer element
// ---------------------------------------------------------------------------

const TURN_ECHO = msg("user", "[飞书群聊] Tester（ou_owner）:\nhello");

test("the final card keeps the steps in a COLLAPSED panel above the answer", async () => {
  const { router, events } = setup({
    reads: TURN_READS, waits: DONE_WAITS,
    bindings: { [KEY]: { sessionId: SID, title: "T", boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  const card = finals[0].card;
  const panel = panelOf(card);
  assert.ok(panel, "the steps panel exists");
  assert.equal(panel.expanded, false, "collapsed by default");
  assert.equal(panel.header.title.content, "执行过程 · 1 步");
  assert.equal(panel.elements[0].content, "🔧 bash");
  assert.equal(finals[0].text, "new answer", "the answer is one markdown element");
  assert.ok(card.body.elements.indexOf(panel) < card.body.elements.findIndex((e) => e.tag === "markdown" && !e.text_size));
  // The grey notation footer: 用时 + the bound session title, after an hr.
  const footer = card.body.elements.at(-1);
  assert.equal(footer.tag, "markdown");
  assert.equal(footer.text_size, "notation");
  assert.match(footer.content, /<font color='grey'>/);
  assert.match(footer.content, /用时 /);
  assert.match(footer.content, / · T<\/font>/, "the bound title is bare, no prefix");
  assert.equal(card.body.elements.at(-2).tag, "hr");
});

test("a no-step turn finalizes with the answer alone: no panel, no stray divider", async () => {
  const { router, events } = setup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, TURN_ECHO, msg("assistant", "plain answer")], state: "done" },
    ],
    waits: DONE_WAITS,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, "plain answer");
  assert.equal(panelOf(finals[0].card), undefined, "no panel at zero steps");
  assert.ok(!finals[0].text.includes("---"), "no divider without steps");
});

test("a step-only turn still shows its steps in the final card", async () => {
  const { router, events } = setup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, TURN_ECHO, tool("bash", "running")], state: "working" },
      { entries: [...HISTORY, TURN_ECHO, tool("bash")], state: "done" },
    ],
    waits: DONE_WAITS,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  assert.equal(panelOf(finals[0].card).elements[0].content, "🔧 bash");
  assert.match(finals[0].text, /没有文本回答/, "never an empty card");
});

test("a failed turn keeps the reason prefix AND the steps panel", async () => {
  const { router, events } = setup({
    reads: TURN_READS,
    waits: [{ status: "timed_out", stage: "running" }, { status: "done", outcome: "failed" }],
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].card.header.title.content, /^gh · 失败/);
  assert.match(finals[0].text, /\*\*会话回合失败\*\*/);
  assert.match(finals[0].text, /new answer/);
  assert.match(panelOf(finals[0].card).elements[0].content, /🔧 bash/);
});

test("many long steps + a long answer stay under the card byte limit", async () => {
  // The answer fits alone but NOT with the full step panel: the budget must
  // drop the oldest steps, never cut the answer.
  const chrome = Buffer.byteLength(
    JSON.stringify(buildFinalCard({ status: "done", botName: "gh", elapsedMs: 0, answer: "" })),
  );
  const answer = "A".repeat(CARD_MAX_BYTES - chrome - cardByteSize("") - 1200);
  const tools = Array.from({ length: 30 }, (_, i) => tool(`tool_${i}_${"x".repeat(80)}`));
  const { router, events } = setup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, TURN_ECHO, ...tools, msg("assistant", answer)], state: "done" },
    ],
    waits: DONE_WAITS,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "green");
  const bytes = Buffer.byteLength(JSON.stringify(finals[0].card), "utf8");
  assert.ok(bytes <= CARD_MAX_BYTES, `final card ${bytes}B > ${CARD_MAX_BYTES}B`);
  assert.ok(finals[0].text.endsWith(answer), "the answer is never cut to make room for steps");
  const panel = panelOf(finals[0].card).elements[0].content;
  assert.match(panel, /earlier steps omitted/);
  assert.match(panel, /tool_29_/, "the newest step survives");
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

test("the stop button mid-turn repaints style A with the turn's live steps and answer", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-router-stop-a-")), ".bridge-state.json");
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  const bindings = new SessionBindingStore(sent);
  bindings.bind(KEY, { sessionId: SID, title: "T", boundAt: 1 });
  const events = [];
  const cards = new CardService({ api: fakeApi(events), log: () => {} });
  const { run } = fakeOrca({ reads: TURN_READS, waits: [{ status: "timed_out", stage: "running" }], events });
  let cardId;
  let pressed = false;
  const router = createSessionRouter({
    run, bindings, cards,
    botName: "gh",
    createCard: async (input) => {
      const state = await cards.create(input);
      cardId = state.cardId;
      return { cardId: state.cardId, messageId: state.messageId };
    },
    replyCard: async () => "om_prompt",
    replyText: async () => "om_text",
    log: () => {},
    // Press stop ONCE, after the turn's answer is in the turn entries: the
    // running frame is steps-only now, so the COMPLETED bash line (no 运行中
    // hint) proves the final read landed. The registered turn context gives
    // the stop repaint the real steps/elapsed/answer.
    sleep: async () => {
      const state = cards.get(cardId);
      if (!pressed && state.status === "running" && state.fullText.includes("🔧 bash") && !state.fullText.includes("运行中")) {
        pressed = true;
        await cards.handleStop({ action: STOP_ACTION, reply_to_message_id: "om_in", card_id: cardId });
      }
    },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1, "only the stop finalized the card");
  assert.equal(finals[0].status, "grey");
  assert.equal(finals[0].card.header.title.content, "gh · 已停止");
  const panel = panelOf(finals[0].card);
  assert.equal(panel.expanded, false);
  assert.match(panel.elements[0].content, /🔧 bash/);
  assert.equal(finals[0].text, "new answer");
  assert.match(finals[0].card.body.elements.at(-1).content, / · T<\/font>/);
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
  let waitCalls = 0;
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
      waitCalls += 1;
      if (waitCalls > 500) throw new Error("waiter spun >500 chunks — not standing down");
      return env(readIndex >= readsDone ? { status: "done", outcome: "success" } : { status: "timed_out", stage: "running" });
    }
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };
  return { run, calls, waitCalls: () => waitCalls };
}

function streamSetup({ reads, readsDone, bindings: preset, routerOverrides = {} }) {
  const path = join(mkdtempSync(join(tmpdir(), "bridge-router-review-")), ".bridge-state.json");
  const sent = new SentMessageStore({ path, flushDelayMs: 0 });
  const bindings = new SessionBindingStore(sent);
  if (preset) for (const [key, value] of Object.entries(preset)) bindings.bind(key, value);
  const events = [];
  const cards = new CardService({ api: fakeApi(events), log: () => {} });
  const { run, calls, waitCalls } = gatedRunner(reads, readsDone, events);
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
    ...routerOverrides,
  });
  return { router, events, calls, settled, logs, waitCalls };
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
  assert.equal(realign.anchor, "echo", "the sent echo is the boundary");
  assert.equal(realign.accepted, 1, "only the entries strictly after the echo are accepted");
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
// ---------------------------------------------------------------------------
// Review v2: echo anchoring — tool-name collisions, zero-match compaction,
// rewritten history, echo slid out, and the prompt unalignable ending (R6).
// Baselines AND turn tails carry tool entries on purpose: content keys collide
// (tool|name), which is exactly what broke the baseline-key boundary.
// ---------------------------------------------------------------------------

test("R4b: >100 burst with tool names colliding baseline↔turn keeps ALL turn text", async () => {
  const baseline = [tool("bash"), tool("read"), ...Array.from({ length: 98 }, (_, i) => msg("assistant", `history ${i}`))];
  const turnWin = [
    ECHO, tool("bash"), msg("assistant", "EARLY TURN TEXT"),
    ...Array.from({ length: 94 }, (_, i) => msg("assistant", `turn text ${i}`)),
    tool("bash"), tool("read"), msg("assistant", "final answer"),
  ];
  const { router, events, logs } = streamSetup({
    reads: [{ entries: baseline, state: "done" }, { entries: turnWin, state: "done" }],
    readsDone: 2,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "echo");
  assert.equal(realign.accepted, 99, "everything after the echo, collisions irrelevant");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /EARLY TURN TEXT/, "early turn text is not dropped");
  assert.match(finals[0].text, /final answer/);
  assert.ok(!finals[0].text.includes("history"), "no baseline replay");
});

test("R4c: a healthy >100 burst ENDING on a colliding tool is not a false failure", async () => {
  const baseline = [tool("bash"), ...Array.from({ length: 99 }, (_, i) => msg("assistant", `history ${i}`))];
  const turnWin = [
    ECHO, msg("assistant", "EARLY TURN TEXT"),
    ...Array.from({ length: 97 }, (_, i) => msg("assistant", `turn text ${i}`)),
    tool("bash"),
  ];
  const { router, events } = streamSetup({
    reads: [{ entries: baseline, state: "done" }, { entries: turnWin, state: "done" }],
    readsDone: 2,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green", "wait said done/success; a trailing tool|bash proves nothing");
  assert.match(finals[0].text, /EARLY TURN TEXT/);
});

test("R4d: compaction recovery with a RUNNING-tool tail whose name is in baseline stays green", async () => {
  const base = [...H5, tool("bash")];
  const compacted = [msg("assistant", "[compacted summary]"), ...H5.slice(2), ECHO, msg("assistant", "EARLY TURN TEXT"), tool("bash", "running")];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: base, state: "done" },
      { entries: [...base, ECHO, msg("assistant", "EARLY TURN TEXT"), tool("bash", "running")], state: "working" },
      { entries: compacted, state: "working" },
      { entries: [...compacted, msg("assistant", "fresh answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "echo");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green", "no false failure mid-turn");
  assert.match(finals[0].text, /EARLY TURN TEXT/);
  assert.match(finals[0].text, /fresh answer/);
  for (const content of events.filter((e) => e.type === "content").map((e) => e.content)) {
    assert.ok(!content.includes("OLD ANSWER") && !content.includes("[compacted summary]"));
  }
});

test("R2c: FULL compaction (zero baseline keys match) never replays the summary — echo anchors", async () => {
  const summaryEntry = msg("assistant", "[compacted summary of OLD ANSWERS]");
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, msg("assistant", "partial")], state: "working" },
      { entries: [summaryEntry, ECHO, msg("assistant", "partial")], state: "working" },
      { entries: [summaryEntry, ECHO, msg("assistant", "partial"), msg("assistant", "fresh answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "echo");
  assert.equal(realign.accepted, 1, "only the entry after the echo, not the whole window");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /fresh answer/);
  assert.ok(!finals[0].text.includes("[compacted summary"), "summary never reaches the DONE answer");
  for (const content of events.filter((e) => e.type === "content").map((e) => e.content)) {
    assert.ok(!content.includes("[compacted summary"));
  }
});

test("R2d: the last baseline entry rewritten non-prefix is never replayed (echo anchors)", async () => {
  const rewritten = [...H5.slice(0, 4), msg("assistant", "rewritten old answer three")];
  const { router, events } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, msg("assistant", "partial")], state: "working" },
      { entries: [...rewritten, ECHO, msg("assistant", "partial")], state: "working" },
      { entries: [...rewritten, ECHO, msg("assistant", "partial"), msg("assistant", "fresh answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /fresh answer/);
  for (const entry of [...events.filter((e) => e.type === "content").map((e) => e.content), finals[0].text]) {
    assert.ok(!entry.includes("rewritten old answer three"), "rewritten history is not turn content");
    assert.ok(!entry.includes("OLD ANSWER"));
  }
});

test("echo slid out: the previous window's turn tail anchors the boundary (no loss, no replay)", async () => {
  const turn1 = msg("assistant", "turn one");
  const turn2 = msg("assistant", "turn two");
  const rest = Array.from({ length: 98 }, (_, i) => msg("assistant", `turn text ${i}`));
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, turn1, turn2], state: "working" },
      // The echo slid out AND turn two was rewritten non-prefix, so neither
      // the overlap nor the tail-update pass aligns — but the known turn tail
      // (turn one) still heads the window: it is the provable boundary.
      { entries: [turn1, msg("assistant", "replacement text"), ...rest], state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "turn-tail");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /turn one/, "already-rendered turn text survives the slide");
  assert.match(finals[0].text, /replacement text/);
  assert.match(finals[0].text, /turn text 97/);
  assert.ok(!finals[0].text.includes("OLD ANSWER"));
});

test("echo slid out with NO continuation: the whole window is new since the last poll (burst)", async () => {
  const burst = Array.from({ length: 100 }, (_, i) => msg("assistant", `burst ${i}`));
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: [...H5, tool("bash")], state: "done" },
      { entries: [...H5, tool("bash"), ECHO, msg("assistant", "turn one")], state: "working" },
      { entries: burst, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /turn one/);
  assert.match(finals[0].text, /burst 99/);
  assert.ok(!finals[0].text.includes("OLD ANSWER"));
});

test("a replaceTail reaching into history (longer than the turn) realigns instead of injecting it", async () => {
  const { router, events } = streamSetup({
    reads: [
      { entries: [msg("user", "old q"), msg("assistant", "old answer")], state: "done" },
      // The history's last entry grew (prefix rewrite) BEFORE the echo arrived:
      // the diff's tail-update pass wants to replace 1 entry, the turn has 0.
      { entries: [msg("user", "old q"), msg("assistant", "old answer grown"), ECHO, tool("bash")], state: "working" },
      { entries: [msg("user", "old q"), msg("assistant", "old answer grown"), ECHO, tool("bash"), msg("assistant", "real answer")], state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /real answer/);
  for (const entry of [...events.filter((e) => e.type === "content").map((e) => e.content), finals[0].text]) {
    assert.ok(!entry.includes("old answer"), "history never enters the turn via splice clamping");
  }
});

test("R6: unalignable stands the waiter down — the failed card lands promptly, not at the deadline", async () => {
  const started = Date.now();
  const { router, events, waitCalls } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, msg("assistant", "partial")], state: "working" },
      // Turn tail compacted away while the agent is STILL working (wait never done).
      { entries: [msg("assistant", "[compacted summary]"), ...H5], state: "working" },
    ],
    readsDone: 99,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
    routerOverrides: {
      turnTimeoutMs: 60_000,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    },
  });
  await router.route(payload());
  const elapsed = Date.now() - started;
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].text, /重写/);
  assert.ok(elapsed < 5_000, `failed final took ${elapsed}ms — it must not wait for the 60s deadline`);
  assert.ok(waitCalls() < 100, `waiter spun ${waitCalls()} chunks after unalignable`);
});

// ---------------------------------------------------------------------------
// Review v3: the secondary history anchor must not veto a provably-started
// turn. When the echo slid out of a >100 burst, a turn-internal contiguous
// tool pair (bash,read) that also occurs in the baseline is NOT a history
// boundary: turn-tail/burst win, and history is reserved for front-anchored
// runs / provably pre-turn windows (R7/R7c). Adapted from the reviewer's
// /tmp/pr2-repro-v3.mjs and /tmp/pr2-r7c.mjs (failing before, passing after).
// ---------------------------------------------------------------------------

test("R7: a healthy >100 burst whose echo slid out and whose tail is a colliding tool PAIR is not a false failure", async () => {
  const baseline = [tool("bash"), tool("read"), ...Array.from({ length: 98 }, (_, i) => msg("assistant", `history ${i}`))];
  // >100 since the last poll: the echo slid out and the window ENDS on the
  // [bash,read] pair that also heads the baseline. History precedes the turn,
  // so a run at the window end is turn content, never a boundary.
  const turnWin = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turn text ${i}`)), tool("bash"), tool("read")];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: baseline, state: "done" },
      { entries: [...baseline, ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: turnWin, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst", "the colliding tail pair must not fake a history boundary");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green", "wait said done/success; the turn is healthy");
  assert.match(finals[0].text, /early turn/);
  assert.match(finals[0].text, /turn text 0/);
  assert.match(finals[0].text, /turn text 97/);
  assert.ok(!finals[0].text.includes("history"), "no baseline replay");
});

test("R7c: a >100 burst (97 unique msgs + colliding pair + final answer) keeps ALL turn text, no silent truncation", async () => {
  const baseline = [tool("bash"), tool("read"), ...Array.from({ length: 98 }, (_, i) => msg("assistant", `history ${i}`))];
  const turnWin = [
    ...Array.from({ length: 97 }, (_, i) => msg("assistant", `turn text ${i}`)),
    tool("bash"), tool("read"), msg("assistant", "final answer"),
  ];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: baseline, state: "done" },
      { entries: [...baseline, ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: turnWin, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst");
  assert.equal(realign.accepted, 100, "the whole window is provably new; nothing is replaced away");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /early turn/, "already-rendered turn text survives");
  assert.match(finals[0].text, /turn text 0/, "the 97 unique turn messages are not truncated");
  assert.match(finals[0].text, /turn text 96/);
  assert.match(finals[0].text, /final answer/);
  assert.ok(!finals[0].text.includes("history"), "no baseline replay");
});

test("front-anchored history (echo compacted away) recovers WITHOUT truncating turn text that slid out", async () => {
  // Compaction removes the echo and the front history, keeping a summary + a
  // baseline SUFFIX heading the window, then the turn tail. The boundary is
  // the end of that front run; the continuation appends beyond the overlap so
  // EARLY (already rendered, now gone from the window) is not lost.
  const summary = msg("assistant", "[compacted summary]");
  const early = msg("assistant", "EARLY TURN TEXT");
  const turn1 = msg("assistant", "turn one");
  const turn2 = msg("assistant", "turn two");
  const tail = [summary, ...H5.slice(2), turn1, turn2];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: H5, state: "done" },
      { entries: [...H5, ECHO, early, turn1], state: "working" },
      { entries: tail, state: "working" },
      { entries: [...tail, msg("assistant", "fresh answer")], state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "history", "a front prefix equal to a baseline suffix is history");
  assert.equal(realign.accepted, 2, "only the turn tail after the front history run");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /EARLY TURN TEXT/, "slid-out turn text is not silently truncated");
  assert.match(finals[0].text, /turn one/);
  assert.match(finals[0].text, /turn two/);
  assert.match(finals[0].text, /fresh answer/);
  for (const entry of [...events.filter((e) => e.type === "content").map((e) => e.content), finals[0].text]) {
    assert.ok(!entry.includes("OLD ANSWER"), "history is never replayed");
    assert.ok(!entry.includes("[compacted summary]"), "the summary is pre-turn content too");
  }
});

test("R9: echo compacted and the window EQUALS a baseline suffix — honest failure, not a guess", async () => {
  // The window is exactly a baseline suffix with the echo gone: indistinguishable
  // from "the turn was compacted away". Prefer the honest fallback (fail early,
  // tell the user to open Orca) over silently guessing or replaying history.
  const base = [...H5, tool("bash"), tool("read")];
  const started = Date.now();
  const { router, events, logs, waitCalls } = streamSetup({
    reads: [
      { entries: base, state: "done" },
      { entries: [...base, ECHO, msg("assistant", "partial")], state: "working" },
      { entries: [H5[3], H5[4], tool("bash"), tool("read")], state: "working" },
    ],
    readsDone: 99,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
    routerOverrides: {
      turnTimeoutMs: 60_000,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    },
  });
  await router.route(payload());
  const elapsed = Date.now() - started;
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "history");
  assert.equal(realign.accepted, 0, "a front-anchored history run with no turn content after it");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].status, "red");
  assert.match(finals[0].text, /重写/);
  assert.ok(!finals[0].text.includes("OLD ANSWER"), "history never reaches the final card");
  assert.ok(elapsed < 5_000, `failed final took ${elapsed}ms — it must not wait for the 60s deadline`);
  assert.ok(waitCalls() < 100, `waiter spun ${waitCalls()} chunks after unalignable`);
});

// ---------------------------------------------------------------------------
// Review v4: the history boundary needs POSITIVE continuation proof, and
// "turn started" is sticky. The v3 fix only passed because the colliding pair
// sat at the baseline HEAD; moving it to the baseline SUFFIX (A1/A1b/A3/A9b),
// dropping the echo from prevWindow (A4/A5/A6b), or never seeing it (A4) brought
// the same false-fail / silent-truncation back. Adapted from the reviewer's
// /tmp/pr2-attacks-v4.mjs (each fails on 480f78e, passes after). Governing rule:
// rendering too much is acceptable; losing turn content / falsely failing is not.
// ---------------------------------------------------------------------------

const suffixBaseline = () => [...Array.from({ length: 98 }, (_, i) => msg("assistant", `history ${i}`)), tool("bash"), tool("read")];
const prefixBaseline = () => [tool("bash"), tool("read"), ...Array.from({ length: 98 }, (_, i) => msg("assistant", `history ${i}`))];

test("A1: R7c mirror — colliding pair is the baseline SUFFIX; a >100 burst keeps ALL turn text", async () => {
  const turnWin = [...Array.from({ length: 97 }, (_, i) => msg("assistant", `turn text ${i}`)), tool("bash"), tool("read"), msg("assistant", "final answer")];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: [...suffixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: turnWin, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst", "no continuation proof → the colliding suffix pair is not a history boundary");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /turn text 0/, "the 97 unique turn messages are not truncated");
  assert.match(finals[0].text, /turn text 96/);
  assert.match(finals[0].text, /early turn/);
  assert.match(finals[0].text, /final answer/);
  assert.ok(!finals[0].text.includes("history"), "no baseline replay");
});

test("A1b: R7 mirror — colliding baseline-SUFFIX pair at the window END is not a false failure", async () => {
  const turnWin = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turn text ${i}`)), tool("bash"), tool("read")];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: [...suffixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: turnWin, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green", "wait said done/success; the turn is healthy");
  assert.match(finals[0].text, /turn text 0/);
  assert.match(finals[0].text, /early turn/);
});

test("A3: NEW turn messages before a colliding baseline-suffix pair are not a 'summary prefix'", async () => {
  const turnWin = [msg("assistant", "NEW TEXT A"), msg("assistant", "NEW TEXT B"), tool("bash"), tool("read"), ...Array.from({ length: 96 }, (_, i) => msg("assistant", `turn text ${i}`))];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: [...suffixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: turnWin, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /NEW TEXT A/, "provably-new turn text is not sliced off as a summary");
  assert.match(finals[0].text, /NEW TEXT B/);
  assert.match(finals[0].text, /turn text 0/);
});

test("A4: first-poll burst (echo never seen) — a colliding pair at the window end is not front history", async () => {
  const turnWin = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turn text ${i}`)), tool("bash"), tool("read")];
  const { router, events, logs } = streamSetup({
    reads: [{ entries: prefixBaseline(), state: "done" }, { entries: turnWin, state: "done" }],
    readsDone: 2,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst", "pre-turn history is front-anchored only, not longest-anywhere");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.ok(!/重写/.test(finals[0].text), "no false rewrite failure");
  assert.match(finals[0].text, /turn text 0/);
});

test("A4c: first-poll burst, R7c shape — no truncation when the echo was never seen", async () => {
  const turnWin = [...Array.from({ length: 97 }, (_, i) => msg("assistant", `turn text ${i}`)), tool("bash"), tool("read"), msg("assistant", "final answer")];
  const { router, events, logs } = streamSetup({
    reads: [{ entries: prefixBaseline(), state: "done" }, { entries: turnWin, state: "done" }],
    readsDone: 2,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /turn text 0/);
  assert.match(finals[0].text, /final answer/);
});

test("A5: consecutive >100 bursts — turn-started is sticky, the echo-less prevWindow does not re-enter pre-turn", async () => {
  const burstA = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turnA ${i}`)), tool("bash"), tool("read")];
  const burstB = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turnB ${i}`)), tool("bash"), tool("read")];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: prefixBaseline(), state: "done" },
      { entries: [...prefixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: burstA, state: "working" },
      { entries: burstB, state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realigns = logs.filter((e) => e.event === "bridge.session_realigned");
  assert.deepEqual(realigns.map((r) => r.anchor), ["burst", "burst"], "both bursts accept-all; no pre-turn history guess");
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /turnA 0/);
  assert.match(finals[0].text, /turnB 0/);
  assert.match(finals[0].text, /early turn/);
});

test("A5c: consecutive bursts, second ends pair+answer — no truncation one poll later", async () => {
  const burstA = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turnA ${i}`)), tool("bash"), tool("read")];
  const burstB = [...Array.from({ length: 97 }, (_, i) => msg("assistant", `turnB ${i}`)), tool("bash"), tool("read"), msg("assistant", "final answer")];
  const { router, events } = streamSetup({
    reads: [
      { entries: prefixBaseline(), state: "done" },
      { entries: [...prefixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: burstA, state: "working" },
      { entries: burstB, state: "done" },
    ],
    readsDone: 4,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /turnA 0/, "earlier burst text survives");
  assert.match(finals[0].text, /early turn/);
  assert.match(finals[0].text, /turnB 0/);
  assert.match(finals[0].text, /final answer/);
});

test("A6: compaction after a burst — already-rendered turn text is not replaced away (over-render is OK)", async () => {
  const burstA = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turnA ${i}`)), tool("bash"), tool("read")];
  const compacted = [msg("assistant", "[compacted summary]"), msg("assistant", "history 96"), msg("assistant", "history 97"), tool("bash"), tool("read"), msg("assistant", "turnB 0"), tool("bash"), tool("read"), msg("assistant", "fresh answer")];
  const { router, events } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: [...suffixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: burstA, state: "working" },
      { entries: compacted, state: "working" },
      { entries: [...compacted, msg("assistant", "final answer")], state: "done" },
    ],
    readsDone: 5,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green", "no false failure");
  assert.match(finals[0].text, /early turn/, "rendered turn text is not truncated");
  assert.match(finals[0].text, /turnA 0/);
  assert.match(finals[0].text, /turnB 0/);
  assert.match(finals[0].text, /fresh answer/);
  assert.match(finals[0].text, /final answer/);
  // No continuation proof → burst keeps everything; the re-appearing history /
  // summary may over-render (acceptable, R8-class) but turn content is never lost.
});

test("A6b: compaction after a CLEAN burst — sticky turn-started prevents the pre-turn replace", async () => {
  const burstA = [...Array.from({ length: 99 }, (_, i) => msg("assistant", `turnA ${i}`)), msg("assistant", "turnA end")];
  const compacted = [msg("assistant", "[compacted summary]"), msg("assistant", "history 96"), msg("assistant", "history 97"), tool("bash"), tool("read"), msg("assistant", "turnB 0"), tool("bash"), tool("read"), msg("assistant", "fresh answer")];
  const { router, events } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: [...suffixBaseline(), ECHO, msg("assistant", "early turn")], state: "working" },
      { entries: burstA, state: "working" },
      { entries: compacted, state: "working" },
      { entries: [...compacted, msg("assistant", "final answer")], state: "done" },
    ],
    readsDone: 5,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /early turn/, "the pre-turn longest-run replace must not fire once the turn started");
  assert.match(finals[0].text, /turnA 0/);
  assert.match(finals[0].text, /turnB 0/);
  assert.match(finals[0].text, /fresh answer/);
});

// ---------------------------------------------------------------------------
// Review v5: two narrow content-safety cases (both pre-existing). N1 — the
// continuation proof must not be satisfied by a LONE colliding tool-name key.
// N3 — the pre-turn branch needs the same empty-tail guard as the started
// branch (and no summary-prefix allowance), so a healthy first-poll >100 burst
// ending on a baseline-suffix pair is not falsely failed. Adapted from the
// reviewer's /tmp/pr2-newcases-v5.mjs (each fails on 6a2f059, passes after).
// ---------------------------------------------------------------------------

test("N1: a lone tool-name collision is not continuation proof — new turn text is not truncated", async () => {
  // Rendered turn tail ends with tool bash; the burst window has [bash,read] as
  // a baseline SUFFIX behind NEW A/NEW B, then a leading bash that collides with
  // the rendered bash. A single tool-key overlap must NOT fake a history boundary.
  const turnWin = [msg("assistant", "NEW TEXT A"), msg("assistant", "NEW TEXT B"), tool("bash"), tool("read"), tool("bash"), ...Array.from({ length: 95 }, (_, i) => msg("assistant", `turn text ${i}`))];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: [...suffixBaseline(), ECHO, msg("assistant", "early turn"), tool("bash", "running")], state: "working" },
      { entries: turnWin, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst", "a lone bash tool-key overlap is not positive continuation proof");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green");
  assert.match(finals[0].text, /NEW TEXT A/, "provably-new turn text is not silently dropped");
  assert.match(finals[0].text, /NEW TEXT B/);
  assert.match(finals[0].text, /turn text 0/);
  assert.match(finals[0].text, /early turn/);
});

test("N3: a healthy first-poll >100 burst ending on a baseline-suffix pair is not falsely failed", async () => {
  // Echo never seen, nothing rendered (pre-turn). The first window is a >100
  // burst whose END is the colliding baseline-suffix pair; the pre-turn branch
  // must not classify it as front history with an empty tail (false red).
  const burstA = [...Array.from({ length: 98 }, (_, i) => msg("assistant", `turnA ${i}`)), tool("bash"), tool("read")];
  const burstB = [tool("bash"), tool("read"), ...Array.from({ length: 98 }, (_, i) => msg("assistant", `turnB ${i}`))];
  const { router, events, logs } = streamSetup({
    reads: [
      { entries: suffixBaseline(), state: "done" },
      { entries: burstA, state: "working" },
      { entries: burstB, state: "done" },
    ],
    readsDone: 3,
    bindings: { [KEY]: { sessionId: SID, boundAt: 1 } },
  });
  await router.route(payload());
  const realign = logs.find((e) => e.event === "bridge.session_realigned");
  assert.equal(realign.anchor, "burst", "the pre-turn empty-tail guard keeps the provably-fresh burst");
  assert.equal(realign.accepted, 100);
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].status, "green", "wait said done/success; no false failure");
  assert.match(finals[0].text, /turnA 0/);
  assert.match(finals[0].text, /turnB 0/);
  assert.match(finals[0].text, /turnB 97/);
});

// ---------------------------------------------------------------------------
// The footer's CURRENT CONTEXT: 上下文 tokens + bare title + model, read once
// from the bound chat's pi session file at finalize (no usage in agent read).
// ---------------------------------------------------------------------------

const CTX_T0 = Date.parse("2026-12-11T08:00:00.000Z");
const ctxIso = (ms) => new Date(ms).toISOString();
const ctxLine = (obj) => JSON.stringify(obj) + "\n";
const ctxHead = (name) =>
  ctxLine({ type: "session", version: 3, id: "s", timestamp: ctxIso(CTX_T0), cwd: "/bot" }) +
  ctxLine({ type: "session_info", timestamp: ctxIso(CTX_T0 + 10), name });
const ctxUsage = (ts, usage, model) =>
  ctxLine({ type: "message", timestamp: ctxIso(ts), message: { role: "assistant", ...(model ? { model } : {}), usage, content: [{ type: "text", text: "x" }] } });
const ctxModelChange = (ts, modelId) => ctxLine({ type: "model_change", timestamp: ctxIso(ts), provider: "devpilot", modelId });

function ctxFs(files) {
  return {
    list: async () => [...files.entries()].map(([name, f]) => ({ name, mtimeMs: f.mtimeMs, size: Buffer.byteLength(f.content) })),
    read: async (path, start, length) => {
      const f = files.get(path.split("/").pop());
      if (!f) throw new Error(`ENOENT: ${path}`);
      return Buffer.from(f.content).subarray(start, start + length);
    },
  };
}

const ctxReads = [
  { entries: HISTORY, state: "done" },
  { entries: [...HISTORY, TURN_ECHO, msg("assistant", "new answer")], state: "done" },
];

function ctxSetup({ files, bindings, routerOverrides = {} }) {
  return setup({
    reads: ctxReads,
    waits: DONE_WAITS,
    bindings,
    routerOverrides: { sessionsDir: "/sessions", now: () => CTX_T0, ...routerOverrides, ...(files ? { fs: ctxFs(files) } : {}) },
  });
}

test("footer reports the current context: 上下文 + bare title + model from the session file", async () => {
  const files = new Map([
    ["home.jsonl", {
      content:
        ctxHead("Home") +
        ctxModelChange(CTX_T0 + 100, "deepseek-v4-1-flash") +
        ctxUsage(CTX_T0 + 3000, { input: 938, output: 938, cacheRead: 251_724, cacheWrite: 0, totalTokens: 253_600 }, "deepseek-v4-1-flash"),
      mtimeMs: CTX_T0 + 4000,
    }],
  ]);
  const { router, events, logs } = ctxSetup({ files, bindings: { [KEY]: { sessionId: SID, title: "Home", boundAt: 1 } } });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  const footer = finals[0].card.body.elements.at(-1);
  assert.equal(footer.text_size, "notation");
  assert.equal(footer.content, "<font color='grey'>用时 0.0s · 上下文 253.6k · Home · deepseek-v4-1-flash</font>");
  assert.equal(logs.filter((l) => l.event === "bridge.context_usage_unavailable").length, 0);
});

test("no resolvable session file: no 上下文 item, no crash, one unavailable log", async () => {
  const files = new Map([["other.jsonl", { content: ctxHead("Another chat"), mtimeMs: CTX_T0 + 4000 }]]);
  const { router, events, logs } = ctxSetup({ files, bindings: { [KEY]: { sessionId: SID, title: "Home", boundAt: 1 } } });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1, "the turn still finalizes");
  assert.equal(finals[0].status, "green");
  const footer = finals[0].card.body.elements.at(-1).content;
  assert.doesNotMatch(footer, /上下文/);
  assert.match(footer, / · Home<\/font>/, "the title survives; no model guess without a file");
  const unavailable = logs.filter((l) => l.event === "bridge.context_usage_unavailable");
  assert.equal(unavailable.length, 1);
  assert.match(unavailable[0].reason, /no session file named/);
});

test("ambiguous session match (two files share the title): 上下文 omitted, logged", async () => {
  const files = new Map([
    ["a.jsonl", { content: ctxHead("Home") + ctxUsage(CTX_T0 + 3000, { totalTokens: 1000 }), mtimeMs: CTX_T0 + 4000 }],
    ["b.jsonl", { content: ctxHead("Home") + ctxUsage(CTX_T0 + 3500, { totalTokens: 2000 }), mtimeMs: CTX_T0 + 5000 }],
  ]);
  const { router, events, logs } = ctxSetup({ files, bindings: { [KEY]: { sessionId: SID, title: "Home", boundAt: 1 } } });
  await router.route(payload());
  const footer = events.filter((e) => e.type === "final")[0].card.body.elements.at(-1).content;
  assert.doesNotMatch(footer, /上下文/);
  const unavailable = logs.filter((l) => l.event === "bridge.context_usage_unavailable");
  assert.equal(unavailable.length, 1);
  assert.match(unavailable[0].reason, /ambiguous/);
});

test("the live Home case: THREE same-title files, one fresh → the footer reports that file's usage", async () => {
  // Rotated chats leave namesake "Home" files; only the live turn's file has
  // fresh usage. Freshness must win over the ambiguity check (and over mtime).
  const files = new Map([
    ["stale-newest.jsonl", { content: ctxHead("Home") + ctxUsage(CTX_T0 - 60_000, { totalTokens: 999_000 }), mtimeMs: CTX_T0 + 9000 }],
    ["stale-older.jsonl", { content: ctxHead("Home") + ctxUsage(CTX_T0 - 120_000, { totalTokens: 500_000 }), mtimeMs: CTX_T0 + 5000 }],
    ["live.jsonl", {
      content: ctxHead("Home") + ctxModelChange(CTX_T0 + 100, "deepseek-v4-1-flash") + ctxUsage(CTX_T0 + 3000, { totalTokens: 253_600 }, "deepseek-v4-1-flash"),
      mtimeMs: CTX_T0 + 4000,
    }],
  ]);
  const { router, events, logs } = ctxSetup({ files, bindings: { [KEY]: { sessionId: SID, title: "Home", boundAt: 1 } } });
  await router.route(payload());
  const footer = events.filter((e) => e.type === "final")[0].card.body.elements.at(-1).content;
  assert.equal(footer, "<font color='grey'>用时 0.0s · 上下文 253.6k · Home · deepseek-v4-1-flash</font>");
  assert.equal(logs.filter((l) => l.event === "bridge.context_usage_unavailable").length, 0);
});

test("newest usage older than the turn: 上下文 omitted, logged (never a stale number)", async () => {
  const files = new Map([
    ["home.jsonl", { content: ctxHead("Home") + ctxUsage(CTX_T0 - 60_000, { totalTokens: 500_000 }), mtimeMs: CTX_T0 + 4000 }],
  ]);
  const { router, events, logs } = ctxSetup({ files, bindings: { [KEY]: { sessionId: SID, title: "Home", boundAt: 1 } } });
  await router.route(payload());
  const footer = events.filter((e) => e.type === "final")[0].card.body.elements.at(-1).content;
  assert.doesNotMatch(footer, /上下文/);
  const unavailable = logs.filter((l) => l.event === "bridge.context_usage_unavailable");
  assert.equal(unavailable.length, 1);
  assert.match(unavailable[0].reason, /older than the turn/);
});

test("model fallback: a resolved file without model_change uses the configured preset model", async () => {
  const files = new Map([
    ["home.jsonl", { content: ctxHead("Home") + ctxUsage(CTX_T0 + 3000, { totalTokens: 812 }), mtimeMs: CTX_T0 + 4000 }],
  ]);
  const { router, events } = ctxSetup({
    files,
    bindings: { [KEY]: { sessionId: SID, title: "Home", boundAt: 1 } },
    routerOverrides: { modelFallback: "preset-model" },
  });
  await router.route(payload());
  const footer = events.filter((e) => e.type === "final")[0].card.body.elements.at(-1).content;
  assert.equal(footer, "<font color='grey'>用时 0.0s · 上下文 812 · Home · preset-model</font>");
});

test("a very long bound title + a huge answer still respect the card byte budget", async () => {
  // 1500 chars: fits the 16KB session_info head window, far past the footer cap.
  const longTitle = "长标题".repeat(500);
  const longAnswer = "A".repeat(40_000);
  const files = new Map([
    ["home.jsonl", { content: ctxHead(longTitle) + ctxUsage(CTX_T0 + 3000, { totalTokens: 1_200_000 }), mtimeMs: CTX_T0 + 4000 }],
  ]);
  const { router, events } = setup({
    reads: [
      { entries: HISTORY, state: "done" },
      { entries: [...HISTORY, TURN_ECHO, msg("assistant", longAnswer)], state: "done" },
    ],
    waits: DONE_WAITS,
    bindings: { [KEY]: { sessionId: SID, title: longTitle, boundAt: 1 } },
    routerOverrides: { sessionsDir: "/sessions", fs: ctxFs(files), now: () => CTX_T0 },
  });
  await router.route(payload());
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals.length, 1);
  const bytes = Buffer.byteLength(JSON.stringify(finals[0].card), "utf8");
  assert.ok(bytes <= CARD_MAX_BYTES, `final card ${bytes}B > ${CARD_MAX_BYTES}B`);
  const footer = finals[0].card.body.elements.at(-1).content;
  assert.match(footer, /上下文 1\.2M/, "the usage item survives the long title");
  assert.ok(!footer.includes("\n"), "the footer stays one line");
});
