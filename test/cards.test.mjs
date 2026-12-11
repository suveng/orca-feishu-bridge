/**
 * CardKit streaming, both halves:
 *  - CardService: what it asks Feishu to do (create entity -> reply -> stream
 *    into element `content` -> close streaming -> full repaint), and the stop
 *    button callback, which repaints the card and logs the thread it belongs to.
 *  - The HTTP endpoints, with the same bearer auth as /reply.
 * No Feishu app: the CardKit API is injected, so this proves the contract.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CardNotFoundError, CardService, SHUTDOWN_INTERRUPT_ANSWER } from "../src/card-kit.ts";
import { STOP_ACTION } from "../src/card.ts";
import { startReplyServer } from "../src/server.ts";

function fakeApi() {
  const calls = [];
  return {
    calls,
    api: {
      createCard: async (card) => {
        calls.push({ op: "createCard", card });
        return { card_id: "card-1", code: 0 };
      },
      replyCard: async (replyToMessageId, cardId) => {
        calls.push({ op: "replyCard", replyToMessageId, cardId });
        return { message_id: "om_out", code: 0 };
      },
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

function service(options = {}) {
  const { calls, api } = fakeApi();
  const logs = [];
  const cards = new CardService({
    api,
    log: (event, data) => logs.push({ event, ...data }),
    rootIdFor: (replyToMessageId) => (replyToMessageId === "om_in" ? "om_root" : undefined),
    ...options,
  });
  return { cards, calls, logs, api };
}

test("create: card entity first, then an interactive reply in the thread", async () => {
  const { cards, calls, logs } = service();
  const state = await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });

  assert.equal(state.cardId, "card-1");
  assert.equal(state.messageId, "om_out");
  assert.equal(state.rootId, "om_root", "root id comes from the forwarded mention");
  assert.deepEqual(
    calls.map((call) => call.op),
    ["createCard", "replyCard"],
  );
  assert.equal(calls[1].replyToMessageId, "om_in");
  assert.equal(calls[1].cardId, "card-1");

  const card = calls[0].card;
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.streaming_mode, true);
  assert.equal(card.header.title.content, "回复中");
  const [body, stop] = card.body.elements;
  // The streaming API writes into this element id; it must exist from the start.
  assert.equal(body.element_id, "content");
  assert.equal(stop.value.action, STOP_ACTION);
  assert.equal(stop.value.reply_to_message_id, "om_in");
  assert.equal(stop.value.root_id, "om_root", "the stop log can name the thread");
  assert.ok(logs.some((entry) => entry.event === "card.created" && entry.rootId === "om_root"));
});

test("update streams the full text into element content and skips duplicates", async () => {
  const { cards, calls } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  const first = await cards.update("card-1", "正在检查…");
  assert.equal(first.pushed, true);
  const content = calls.find((call) => call.op === "putContent");
  assert.equal(content.cardId, "card-1");
  assert.equal(content.elementId, "content");
  assert.equal(content.content, "正在检查…");
  assert.equal(content.uuid, `card-1_${content.sequence}`);

  const again = await cards.update("card-1", "正在检查…");
  assert.equal(again.pushed, false);
  assert.equal(calls.filter((call) => call.op === "putContent").length, 1);

  await cards.update("card-1", "正在检查…\n已找到 3 个文件");
  const contents = calls.filter((call) => call.op === "putContent");
  assert.equal(contents.length, 2);
  assert.ok(contents[1].sequence > contents[0].sequence, "sequence must increase");
});

test("update: the first frame always sends; identical repaints cost no call, no sequence bump, no log spam", async () => {
  const { cards, calls, logs } = service();
  const state = await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });

  // The very first update sends, even on a fresh card.
  const first = await cards.update("card-1", "第一帧");
  assert.equal(first.pushed, true);
  assert.equal(calls.filter((c) => c.op === "putContent").length, 1);
  const seqAfterFirst = state.sequence;

  // Identical repaints (what both pushRender loops produce on an unchanged
  // turn) are silent no-ops: no putContent, no sequence bump, no card.updated.
  for (let i = 0; i < 4; i += 1) {
    const again = await cards.update("card-1", "第一帧", "mirror");
    assert.equal(again.pushed, false);
  }
  assert.equal(calls.filter((c) => c.op === "putContent").length, 1, "identical frames never re-send");
  assert.equal(state.sequence, seqAfterFirst, "a skipped repaint must not consume a sequence number");
  assert.equal(logs.filter((l) => l.event === "card.updated").length, 1, "no card.updated spam for identical frames");

  // One character different is a real change: it sends, with the next sequence.
  const changed = await cards.update("card-1", "第一帧!");
  assert.equal(changed.pushed, true);
  const contents = calls.filter((c) => c.op === "putContent");
  assert.equal(contents.length, 2);
  assert.equal(contents[1].content, "第一帧!");
  assert.equal(contents[1].sequence, seqAfterFirst, "the skipped repaints left the sequence untouched");
});

test("update: whitespace-only differences are sanitized away before the dedupe", async () => {
  const { cards, calls } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.update("card-1", "答案全文");
  // Trailing/leading whitespace never reaches Feishu (sanitize + trim), so it
  // must not produce a new update either.
  for (const variant of ["答案全文  ", "答案全文\n\t ", "  答案全文", "\n答案全文\n"]) {
    const again = await cards.update("card-1", variant);
    assert.equal(again.pushed, false, `whitespace-only variant must be a no-op: ${JSON.stringify(variant)}`);
  }
  assert.equal(calls.filter((c) => c.op === "putContent").length, 1);
  // A real change after the whitespace variants still sends (no drift).
  const changed = await cards.update("card-1", "答案全文。");
  assert.equal(changed.pushed, true);
  assert.equal(calls.filter((c) => c.op === "putContent").length, 2);
});

test("update: concurrent identical updates send once (the dedupe spans the in-flight await)", async () => {
  // lastSent is committed only after putContent resolves; two overlapping
  // identical posts (e.g. a duplicated HTTP /card/update) must not both send.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const contents = [];
  const { cards } = service({
    api: {
      createCard: async () => ({ card_id: "card-1", code: 0 }),
      replyCard: async () => ({ message_id: "om_out", code: 0 }),
      putContent: async (cardId, elementId, content, sequence) => {
        contents.push({ content, sequence });
        await gate;
        return { code: 0 };
      },
      putSettings: async () => ({ code: 0 }),
      putCard: async () => ({ code: 0 }),
    },
  });
  const state = await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  const seqBefore = state.sequence;
  const p1 = cards.update("card-1", "同一帧");
  const p2 = cards.update("card-1", "同一帧");
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual([r1.pushed, r2.pushed], [true, false]);
  assert.equal(contents.length, 1, "an identical frame in flight is not re-sent");
  assert.equal(state.sequence, seqBefore + 1, "only one sequence number was consumed");
});

test("update: a failed push clears the in-flight guard so the identical retry re-sends", async () => {
  let attempts = 0;
  const { cards } = service({
    api: {
      createCard: async () => ({ card_id: "card-1", code: 0 }),
      replyCard: async () => ({ message_id: "om_out", code: 0 }),
      putContent: async () => {
        attempts += 1;
        return attempts === 1 ? { code: 200570, msg: "transient" } : { code: 0 };
      },
      putSettings: async () => ({ code: 0 }),
      putCard: async () => ({ code: 0 }),
    },
  });
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await assert.rejects(() => cards.update("card-1", "同一帧"), /content update failed/);
  // The body never landed: the next identical update must send it, not skip.
  const retry = await cards.update("card-1", "同一帧");
  assert.equal(retry.pushed, true);
  assert.equal(attempts, 2);
});

test("final: push last text, close streaming, repaint header, no stop button", async () => {
  const { cards, calls } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.update("card-1", "一半");
  const state = await cards.final("card-1", "答案全文", "done");

  assert.equal(state.status, "done");
  const ops = calls.map((call) => call.op);
  assert.deepEqual(ops.slice(-3), ["putContent", "putSettings", "putCard"]);
  const settings = calls.find((call) => call.op === "putSettings");
  assert.equal(settings.settings.config.streaming_mode, false);
  assert.equal(settings.settings.config.summary.content, "答案全文");

  const full = calls.find((call) => call.op === "putCard");
  assert.equal(full.card.header.title.content, "回复");
  assert.equal(full.card.header.template, "green");
  assert.equal(full.card.config.streaming_mode, false);
  assert.ok(!JSON.stringify(full.card).includes(STOP_ACTION), "final card keeps no callback");

  await assert.rejects(() => cards.update("card-1", "late"), /is done/);
});

test("final(failed) and final(stopped) repaint with their own header", async () => {
  const first = service();
  await first.cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  const failed = await first.cards.final("card-1", "boom", "failed");
  assert.equal(failed.status, "failed");
  const failedCard = first.calls.find((call) => call.op === "putCard").card;
  assert.equal(failedCard.header.title.content, "出错了");
  assert.equal(failedCard.header.template, "red");

  const second = service();
  await second.cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  const stopped = await second.cards.final("card-1", "已中止", "stopped");
  assert.equal(stopped.status, "stopped");
  assert.equal(second.calls.find((call) => call.op === "putCard").card.header.title.content, "已停止");
  assert.equal(second.calls.find((call) => call.op === "putCard").card.header.template, "grey");
});

test("unknown card ids are rejected instead of silently ignored", async () => {
  const { cards } = service();
  await assert.rejects(() => cards.update("nope", "x"), CardNotFoundError);
  await assert.rejects(() => cards.final("nope", "x", "done"), CardNotFoundError);
  await assert.rejects(() => cards.finalStructured("nope", { status: "done", answer: "x" }), CardNotFoundError);
});

// ---------------------------------------------------------------------------
// finalStructured: the style-A final repaint both bridge reply paths use
// ---------------------------------------------------------------------------

test("finalStructured: closes streaming, repaints style A, keeps the answer as fullText", async () => {
  const { cards, calls, logs } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.update("card-1", "🔧 bash: ls\n\n---\n\n一半", "mirror");
  const state = await cards.finalStructured("card-1", {
    status: "done",
    botName: "gh",
    elapsedMs: 12_400,
    steps: [{ name: "bash", hint: "ls" }],
    answer: "答案全文",
    sessionTitle: "Home",
  });

  assert.equal(state.status, "done");
  assert.equal(state.fullText, "答案全文");
  const ops = calls.map((call) => call.op);
  assert.deepEqual(ops.slice(-3), ["putContent", "putSettings", "putCard"]);
  const settings = calls.find((call) => call.op === "putSettings");
  assert.equal(settings.settings.config.streaming_mode, false);

  const full = calls.find((call) => call.op === "putCard").card;
  assert.equal(full.header.template, "green");
  assert.equal(full.header.title.content, "gh · 完成 · 12.4s · 1 步");
  const panel = full.body.elements.find((e) => e.tag === "collapsible_panel");
  assert.equal(panel.expanded, false);
  assert.equal(panel.elements[0].content, "🔧 bash: ls");
  const answer = full.body.elements.find((e) => e.tag === "markdown" && !e.text_size);
  assert.equal(answer.content, "答案全文");
  assert.match(full.body.elements.at(-1).content, /用时 12\.4s · 会话 Home/);
  assert.ok(!JSON.stringify(full).includes(STOP_ACTION), "final card keeps no callback");
  assert.ok(logs.some((entry) => entry.event === "card.final" && entry.status === "done"));

  await assert.rejects(() => cards.update("card-1", "late"), /is done/);
});

test("finalStructured(failed/stopped) carry their header colour and title", async () => {
  const first = service();
  await first.cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await first.cards.finalStructured("card-1", { status: "failed", botName: "gh", reason: "model refused", answer: "**Run failed**: model refused" });
  const failedCard = first.calls.find((call) => call.op === "putCard").card;
  assert.equal(failedCard.header.template, "red");
  assert.equal(failedCard.header.title.content, "gh · 失败 · model refused");

  const second = service();
  await second.cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await second.cards.finalStructured("card-1", { status: "stopped", botName: "gh", answer: "partial" });
  const stoppedCard = second.calls.find((call) => call.op === "putCard").card;
  assert.equal(stoppedCard.header.template, "grey");
  assert.equal(stoppedCard.header.title.content, "gh · 已停止");
});

test("stop button with a live turn context repaints style A with the real steps/answer", async () => {
  const { cards } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  cards.setTurnContext("card-1", () => ({
    botName: "gh",
    elapsedMs: 5_000,
    steps: [{ name: "bash", hint: "ls" }],
    answer: "partial answer",
    sessionTitle: "Home",
  }));
  const result = await cards.handleStop({ action: STOP_ACTION, reply_to_message_id: "om_in", card_id: "card-1" });
  assert.ok(result);
  assert.equal(result.state.status, "stopped");
  assert.equal(result.card.header.template, "grey");
  assert.equal(result.card.header.title.content, "gh · 已停止");
  const panel = result.card.body.elements.find((e) => e.tag === "collapsible_panel");
  assert.equal(panel.expanded, false);
  assert.equal(panel.elements[0].content, "🔧 bash: ls");
  const answer = result.card.body.elements.find((e) => e.tag === "markdown" && !e.text_size);
  assert.equal(answer.content, "partial answer");
});

test("releaseMirror clears the turn context: a later stop falls back to the text-only repaint", async () => {
  const { cards } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  cards.claimMirror("card-1");
  cards.setTurnContext("card-1", () => ({ botName: "gh", steps: [{ name: "bash", hint: "ls" }], answer: "x" }));
  cards.releaseMirror("card-1");
  const result = await cards.handleStop({ action: STOP_ACTION, reply_to_message_id: "om_in", card_id: "card-1" });
  assert.ok(result);
  assert.equal(result.card.header.title.content, "已停止", "the old text-only header");
  assert.equal(result.card.body.elements[0].tag, "markdown");
});

test("stop button: repaints as stopped, logs root_id, and says the run keeps going", async () => {
  const { cards, calls, logs } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.update("card-1", "还在跑");

  const result = await cards.handleStop(
    { action: STOP_ACTION, reply_to_message_id: "om_in", root_id: "om_root" },
    "ou_operator",
  );
  assert.ok(result, "a stop press on a live card returns the repainted card");
  const request = logs.find((entry) => entry.event === "bridge.stop_requested");
  assert.equal(request.rootId, "om_root");
  assert.equal(request.replyToMessageId, "om_in");
  assert.equal(request.chatId, "oc_1");
  assert.equal(request.operator, "ou_operator");
  assert.match(request.note, /no run id/);
  assert.equal(result.state.status, "stopped");
  assert.equal(result.card.header.title.content, "已停止");
  assert.equal(calls.find((call) => call.op === "putCard").card.header.template, "grey");
});

test("stop on a card that already ended only logs, and a non-stop value is ignored", async () => {
  const { cards, logs } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.final("card-1", "done already", "done");
  const before = logs.filter((entry) => entry.event === "card.final").length;

  const result = await cards.handleStop({ action: STOP_ACTION, reply_to_message_id: "om_in" });
  assert.ok(result);
  assert.equal(result.state.status, "done", "a finished card is not rewritten as stopped");
  assert.equal(logs.filter((entry) => entry.event === "card.final").length, before, "no extra final call");

  assert.equal(await cards.handleStop({ action: "something_else" }), undefined);
  assert.equal(await cards.handleStop(null), undefined);
});

test("stop on an unknown message logs bridge.stop_unknown_card", async () => {
  const { cards, logs } = service();
  const result = await cards.handleStop({ action: STOP_ACTION, reply_to_message_id: "om_gone", root_id: "om_root" });
  assert.equal(result, undefined);
  const unknown = logs.find((entry) => entry.event === "bridge.stop_unknown_card");
  assert.equal(unknown.replyToMessageId, "om_gone");
  assert.equal(unknown.rootId, "om_root");
});

// ------------------------------------------------- shutdown card finalization

/** Like service(), but createCard hands out the given ids in order. */
function multiService(ids) {
  const { calls, api } = fakeApi();
  let n = 0;
  api.createCard = async (card) => {
    calls.push({ op: "createCard", card });
    return { card_id: ids[n++] ?? `card-${n}`, code: 0 };
  };
  const logs = [];
  const cards = new CardService({ api, log: (event, data) => logs.push({ event, ...data }) });
  return { cards, calls, logs, api };
}

