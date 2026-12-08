/**
 * P3 (item 31): scheduled tasks + model switch, mapped onto Orca automations.
 *
 * The orca CLI is the owner of every automation, so nothing here touches a real
 * Orca: `stubCli()` answers `automations list|show|edit|remove --json` in
 * memory and records the argv, which is exactly what the bridge shells out
 * with. One extra test spawns a real stub script to prove the spawn runner
 * passes argv literally (quotes/newlines in a prompt never reach a shell).
 *
 * No Feishu app either: the card is asserted as JSON, the reply calls are fakes.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  OrcaCliError,
  buildEditArgs,
  callOrca,
  createSpawnRunner,
  parseEnvelope,
  summarizeAutomation,
} from "../src/orca-cli.ts";
import {
  DEFAULT_MODEL_PRESETS,
  buildModelCard,
  buildSchedCard,
  describeSchedule,
  describeStatus,
  formatDateTime,
  isSchedActionValue,
  parseModelPresets,
  parseSchedActionValue,
} from "../src/sched-card.ts";
import { createSchedPanel, isOwner, NOT_OWNER_TEXT } from "../src/sched-panel.ts";
import {
  NOTIFY_MARKER,
  PromptMarkerMissingError,
  SCHED_NAME_PREFIX,
  applyNotifyChat,
  buildSchedPrompt,
  isSchedAutomationName,
  isValidAutomationId,
  isValidChatId,
  isValidOpenId,
  notifyChatFromPrompt,
  schedTaskName,
} from "../src/sched-prompt.ts";
import { STOP_ACTION } from "../src/card.ts";
import { loadConfig } from "../src/config.ts";

const OWNER = "ou_owner";
const OTHER = "ou_someone";
const MENTION_ID = "892781ed-1ab0-4212-be9a-77a5306cb984";
const TASK_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID_2 = "22222222-2222-4222-8222-222222222222";

// ---------------------------------------------------------------------------
// A stub `orca` CLI: same JSON envelope, same argv, no real automations
// ---------------------------------------------------------------------------

function envelopeOk(result) {
  return { code: 0, stdout: JSON.stringify({ id: "stub", ok: true, result, _meta: { runtimeId: "test" } }), stderr: "" };
}

function envelopeError(message, code = "runtime_error") {
  return { code: 1, stdout: JSON.stringify({ id: "stub", ok: false, error: { code, message } }), stderr: "" };
}

/**
 * Records every argv. `edit` really applies its flags to the in-memory record,
 * so a card rendered after a click shows what Orca would now report.
 */
function stubCli(seed = []) {
  const automations = seed.map((automation) => ({ ...automation }));
  const calls = [];
  const failNext = { current: undefined };

  const run = async (args) => {
    calls.push(args);
    if (args.at(-1) !== "--json") throw new Error(`stub got a call without --json: ${args.join(" ")}`);
    const [, command] = args;
    if (failNext.current) {
      const result = envelopeError(failNext.current);
      failNext.current = undefined;
      return result;
    }
    if (command === "list") return envelopeOk({ automations });
    const id = args[2];
    const found = automations.find((automation) => automation.id === id);
    if (command === "show") {
      return found ? envelopeOk({ automation: found }) : envelopeError("Automation not found.");
    }
    if (command === "remove") {
      if (!found) return envelopeError("Automation not found.");
      automations.splice(automations.indexOf(found), 1);
      return envelopeOk({ removed: id });
    }
    if (command === "edit") {
      if (!found) return envelopeError("Automation not found.");
      for (let index = 3; index < args.length; index += 1) {
        const flag = args[index];
        if (flag === "--json") continue;
        if (flag === "--enabled") found.enabled = true;
        else if (flag === "--disabled") found.enabled = false;
        else if (flag === "--name") found.name = args[++index];
        else if (flag === "--prompt") found.prompt = args[++index];
        else if (flag === "--model") found.model = args[++index];
        else if (flag === "--effort") found.effort = args[++index];
        else throw new Error(`stub does not understand ${flag}`);
      }
      return envelopeOk({ automation: found });
    }
    return envelopeError(`stub does not understand automations ${command}`, "invalid_argument");
  };

  return {
    run,
    calls,
    automations,
    /** Make the next call fail with this CLI message. */
    failOnce(message) {
      failNext.current = message;
    },
    edits() {
      return calls.filter((args) => args[1] === "edit").map((args) => args.slice(3));
    },
    mutations() {
      return calls.filter((args) => args[1] === "edit" || args[1] === "remove");
    },
  };
}

function automation(overrides = {}) {
  return {
    id: TASK_ID,
    name: `${SCHED_NAME_PREFIX}每日巡检`,
    enabled: true,
    rrule: "0 9 * * *",
    dtstart: 1_780_000_000_000,
    timezone: "Asia/Shanghai",
    nextRunAt: Date.UTC(2026, 0, 2, 1, 0),
    prompt: buildSchedPrompt({
      name: "每日巡检",
      task: "巡检生产库，有异常就报",
      chatId: "oc_origin",
      bridgeDir: "/repo/orca-feishu-bridge",
    }),
    ...overrides,
  };
}

function panel(cli, overrides = {}) {
  const logs = [];
  const cards = [];
  const texts = [];
  const instance = createSchedPanel({
    run: cli.run,
    ownerOpenId: OWNER,
    mentionAutomationId: MENTION_ID,
    presets: DEFAULT_MODEL_PRESETS,
    bridgeDir: "/repo/orca-feishu-bridge",
    port: 19800,
    log: (event, data) => logs.push({ event, ...data }),
    ...overrides,
  });
  const actions = {
    replyCard: async (messageId, card) => {
      cards.push({ messageId, card });
      return "om_card";
    },
    replyText: async (messageId, text) => {
      texts.push({ messageId, text });
      return "om_text";
    },
  };
  return { panel: instance, actions, logs, cards, texts };
}

function slashEvent(overrides = {}) {
  return { name: "sched", args: "", messageId: "om_in", chatId: "oc_here", chatType: "p2p", ...overrides };
}

/** Every button in a card, flattened (the card is v1: elements[].actions[].value). */
function buttons(card) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.tag === "button") found.push(node);
    for (const value of Object.values(node)) walk(value);
  };
  walk(card);
  return found;
}

function actionsOf(card, actionName) {
  return buttons(card).filter((button) => button.value?.action === actionName);
}

function cardText(card) {
  return JSON.stringify(card);
}

const SCHED_REFRESH = "orca_feishu_sched_refresh";
const SCHED_TOGGLE = "orca_feishu_sched_toggle";
const SCHED_DELETE = "orca_feishu_sched_delete";
const SCHED_NOTIFY = "orca_feishu_sched_notify";
const MODEL_APPLY = "orca_feishu_model_apply";

// ---------------------------------------------------------------------------
// Prompt template + the marker line
// ---------------------------------------------------------------------------

test("the task prompt ends with the one marker line the card rewrites", () => {
  const prompt = buildSchedPrompt({
    name: "每日巡检",
    task: "巡检生产库",
    chatId: "oc_origin",
    bridgeDir: "/repo/orca-feishu-bridge",
  });
  const lines = prompt.trimEnd().split("\n");
  assert.equal(lines.at(-1), `${NOTIFY_MARKER}oc_origin`);
  assert.match(prompt, /orca-feishu-bridge\/\.env/);
  assert.match(prompt, /BRIDGE_SECRET/);
  assert.match(prompt, /\/notify/);
  // The chat id appears exactly once: that is what makes the rewrite exact.
  assert.equal(prompt.split("oc_origin").length - 1, 1);
  assert.equal(notifyChatFromPrompt(prompt), "oc_origin");
});

test("applyNotifyChat rewrites only the marker line and keeps every other byte", () => {
  const prompt = buildSchedPrompt({
    name: "每日巡检",
    task: "巡检生产库\n第二行也保留",
    chatId: "oc_origin",
    bridgeDir: "/repo/orca-feishu-bridge",
  });
  const next = applyNotifyChat(prompt, "oc_new_chat");
  assert.equal(notifyChatFromPrompt(next), "oc_new_chat");
  assert.equal(next, prompt.replace(`${NOTIFY_MARKER}oc_origin`, `${NOTIFY_MARKER}oc_new_chat`));
  assert.match(next, /第二行也保留/);
  // Idempotent: applying the same chat twice changes nothing.
  assert.equal(applyNotifyChat(next, "oc_new_chat"), next);
});

test("a prompt without the marker is refused instead of guessed at", () => {
  assert.throws(() => applyNotifyChat("每天 9 点巡检，跑完发飞书", "oc_new"), PromptMarkerMissingError);
  // A marker indented on its own line is still a marker; a mid-line mention is not.
  assert.equal(applyNotifyChat("FEISHU_NOTIFY_CHAT=oc_a\n", "oc_b"), "FEISHU_NOTIFY_CHAT=oc_b\n");
  assert.throws(() => applyNotifyChat("see FEISHU_NOTIFY_CHAT=oc_a here", "oc_b"), PromptMarkerMissingError);
  // The new chat id has to be one.
  assert.throws(() => applyNotifyChat(`${NOTIFY_MARKER}oc_a`, "随便写的"), /not a Feishu chat id/);
});

test("name prefix helpers", () => {
  assert.equal(isSchedAutomationName(`${SCHED_NAME_PREFIX}每日巡检`), true);
  assert.equal(isSchedAutomationName("Feishu: answer @mention"), false);
  assert.equal(isSchedAutomationName(undefined), false);
  assert.equal(schedTaskName(`${SCHED_NAME_PREFIX} 每日巡检 `), "每日巡检");
  assert.equal(schedTaskName("别的任务"), "别的任务");
});

test("id validators accept what Feishu/Orca really emit and reject pasted prose", () => {
  assert.equal(isValidChatId("oc_abc123"), true);
  assert.equal(isValidChatId("owner DM"), false);
  assert.equal(isValidChatId(""), false);
  assert.equal(isValidOpenId("ou_abc123"), true);
  assert.equal(isValidOpenId("suveng"), false);
  assert.equal(isValidAutomationId(MENTION_ID), true);
  assert.equal(isValidAutomationId("892781ed"), false, "the CLI refuses shortened ids");
});

// ---------------------------------------------------------------------------
// Card rendering
// ---------------------------------------------------------------------------