test("shutdown registry tracks live ownership and clears on release/finish", async () => {
  const { cards, calls, logs } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  assert.equal(cards.captureShutdownCards(), 0, "a card nobody streams into is not captured");

  cards.claimMirror("card-1");
  cards.setTurnContext("card-1", () => ({ answer: "x" }));
  assert.equal(cards.captureShutdownCards(), 1, "a live turn card is captured");

  cards.releaseMirror("card-1");
  assert.equal(cards.captureShutdownCards(), 0, "a released card is not captured");
  await cards.finalizeShutdownCards();
  assert.ok(!calls.some((call) => call.op === "putCard"), "nothing repainted");
  assert.ok(!logs.some((entry) => entry.event.startsWith("bridge.shutdown_card")));

  // A normal finish also clears it: finish first, then shut down.
  cards.claimMirror("card-1");
  cards.setTurnContext("card-1", () => ({ answer: "x" }));
  await cards.finalStructured("card-1", { status: "done", answer: "real answer" });
  assert.equal(cards.captureShutdownCards(), 0, "a finished card is not captured");
});

test("a card finished between capture and finalize is not repainted", async () => {
  const { cards, calls, logs } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  cards.claimMirror("card-1");
  cards.setTurnContext("card-1", () => ({ answer: "x" }));
  assert.equal(cards.captureShutdownCards(), 1);
  // The normal turn end wins the race before the finalizer runs.
  await cards.finalStructured("card-1", { status: "done", answer: "real answer" });
  const repaints = calls.filter((call) => call.op === "putCard").length;
  await cards.finalizeShutdownCards();
  assert.equal(calls.filter((call) => call.op === "putCard").length, repaints, "no extra repaint");
  assert.ok(!logs.some((entry) => entry.event.startsWith("bridge.shutdown_card")));
});