test("the /sched card lists only Feishu-created tasks, with schedule, state and buttons", async () => {
  const cli = stubCli([
    automation(),
    automation({ id: TASK_ID_2, name: `${SCHED_NAME_PREFIX}周五周报`, enabled: false, rrule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=18;BYMINUTE=0" }),
    automation({ id: "33333333-3333-4333-8333-333333333333", name: "Feishu: answer @mention", rrule: null, nextRunAt: null }),
    automation({ id: "44444444-4444-4444-8444-444444444444", name: "每4小时同步vkk main" }),
  ]);
  const { panel: instance, actions, cards, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);

  const card = cards[0].card;
  const text = cardText(card);
  assert.match(text, /定时任务（2）/);
  assert.match(text, /每日巡检/);
  assert.match(text, /周五周报/);
  assert.doesNotMatch(text, /Feishu: answer @mention/);
  assert.doesNotMatch(text, /每4小时同步vkk main/);
  // Paused task says so; the running one shows Orca's next run in its zone.
  assert.match(text, /⏸ 已暂停/);
  assert.match(text, /🟢 运行中/);
  assert.match(text, /FREQ=WEEKLY/);
  // The create hint is the chat request, not a form.
  assert.match(text, /新建任务/);
  assert.match(text, /直接在聊天里跟机器人说/);

  // Every listed task gets pause/retarget/delete, carrying the chat it was clicked in.
  const toggles = actionsOf(card, SCHED_TOGGLE);
  const notifies = actionsOf(card, SCHED_NOTIFY);
  const deletes = actionsOf(card, SCHED_DELETE);
  assert.deepEqual(toggles.map((b) => b.value.id), [TASK_ID, TASK_ID_2]);
  assert.deepEqual(notifies.map((b) => b.value), [
    { action: SCHED_NOTIFY, id: TASK_ID, chat_id: "oc_here" },
    { action: SCHED_NOTIFY, id: TASK_ID_2, chat_id: "oc_here" },
  ]);
  assert.equal(deletes.length, 2);
  // Label flips with state: 暂停 for the running one, 恢复 for the paused one.
  assert.deepEqual(toggles.map((b) => b.text.content), ["暂停", "恢复"]);
  assert.ok(actionsOf(card, SCHED_REFRESH).length === 1);
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_command" && entry.command === "sched"));
  // A read is one CLI call: list only.
  assert.deepEqual(cli.calls, [["automations", "list", "--json"]]);
});

test("an empty /sched card still explains how to create one", () => {
  const card = buildSchedCard([], { chatId: "oc_here" });
  const text = cardText(card);
  assert.match(text, /定时任务（0）/);
  assert.match(text, /还没有任务/);
  assert.match(text, /直接在聊天里跟机器人说/);
  assert.ok(actionsOf(card, SCHED_TOGGLE).length === 0);
});

test("schedule/status lines stay honest when Orca has no schedule or no next run", () => {
  assert.equal(describeSchedule(summarizeAutomation({ rrule: "0 9 * * *", timezone: "Asia/Shanghai" })), "时间：`0 9 * * *`（cron，Asia/Shanghai）");
  assert.equal(describeSchedule(summarizeAutomation({ rrule: "FREQ=DAILY;BYHOUR=9" })), "时间：`FREQ=DAILY;BYHOUR=9`（RRULE）");
  assert.equal(describeSchedule(summarizeAutomation({ rrule: null })), "时间：仅事件触发（没有计划）");
  assert.equal(describeStatus(summarizeAutomation({ enabled: false })), "⏸ 已暂停");
  assert.match(describeStatus(summarizeAutomation({ enabled: true, nextRunAt: null })), /Orca 还没给出/);
  assert.equal(formatDateTime(undefined), undefined);
  // A bad zone must not hide the card.
  assert.match(formatDateTime(Date.UTC(2026, 0, 2, 1, 0), "Not/AZone"), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

// ---------------------------------------------------------------------------
// Card actions: pause / resume, delete, retarget
// ---------------------------------------------------------------------------

test("pause and resume shell out to automations edit --disabled / --enabled", async () => {
  const cli = stubCli([automation()]);
  const { panel: instance, cards, logs } = panel(cli);

  const paused = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_TOGGLE, id: TASK_ID },
  });
  // show first (to know the current state), then exactly one edit, then a fresh list.
  assert.deepEqual(cli.calls.slice(0, 2), [
    ["automations", "show", TASK_ID, "--json"],
    ["automations", "edit", TASK_ID, "--disabled", "--json"],
  ]);
  assert.deepEqual(cli.calls.at(-1), ["automations", "list", "--json"]);
  assert.match(cardText(paused.card), /已暂停：\*\*每日巡检\*\*/);
  assert.equal(cards.length, 0, "the outcome card is returned to the caller, not replied");
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_toggle" && entry.enabled === false));

  const resumed = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_TOGGLE, id: TASK_ID },
  });
  assert.deepEqual(cli.edits().at(-1), ["--enabled", "--json"]);
  assert.match(cardText(resumed.card), /已恢复/);
  assert.equal(cli.automations[0].enabled, true);
});

test("delete asks once and only then calls automations remove", async () => {
  const cli = stubCli([automation()]);
  const { panel: instance, logs } = panel(cli);

  const pending = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_DELETE, id: TASK_ID },
  });
  const confirm = actionsOf(pending.card, SCHED_DELETE);
  assert.equal(confirm.length, 1);
  assert.equal(confirm[0].value.confirm, true);
  assert.equal(confirm[0].type, "danger");
  assert.equal(cli.mutations().length, 0, "the first click must not remove anything");
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_delete_pending"));

  const done = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_DELETE, id: TASK_ID, confirm: true },
  });
  assert.deepEqual(cli.mutations().at(-1), ["automations", "remove", TASK_ID, "--json"]);
  assert.match(cardText(done.card), /已删除：\*\*每日巡检\*\*/);
  assert.equal(cli.automations.length, 0);
});

test("改通知到这里 rewrites exactly the marker line via automations edit --prompt", async () => {
  const original = automation();
  const cli = stubCli([original]);
  const { panel: instance, cards, logs } = panel(cli);

  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_NOTIFY, id: TASK_ID, chat_id: "oc_new_chat" },
  });

  // show, then exactly one edit; the card is then re-listed.
  const edit = cli.calls.find((args) => args[1] === "edit");
  assert.ok(edit, "one automations edit");
  const promptIndex = edit.indexOf("--prompt");
  assert.ok(promptIndex > 0);
  assert.equal(promptIndex, edit.length - 3, "--prompt is the last flag before --json");
  const newPrompt = edit[promptIndex + 1];
  assert.equal(edit.at(-1), "--json");
  assert.deepEqual(cli.calls.at(-1), ["automations", "list", "--json"]);
  assert.equal(notifyChatFromPrompt(newPrompt), "oc_new_chat");
  // Everything except the marker line is byte-identical.
  assert.equal(newPrompt, original.prompt.replace(`${NOTIFY_MARKER}oc_origin`, `${NOTIFY_MARKER}oc_new_chat`));
  assert.match(cardText(outcome.card), /通知已改到本会话：\*\*每日巡检\*\*/);
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_notify_retarget" && entry.from === "oc_origin" && entry.to === "oc_new_chat"));
  assert.equal(cards.length, 0);

  // Clicking again in the same chat is a no-op, not another identical edit.
  const before = cli.mutations().length;
  const again = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_new_chat",
    operatorOpenId: OWNER,
    value: { action: SCHED_NOTIFY, id: TASK_ID, chat_id: "oc_new_chat" },
  });
  assert.match(cardText(again.card), /通知本来就发到这里/);
  assert.equal(cli.mutations().length, before);
});

test("a prompt without the marker is left alone and the owner is told why", async () => {
  const cli = stubCli([automation({ prompt: "每天巡检，跑完自己发飞书（没有标记行）" })]);
  const { panel: instance, logs } = panel(cli);

  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_NOTIFY, id: TASK_ID, chat_id: "oc_new_chat" },
  });
  assert.equal(cli.mutations().length, 0, "nothing was edited");
  assert.match(outcome.text, /FEISHU_NOTIFY_CHAT= 行/);
  assert.match(cardText(outcome.card), /没有改动/);
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_failed"));
});

test("the button falls back to the callback's chat id when the card had none", async () => {
  const cli = stubCli([automation()]);
  const { panel: instance } = panel(cli);
  await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_from_context",
    operatorOpenId: OWNER,
    value: { action: SCHED_NOTIFY, id: TASK_ID },
  });
  const edit = cli.calls.find((args) => args[1] === "edit");
  assert.equal(notifyChatFromPrompt(edit[edit.indexOf("--prompt") + 1]), "oc_from_context");
});

test("a non-Feishu automation is refused even when its id is clicked", async () => {
  const foreign = automation({ id: TASK_ID, name: "每4小时同步vkk main" });
  const cli = stubCli([foreign]);
  const { panel: instance } = panel(cli);
  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_TOGGLE, id: TASK_ID },
  });
  assert.equal(cli.mutations().length, 0);
  assert.match(outcome.text, /不是飞书建的任务/);
});

// ---------------------------------------------------------------------------
// Owner gate
// ---------------------------------------------------------------------------

test("only OWNER_OPEN_ID may mutate; the refusal is answered and logged", async () => {
  const cli = stubCli([automation()]);
  const { panel: instance, logs, texts } = panel(cli);

  for (const operatorOpenId of [OTHER, undefined]) {
    const outcome = await instance.handleCardAction({
      messageId: "om_card",
      chatId: "oc_here",
      ...(operatorOpenId ? { operatorOpenId } : {}),
      value: { action: SCHED_TOGGLE, id: TASK_ID },
    });
    assert.equal(outcome.text, NOT_OWNER_TEXT);
    assert.equal(NOT_OWNER_TEXT, "只有 suveng 能操作");
    assert.match(cardText(outcome.card), /只有 suveng 能操作/);
    assert.equal(cli.mutations().length, 0);
    assert.ok(logs.some((entry) => entry.event === "bridge.sched_denied" && entry.action === "toggle"));
  }
  // The panel never replies by itself: it hands the text back to the bridge.
  assert.equal(texts.length, 0);
});

test("an unset OWNER_OPEN_ID locks every mutation instead of opening it", async () => {
  assert.equal(isOwner(OWNER, undefined), false);
  assert.equal(isOwner(undefined, undefined), false);
  assert.equal(isOwner(OWNER, OWNER), true);
  assert.equal(isOwner(`${OWNER} `, OWNER), true);

  const cli = stubCli([automation()]);
  const { panel: instance } = panel(cli, { ownerOpenId: undefined });
  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: SCHED_DELETE, id: TASK_ID, confirm: true },
  });
  assert.equal(outcome.text, NOT_OWNER_TEXT);
  assert.equal(cli.mutations().length, 0);
});