test("shutdown repaints one active turn card as stopped with the interruption text", async () => {
  const { cards, calls, logs } = service();
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.update("card-1", "🔧 bash: ls\n\n---\n\npartial", "mirror");
  cards.claimMirror("card-1");
  cards.setTurnContext("card-1", () => ({
    botName: "gh",
    elapsedMs: 5_000,
    steps: [{ name: "bash", hint: "ls" }],
    maxSteps: 12,
    answer: "partial",
    sessionTitle: "Home",
  }));
  assert.equal(cards.captureShutdownCards(), 1);
  // RunMirror.stop()/releaseMirror runs before the finalizer: the captured
  // provider must still render the turn's real steps.
  cards.releaseMirror("card-1");
  await cards.finalizeShutdownCards();

  assert.equal(cards.get("card-1").status, "stopped");
  const settings = calls.filter((call) => call.op === "putSettings").at(-1);
  assert.equal(settings.settings.config.streaming_mode, false, "streaming closed");
  const full = calls.filter((call) => call.op === "putCard").at(-1).card;
  assert.equal(full.header.template, "grey");
  assert.equal(full.header.title.content, "gh · 已停止");
  const panel = full.body.elements.find((e) => e.tag === "collapsible_panel");
  assert.equal(panel.expanded, false);
  assert.equal(panel.elements[0].content, "🔧 bash: ls", "the turn's real steps survive");
  const answer = full.body.elements.find((e) => e.tag === "markdown" && !e.text_size);
  assert.equal(answer.content, SHUTDOWN_INTERRUPT_ANSWER);
  assert.match(full.body.elements.at(-1).content, /用时 5\.0s · 会话 Home/);
  assert.ok(!JSON.stringify(full).includes(STOP_ACTION));
  const finalized = logs.filter((entry) => entry.event === "bridge.shutdown_card_finalized");
  assert.deepEqual(finalized.map((entry) => entry.cardId), ["card-1"]);
});