test("listing and refreshing stay open to everyone in the chat", async () => {
  const cli = stubCli([automation()]);
  const { panel: instance, actions, cards } = panel(cli);

  assert.equal(await instance.handleCommand(slashEvent({ chatId: "oc_any" }), actions), true);
  const refresh = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_any",
    operatorOpenId: OTHER,
    value: { action: SCHED_REFRESH, card: "sched" },
  });
  assert.ok(refresh.card);
  assert.equal(refresh.text, undefined);
  assert.match(cardText(refresh.card), /每日巡检/);
  assert.equal(cards.length, 1);
  assert.equal(cli.mutations().length, 0);
});

// ---------------------------------------------------------------------------
// Model / effort switch
// ---------------------------------------------------------------------------

test("/model shows the current setting and offers the configured presets", async () => {
  const cli = stubCli([automation({ id: MENTION_ID, name: "Feishu: answer @mention", rrule: null, effort: "high" })]);
  const { panel: instance, actions, cards } = panel(cli);

  assert.equal(await instance.handleCommand(slashEvent({ name: "model" }), actions), true);
  const card = cards[0].card;
  const text = cardText(card);
  assert.match(text, /高思考/);
  assert.match(text, /作用对象/);
  assert.deepEqual(cli.calls, [["automations", "show", MENTION_ID, "--json"]]);
  // The current preset is marked, the others are plain buttons.
  const current = actionsOf(card, MODEL_APPLY).find((button) => button.value.preset === "high");
  assert.match(current.text.content, /^当前 高思考$/);
  assert.equal(current.type, "primary");
  assert.equal(actionsOf(card, MODEL_APPLY).length, DEFAULT_MODEL_PRESETS.length);
});

test("a preset button calls automations edit --effort on the @mention automation", async () => {
  const cli = stubCli([automation({ id: MENTION_ID, name: "Feishu: answer @mention", rrule: null })]);
  const { panel: instance, logs } = panel(cli);

  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: MODEL_APPLY, preset: "high" },
  });
  assert.deepEqual(cli.mutations().at(-1), ["automations", "edit", MENTION_ID, "--effort", "high", "--json"]);
  assert.match(cardText(outcome.card), /已切到「高思考」/);
  assert.match(cardText(outcome.card), /effort=high/);
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_model" && entry.effort === "high"));
  assert.equal(cli.automations[0].effort, "high");
});

test("a model preset sends --model and --effort together", async () => {
  const cli = stubCli([automation({ id: MENTION_ID, name: "Feishu: answer @mention", rrule: null })]);
  const presets = parseModelPresets("Opus 高|model=claude-opus-4-6+effort=high");
  const { panel: instance } = panel(cli, { presets });

  await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: MODEL_APPLY, preset: "Opus 高" },
  });
  assert.deepEqual(cli.mutations().at(-1), [
    "automations", "edit", MENTION_ID, "--model", "claude-opus-4-6", "--effort", "high", "--json",
  ]);
});

test("/model without ORCA_MENTION_AUTOMATION_ID offers no buttons and no CLI call", async () => {
  const cli = stubCli([]);
  const { panel: instance, actions, cards } = panel(cli, { mentionAutomationId: undefined });
  assert.equal(await instance.handleCommand(slashEvent({ name: "model" }), actions), true);

  const text = cardText(cards[0].card);
  assert.match(text, /ORCA_MENTION_AUTOMATION_ID/);
  assert.equal(actionsOf(cards[0].card, MODEL_APPLY).length, 0);
  assert.equal(cli.calls.length, 0);

  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: MODEL_APPLY, preset: "high" },
  });
  assert.match(outcome.text, /ORCA_MENTION_AUTOMATION_ID/);
  assert.equal(cli.mutations().length, 0);
});

test("a CLI refusal is reported honestly, not swallowed", async () => {
  const cli = stubCli([automation()]);
  cli.failOnce("--effort: unsupported reasoning level for this agent");
  const { panel: instance, logs } = panel(cli);
  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: MODEL_APPLY, preset: "high" },
  });
  assert.match(outcome.text, /unsupported reasoning level/);
  assert.match(cardText(outcome.card), /unsupported reasoning level/);
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_failed"));
});

test("a broken CLI turns /sched into a plain-text error, not silence", async () => {
  const cli = stubCli([]);
  cli.failOnce("Automation not found.");
  const { panel: instance, actions, texts, logs } = panel(cli);
  assert.equal(await instance.handleCommand(slashEvent(), actions), true);
  assert.equal(texts.length, 1);
  assert.match(texts[0].text, /读不到 Orca 的定时任务：Automation not found\./);
  assert.ok(logs.some((entry) => entry.event === "bridge.sched_failed"));
});

// ---------------------------------------------------------------------------
// Card action values
// ---------------------------------------------------------------------------