test("shutdown repaints two active cards, including one with bare mirror ownership", async () => {
  const { cards, calls, logs } = multiService(["card-1", "card-2"]);
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in2" });
  cards.claimMirror("card-1");
  cards.setTurnContext("card-1", () => ({ botName: "gh", steps: [{ name: "bash", hint: "ls" }], answer: "partial" }));
  cards.claimMirror("card-2"); // mirror ownership without a registered context
  assert.equal(cards.captureShutdownCards(), 2);
  await cards.finalizeShutdownCards();

  const repaints = calls.filter((call) => call.op === "putCard");
  assert.deepEqual(repaints.map((call) => call.cardId).sort(), ["card-1", "card-2"]);
  for (const call of repaints) {
    assert.equal(call.card.header.template, "grey");
    const answer = call.card.body.elements.find((e) => e.tag === "markdown" && !e.text_size);
    assert.equal(answer.content, SHUTDOWN_INTERRUPT_ANSWER);
  }
  assert.equal(cards.get("card-1").status, "stopped");
  assert.equal(cards.get("card-2").status, "stopped");
  assert.deepEqual(
    logs.filter((entry) => entry.event === "bridge.shutdown_card_finalized").map((entry) => entry.cardId).sort(),
    ["card-1", "card-2"],
  );
});