test("card action values are parsed strictly and never claim a foreign callback", () => {
  assert.equal(isSchedActionValue({ action: STOP_ACTION }), false);
  assert.equal(isSchedActionValue(undefined), false);
  assert.equal(isSchedActionValue("orca_feishu_sched_toggle"), false);
  assert.equal(isSchedActionValue({ action: SCHED_TOGGLE, id: TASK_ID }), true);
  assert.equal(isSchedActionValue({ action: MODEL_APPLY, preset: "high" }), true);

  assert.deepEqual(parseSchedActionValue({ action: SCHED_TOGGLE, id: TASK_ID }), { kind: "toggle", id: TASK_ID });
  assert.deepEqual(parseSchedActionValue({ action: SCHED_DELETE, id: TASK_ID }), { kind: "delete", id: TASK_ID, confirm: false });
  assert.deepEqual(parseSchedActionValue({ action: SCHED_REFRESH }), { kind: "refresh", card: "sched" });
  assert.deepEqual(parseSchedActionValue({ action: SCHED_REFRESH, card: "model" }), { kind: "refresh", card: "model" });
  assert.deepEqual(parseSchedActionValue({ action: MODEL_APPLY, preset: "high" }), { kind: "model", presetId: "high" });
  assert.deepEqual(parseSchedActionValue({ action: SCHED_NOTIFY, id: TASK_ID }), { kind: "notify", id: TASK_ID });
  for (const bad of [
    { action: STOP_ACTION },
    { action: SCHED_TOGGLE },
    { action: SCHED_DELETE, id: "   " },
    { action: MODEL_APPLY },
    { action: "orca_feishu_sched_unknown", id: TASK_ID },
    {},
    null,
  ]) {
    assert.equal(parseSchedActionValue(bad), undefined, JSON.stringify(bad));
  }
  // A stop press must keep working: the panel declines it so the stop handler runs.
});

test("the panel declines a stop callback so the stop button keeps working", async () => {
  const cli = stubCli([]);
  const { panel: instance } = panel(cli);
  const outcome = await instance.handleCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OWNER,
    value: { action: STOP_ACTION, reply_to_message_id: "om_in" },
  });
  assert.equal(outcome, undefined);
  assert.equal(cli.calls.length, 0);
});

// ---------------------------------------------------------------------------
// The CLI wrapper (envelope, argv, spawn)
// ---------------------------------------------------------------------------

test("parseEnvelope and callOrca surface the CLI's own error message", async () => {
  assert.deepEqual(parseEnvelope('{"ok":true,"result":{"a":1}}'), { ok: true, result: { a: 1 } });
  assert.throws(() => parseEnvelope(""), OrcaCliError);
  assert.throws(() => parseEnvelope("orca automations list\n  Usage: …"), /did not print JSON/);

  const failing = async () => ({
    code: 1,
    stdout: JSON.stringify({ ok: false, error: { code: "runtime_error", message: "Automation not found." } }),
    stderr: "",
  });
  await assert.rejects(() => callOrca(failing, ["automations", "show", "x"]), (error) => {
    assert.ok(error instanceof OrcaCliError);
    assert.equal(error.message, "Automation not found.");
    assert.equal(error.cliCode, "runtime_error");
    assert.deepEqual(error.args, ["automations", "show", "x", "--json"]);
    return true;
  });

  // Prose on stdout (a CLI too old for --json) is an error, with stderr attached.
  const prose = async () => ({ code: 1, stdout: "", stderr: "unrecognized option --json" });
  await assert.rejects(() => callOrca(prose, ["automations", "list"]), /stderr: unrecognized option --json/);
});

test("editAutomation refuses a no-op edit instead of asking the CLI for one", async () => {
  const { editAutomation } = await import("../src/orca-cli.ts");
  const calls = [];
  await assert.rejects(
    () => editAutomation(async (args) => {
      calls.push(args);
      return { code: 0, stdout: '{"ok":true,"result":{}}', stderr: "" };
    }, { id: TASK_ID }),
    /no changes/,
  );
  assert.equal(calls.length, 0);
});

test("buildEditArgs puts the flags in the documented order", () => {
  assert.deepEqual(buildEditArgs({ id: TASK_ID, enabled: false }), ["automations", "edit", TASK_ID, "--disabled"]);
  assert.deepEqual(buildEditArgs({ id: TASK_ID, enabled: true }), ["automations", "edit", TASK_ID, "--enabled"]);
  assert.deepEqual(buildEditArgs({ id: TASK_ID, prompt: "a\nb" }), ["automations", "edit", TASK_ID, "--prompt", "a\nb"]);
  // Both present is a contradiction the caller must not produce; the last flag wins.
  assert.deepEqual(buildEditArgs({ id: TASK_ID, enabled: true, effort: "high" }), ["automations", "edit", TASK_ID, "--enabled", "--effort", "high"]);
});

test("the spawn runner passes argv literally (no shell) and reports a missing binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-stub-"));
  const script = join(dir, "orca");
  const record = join(dir, "argv.json");
  // A stub "orca": records its argv, prints one envelope.
  writeFileSync(
    script,
    [
      "#!/usr/bin/env node",
      `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));`,
      'process.stdout.write(JSON.stringify({ ok: true, result: { automations: [] } }));',
    ].join("\n"),
    "utf8",
  );
  chmodSync(script, 0o755);

  const run = createSpawnRunner(script);
  const result = await run(["automations", "list", "--json"]);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), ["automations", "list", "--json"]);
  assert.deepEqual(JSON.parse(result.stdout).result, { automations: [] });

  // A prompt full of shell metacharacters arrives as one argument.
  const prompt = 'line1\n"quoted" $(touch /tmp/pwned) `backtick`';
  await run(["automations", "edit", TASK_ID, "--prompt", prompt, "--json"]);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), ["automations", "edit", TASK_ID, "--prompt", prompt, "--json"]);

  // A missing binary is an actionable error, not a raw ENOENT.
  await assert.rejects(() => createSpawnRunner(join(dir, "nope"))(["automations", "list"]), /orca CLI not found/);
});