test("a shutdown repaint that throws is logged and never blocks the other cards", async () => {
  const { cards, calls, logs, api } = multiService(["card-1", "card-2"]);
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in2" });
  cards.claimMirror("card-1");
  cards.claimMirror("card-2");
  const putCard = api.putCard;
  api.putCard = async (cardId, card, sequence, uuid) => {
    if (cardId === "card-1") throw new Error("cardkit exploded");
    return putCard(cardId, card, sequence, uuid);
  };
  cards.captureShutdownCards();
  await cards.finalizeShutdownCards(); // must resolve, not reject

  const failed = logs.find((entry) => entry.event === "bridge.shutdown_card_failed");
  assert.equal(failed.cardId, "card-1");
  assert.match(failed.error, /cardkit exploded/);
  const finalized = logs.filter((entry) => entry.event === "bridge.shutdown_card_finalized");
  assert.deepEqual(finalized.map((entry) => entry.cardId), ["card-2"], "the healthy card still finalized");
  assert.equal(cards.get("card-2").status, "stopped");
  assert.ok(calls.some((call) => call.op === "putCard" && call.cardId === "card-2"));
});

test("a hung shutdown repaint hits the per-card timeout and exit stays bounded", async () => {
  const { cards, logs, api } = multiService(["card-1", "card-2"]);
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in2" });
  cards.claimMirror("card-1");
  cards.claimMirror("card-2");
  const putCard = api.putCard;
  api.putCard = (cardId, card, sequence, uuid) =>
    cardId === "card-1" ? new Promise(() => {}) : putCard(cardId, card, sequence, uuid);
  cards.captureShutdownCards();
  const startedAt = Date.now();
  await cards.finalizeShutdownCards({ perCardTimeoutMs: 50, totalBudgetMs: 500 });
  assert.ok(Date.now() - startedAt < 1_000, "the hung card cannot hold shutdown open");

  const failed = logs.find((entry) => entry.event === "bridge.shutdown_card_failed");
  assert.equal(failed.cardId, "card-1");
  assert.match(failed.error, /timed out/);
  assert.deepEqual(
    logs.filter((entry) => entry.event === "bridge.shutdown_card_finalized").map((entry) => entry.cardId),
    ["card-2"],
  );
});