// ---------------------------------------------------------------------------
// Config + setup
// ---------------------------------------------------------------------------

const BASE_ENV = {
  FEISHU_APP_ID: "cli_x",
  FEISHU_APP_SECRET: "secret",
  ORCA_WEBHOOK_URL: "https://orca.example/hook",
  BRIDGE_SECRET: "s3cret",
};

test("config reads the owner gate, the /model target and the presets", () => {
  const config = loadConfig({ ...BASE_ENV });
  assert.equal(config.ownerOpenId, undefined);
  assert.equal(config.mentionAutomationId, undefined);
  assert.equal(config.orcaCli, "orca");
  assert.deepEqual(config.modelPresets, DEFAULT_MODEL_PRESETS);

  const full = loadConfig({
    ...BASE_ENV,
    OWNER_OPEN_ID: OWNER,
    ORCA_MENTION_AUTOMATION_ID: MENTION_ID,
    ORCA_CLI: "/Applications/Orca.app/Contents/Resources/bin/orca",
    MODEL_PRESETS: "低思考|effort=low,高思考|effort=high",
  });
  assert.equal(full.ownerOpenId, OWNER);
  assert.equal(full.mentionAutomationId, MENTION_ID);
  assert.match(full.orcaCli, /bin\/orca$/);
  assert.deepEqual(full.modelPresets.map((preset) => preset.id), ["低思考", "高思考"]);

  // A value that cannot work is a config error, not a silent lock-out.
  assert.throws(() => loadConfig({ ...BASE_ENV, OWNER_OPEN_ID: "suveng" }), /OWNER_OPEN_ID must look like a Feishu open id/);
  assert.throws(() => loadConfig({ ...BASE_ENV, ORCA_MENTION_AUTOMATION_ID: "892781ed" }), /full automation UUID/);
  assert.throws(() => loadConfig({ ...BASE_ENV, MODEL_PRESETS: "随便写" }), /标签\|effort=high/);
});

test("parseModelPresets handles the documented syntax and rejects nonsense", () => {
  assert.deepEqual(parseModelPresets(undefined), DEFAULT_MODEL_PRESETS);
  assert.deepEqual(parseModelPresets("  "), DEFAULT_MODEL_PRESETS);
  assert.deepEqual(parseModelPresets("高思考|effort=high"), [{ id: "高思考", label: "高思考", effort: "high" }]);
  assert.deepEqual(parseModelPresets("Opus|model=claude-opus-4-6+effort=high;快|effort=low"), [
    { id: "Opus", label: "Opus", model: "claude-opus-4-6", effort: "high" },
    { id: "快", label: "快", effort: "low" },
  ]);
  assert.throws(() => parseModelPresets("高思考|effort="), /empty effort/);
  assert.throws(() => parseModelPresets("高思考|thinking=high"), /unknown key "thinking"/);
  assert.throws(() => parseModelPresets("高思考"), /must look like/);
  assert.throws(() => parseModelPresets("高思考|effort=high,高思考|effort=low"), /two entries labelled/);
  assert.throws(() => parseModelPresets("|effort=high"), /must look like/);
});

test("the model card keeps its preset buttons when nothing is configured", () => {
  const card = buildModelCard({ presets: DEFAULT_MODEL_PRESETS });
  assert.equal(actionsOf(card, MODEL_APPLY).length, 0);
  assert.match(cardText(card), /未设置/);
  assert.ok(actionsOf(card, SCHED_REFRESH).length === 1);
});