test("shutdown with no active card does nothing new", async () => {
  const { cards, calls, logs } = service();
  // The common case: a card the run drives itself (no mirror/session owner).
  await cards.create({ chatId: "oc_1", replyToMessageId: "om_in" });
  assert.equal(cards.captureShutdownCards(), 0);
  await cards.finalizeShutdownCards();
  assert.deepEqual(calls.map((call) => call.op), ["createCard", "replyCard"], "no extra API calls");
  assert.ok(!logs.some((entry) => entry.event.startsWith("bridge.shutdown_card")));

  // And a process that never created a card at all.
  const empty = service();
  assert.equal(empty.cards.captureShutdownCards(), 0);
  await empty.cards.finalizeShutdownCards();
  assert.equal(empty.calls.length, 0);
});

// ---------------------------------------------------------------- endpoints

const SECRET = "test-secret-0123456789";
let server;
let baseUrl;
const cardCalls = [];
let cardFailure;

const cards = {
  create: async ({ chatId, replyToMessageId }) => {
    cardCalls.push({ op: "create", chatId, replyToMessageId });
    return { cardId: "card-1", messageId: "om_out" };
  },
  update: async (cardId, text) => {
    cardCalls.push({ op: "update", cardId, text });
    if (cardFailure) throw cardFailure;
    return { chars: text.length, pushed: true };
  },
  final: async (cardId, text, status) => {
    cardCalls.push({ op: "final", cardId, text, status });
    if (cardFailure) throw cardFailure;
    return { status };
  },
};