test("setup learns --owner-open-id and --mention-automation-id", async () => {
  const { parseArgs, USAGE, runSetup } = await import("../src/setup.ts");
  assert.deepEqual(parseArgs(["--owner-open-id", OWNER, "--mention-automation-id", MENTION_ID]), {
    rescan: false,
    help: false,
    ownerOpenId: OWNER,
    mentionAutomationId: MENTION_ID,
  });
  assert.match(USAGE, /--owner-open-id/);
  assert.match(USAGE, /--mention-automation-id/);
  assert.throws(() => parseArgs(["--owner-open-id"]), /--owner-open-id needs a value/);

  const dir = mkdtempSync(join(tmpdir(), "orca-setup-"));
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");
  writeFileSync(examplePath, `${Object.entries(BASE_ENV).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, "utf8");
  const result = await runSetup({
    envPath,
    examplePath,
    interactive: false,
    notify: () => {},
    ask: async () => undefined,
    // The QR flow is the one step a test must not perform.
    registerApp: async () => ({ appId: "cli_test", appSecret: "test_secret", domain: "feishu" }),
    args: parseArgs(["--orca-webhook", "https://orca.example/hook", "--owner-open-id", OWNER, "--mention-automation-id", MENTION_ID]),
  });
  assert.equal(result.ownerOpenId, OWNER);
  assert.equal(result.mentionAutomationId, MENTION_ID);
  const written = readFileSync(envPath, "utf8");
  assert.match(written, new RegExp(`OWNER_OPEN_ID=${OWNER}`));
  assert.match(written, new RegExp(`ORCA_MENTION_AUTOMATION_ID=${MENTION_ID}`));

  // Bad values are refused before anything is written.
  await assert.rejects(
    () => runSetup({
      envPath,
      examplePath,
      interactive: false,
      notify: () => {},
      ask: async () => undefined,
      registerApp: async () => ({ appId: "cli_test", appSecret: "test_secret", domain: "feishu" }),
      args: parseArgs(["--owner-open-id", "suveng"]),
    }),
    /--owner-open-id must look like a Feishu open id/,
  );
});

// ---------------------------------------------------------------------------
// Dispatch order (what index.ts wires into the Feishu bridge)
// ---------------------------------------------------------------------------

test("the bridge dispatch tries /sched and /model before /help and /status", async () => {
  const cli = stubCli([automation()]);
  const { panel: schedPanel, actions, cards } = panel(cli);
  const slashCalls = [];
  const handled = [];
  const beforeSlash = [];
  const { createBridgeHandlers } = await import("../src/handlers.ts");

  const handlers = createBridgeHandlers({
    sched: schedPanel,
    slash: async (event) => {
      slashCalls.push(event.name);
      return event.name === "help" || event.name === "status";
    },
    beforeSlash: (event) => beforeSlash.push(event.name),
    stop: async () => ({ card: { stopped: true } }),
    replyText: async () => "om_text",
    log: () => {},
  });

  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "sched" }), actions), true);
  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "model" }), actions), true);
  assert.deepEqual(slashCalls, [], "/sched and /model never reach the help/status handler");
  assert.equal(cards.length, 2);
  assert.deepEqual(beforeSlash, ["sched", "model"], "the notify-chat capture still runs first");

  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "help" }), actions), true);
  assert.deepEqual(slashCalls, ["help"], "/help is the next handler's job");
  assert.equal(await handlers.onSlashCommand(slashEvent({ name: "deploy" }), actions), false, "unknown commands go to Orca");
  assert.ok(handled.length === 0);
});

test("a refused card click is answered in the chat and never reaches the stop button", async () => {
  const cli = stubCli([automation()]);
  const { panel: schedPanel } = panel(cli);
  const { createBridgeHandlers } = await import("../src/handlers.ts");
  const replies = [];
  const stops = [];
  const logs = [];
  const handlers = createBridgeHandlers({
    sched: schedPanel,
    slash: async () => true,
    stop: async (value, operator) => {
      stops.push({ value, operator });
      return { card: { stopped: true } };
    },
    replyText: async (messageId, text) => {
      replies.push({ messageId, text });
      return "om_text";
    },
    log: (event, data) => logs.push({ event, ...data }),
  });

  const card = await handlers.onCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OTHER,
    value: { action: SCHED_TOGGLE, id: TASK_ID },
  });
  assert.match(cardText(card), /只有 suveng 能操作/, "the card is repainted with the refusal");
  assert.deepEqual(replies, [{ messageId: "om_card", text: NOT_OWNER_TEXT }]);
  assert.deepEqual(stops, [], "the stop handler must not see a sched callback");
  assert.equal(cli.mutations().length, 0);

  // A reply failure must not lose the repainted card.
  const failing = createBridgeHandlers({
    sched: schedPanel,
    slash: async () => true,
    stop: async () => undefined,
    replyText: async () => {
      throw new Error("feishu said no");
    },
    log: (event, data) => logs.push({ event, ...data }),
  });
  const stillThere = await failing.onCardAction({
    messageId: "om_card",
    chatId: "oc_here",
    operatorOpenId: OTHER,
    value: { action: SCHED_TOGGLE, id: TASK_ID },
  });
  assert.ok(stillThere);
  assert.ok(logs.some((entry) => entry.event === "feishu.card_reply_failed"));
});

test("the stop button still works: a foreign card value falls through", async () => {
  const cli = stubCli([]);
  const { panel: schedPanel } = panel(cli);
  const { createBridgeHandlers } = await import("../src/handlers.ts");
  const stops = [];
  const handlers = createBridgeHandlers({
    sched: schedPanel,
    slash: async () => true,
    stop: async (value, operator) => {
      stops.push({ value, operator });
      return { card: { stopped: true } };
    },
    replyText: async () => "om_text",
    log: () => {},
  });

  const card = await handlers.onCardAction({
    messageId: "om_card",
    operatorOpenId: OWNER,
    value: { action: STOP_ACTION, reply_to_message_id: "om_in" },
  });
  assert.deepEqual(card, { stopped: true });
  assert.equal(stops.length, 1);
  assert.equal(stops[0].operator, OWNER);
  assert.equal(cli.calls.length, 0, "the sched panel did not touch the CLI");
});

test("the README prompt template is byte-identical to the one the bridge generates", () => {
  // The template is documentation *and* the thing an agent copies when it creates
  // a task; a drifting README would quietly break 改通知到这里.
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const block = /```text\n(你是飞书机器人建的[\s\S]*?)```/.exec(readme)?.[1]?.trimEnd();
  assert.ok(block, "README §3.3 keeps the template in a ```text block");
  assert.equal(
    block,
    buildSchedPrompt({
      name: "每日巡检",
      task: "巡检生产库，有异常就报",
      chatId: "oc_xxx",
      bridgeDir: "~/github/orca-feishu-bridge",
      port: 19800,
    }),
  );
});