before(async () => {
  server = await startReplyServer({
    port: 0,
    secret: SECRET,
    cards,
    reply: async () => "om_reply",
    notify: async () => ["om_1"],
    health: () => ({ feishu_connected: true, feishu_connection_state: "connected", feishu_reconnect_attempts: 0 }),
    log: () => {},
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  await server.close();
});

function post(path, body, headers = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "authorization": `Bearer ${SECRET}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("POST /card/create needs the bearer and both ids", async () => {
  cardCalls.length = 0;
  assert.equal((await post("/card/create", { chat_id: "oc_1", reply_to_message_id: "om_1" }, { authorization: "" })).status, 401);
  const missingChat = await post("/card/create", { reply_to_message_id: "om_1" });
  assert.equal(missingChat.status, 400);
  assert.match((await missingChat.json()).error, /chat_id is required/);
  const missingReply = await post("/card/create", { chat_id: "oc_1" });
  assert.equal(missingReply.status, 400);
  assert.match((await missingReply.json()).error, /reply_to_message_id is required/);
  assert.equal(cardCalls.length, 0);
});

test("POST /card/create returns the card and message ids", async () => {
  cardCalls.length = 0;
  const res = await post("/card/create", { chat_id: " oc_1 ", reply_to_message_id: " om_1 " });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, card_id: "card-1", message_id: "om_out" });
  assert.deepEqual(cardCalls, [{ op: "create", chatId: "oc_1", replyToMessageId: "om_1" }]);
});

test("POST /card/update streams text and validates the body", async () => {
  cardCalls.length = 0;
  const ok = await post("/card/update", { card_id: "card-1", text: "正在跑" });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, card_id: "card-1", chars: 3, pushed: true });
  assert.deepEqual(cardCalls, [{ op: "update", cardId: "card-1", text: "正在跑" }]);

  cardCalls.length = 0;
  for (const body of [{}, { card_id: "card-1" }, { text: "x" }, { card_id: "card-1", text: 42 }]) {
    const res = await post("/card/update", body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(cardCalls.length, 0);
});

test("POST /card/update on an unknown card is 404, not 502", async () => {
  cardFailure = new CardNotFoundError("card_x");
  try {
    const res = await post("/card/update", { card_id: "card_x", text: "x" });
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /unknown card_id/);
  } finally {
    cardFailure = undefined;
  }
});

test("POST /card/final requires a known status", async () => {
  cardCalls.length = 0;
  for (const body of [
    { card_id: "card-1" },
    { card_id: "card-1", status: "running" },
    { card_id: "card-1", status: "OK" },
  ]) {
    const res = await post("/card/final", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, /status must be one of done, failed, stopped/);
  }
  const missingCard = await post("/card/final", { status: "done" });
  assert.equal(missingCard.status, 400);
  assert.match((await missingCard.json()).error, /card_id is required/);
  assert.equal(cardCalls.length, 0);
});

test("POST /card/final finishes with text and status", async () => {
  cardCalls.length = 0;
  const res = await post("/card/final", { card_id: "card-1", text: "最终答案", status: "stopped" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, card_id: "card-1", status: "stopped" });
  assert.deepEqual(cardCalls, [{ op: "final", cardId: "card-1", text: "最终答案", status: "stopped" }]);

  // text is optional: a final with no text keeps whatever was streamed.
  const bare = await post("/card/final", { card_id: "card-1", status: "done" });
  assert.equal(bare.status, 200);
  assert.equal(cardCalls[1].text, undefined);
});

test("a Feishu failure on the card endpoints is 502", async () => {
  cardFailure = new Error("cardkit said no");
  try {
    const update = await post("/card/update", { card_id: "card-1", text: "x" });
    assert.equal(update.status, 502);
    const final = await post("/card/final", { card_id: "card-1", status: "done" });
    assert.equal(final.status, 502);
  } finally {
    cardFailure = undefined;
  }
});

test("card endpoints reject GET and non-JSON bodies", async () => {
  assert.equal((await fetch(`${baseUrl}/card/create`)).status, 405);
  const bad = await post("/card/create", "not json");
  assert.equal(bad.status, 400);
});
