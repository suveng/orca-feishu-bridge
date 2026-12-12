/**
 * Card structure + limits. Feishu validates card JSON on the server, so the
 * pure builder must be checked for the fields the platform demands:
 * schema 2.0, `streaming_mode` only while running, the `content` element id the
 * streaming API writes into, a stop button on every running card, and the 30KB
 * body ceiling (structure + limit tests, as the pi bridge's AGENTS.md asks).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCard,
  buildFinalCard,
  buildStopButton,
  cardByteSize,
  CARD_MAX_BYTES,
  fitCardBody,
  formatElapsedMs,
  formatTokenCount,
  parseStopActionValue,
  renderStepLines,
  sanitizeCardMarkdown,
  STOP_ACTION,
  titleForStatus,
} from "../src/card.ts";

const card = (overrides = {}) =>
  buildCard({ status: "running", streaming: true, replyToMessageId: "om_in", rootId: "om_root", ...overrides });

test("running card: schema 2.0, streaming, waiting text, content element, stop button", () => {
  const running = card();
  assert.equal(running.schema, "2.0");
  assert.equal(running.config.streaming_mode, true);
  assert.deepEqual(running.config.streaming_config, {
    print_frequency_ms: { default: 50 },
    print_step: { default: 1 },
  });
  assert.equal(running.header.title.content, "回复中");
  assert.equal(running.header.template, "blue");

  const [body, stop] = running.body.elements;
  assert.equal(body.tag, "markdown");
  assert.equal(body.element_id, "content");
  assert.equal(body.content, "正在回复…");
  assert.equal(stop.tag, "button");
  assert.equal(stop.type, "danger");
  assert.equal(stop.text.content, "停止");
  assert.equal(stop.value.action, STOP_ACTION);
  assert.equal(stop.value.reply_to_message_id, "om_in");
  assert.equal(stop.value.root_id, "om_root");
  // CardKit 2.0 delivers the click through behaviours.callback, not only value.
  assert.deepEqual(stop.behaviors, [{ type: "callback", value: stop.value }]);
});

test("final statuses repaint the header and drop the stop button", () => {
  const expectations = [
    ["done", "回复", "green"],
    ["failed", "出错了", "red"],
    ["stopped", "已停止", "grey"],
  ];
  for (const [status, title, template] of expectations) {
    const finished = buildCard({ status, body: "答案", replyToMessageId: "om_in" });
    assert.equal(finished.header.title.content, title, status);
    assert.equal(finished.header.template, template, status);
    assert.equal(finished.config.streaming_mode, false, status);
    assert.equal(finished.body.elements.length, 1, status);
    assert.equal(finished.body.elements[0].content, "答案");
    assert.ok(
      !finished.body.elements.some((element) => element.tag === "button"),
      `${status} card must not keep the stop button`,
    );
  }
});

test("a done card keeps a placeholder body so Feishu does not render an empty element", () => {
  const finished = buildCard({ status: "done", replyToMessageId: "om_in" });
  assert.equal(finished.body.elements[0].content, " ");
});

test("buildStopButton carries the parsed stop value", () => {
  const button = buildStopButton({ action: STOP_ACTION, reply_to_message_id: "om_in", root_id: "om_root" });
  assert.deepEqual(parseStopActionValue(button.behaviors[0].value), {
    replyToMessageId: "om_in",
    cardId: undefined,
    rootId: "om_root",
  });
  assert.equal(parseStopActionValue({ action: "other" }), undefined);
  assert.equal(parseStopActionValue(null), undefined);
});

test("sanitizeCardMarkdown downgrades local image/file links but keeps http links", () => {
  const text = [
    "看图 ![截图](/Users/me/shot.png)",
    "文件 [日志](/tmp/app.log)",
    "远程 ![图](https://example.com/a.png) 和 [文档](https://example.com/doc)",
  ].join("\n");
  const sanitized = sanitizeCardMarkdown(text);
  assert.match(sanitized, /（图片见下：截图）/);
  assert.match(sanitized, /（本地文件：日志）/);
  // Remote URLs are fine in a card and must survive untouched.
  assert.match(sanitized, /!\[图\]\(https:\/\/example\.com\/a\.png\)/);
  assert.match(sanitized, /\[文档\]\(https:\/\/example\.com\/doc\)/);
  assert.ok(!sanitized.includes("/Users/me/shot.png"));
  assert.ok(!sanitized.includes("/tmp/app.log"));
});

test("body that would blow the 30KB card limit is truncated with a marker", () => {
  const huge = `# 标题\n\n${"长".repeat(40_000)}`;
  assert.ok(Buffer.byteLength(huge, "utf8") > CARD_MAX_BYTES);
  const fitted = fitCardBody(huge);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.droppedChars > 0);
  assert.match(fitted.text, /…\(truncated: \d+ more characters\)$/);
  assert.ok(cardByteSize(fitted.text) < CARD_MAX_BYTES);

  const fittedCard = card({ body: huge, streaming: false });
  assert.ok(Buffer.byteLength(JSON.stringify(fittedCard), "utf8") < CARD_MAX_BYTES);
  assert.match(fittedCard.body.elements[0].content, /truncated/);
});

test("a body inside the limit is left byte-for-byte alone", () => {
  const body = "## 结论\n\n- 一切正常\n- 无需改动";
  const fitted = fitCardBody(body);
  assert.deepEqual(fitted, { text: body, truncated: false, droppedChars: 0 });
  assert.equal(cardBody(body), body);
});

test("cardByteSize measures the running card, stop button included", () => {
  // The same body must not fit a running card if it only fits the smaller done card.
  const body = `x${"长".repeat(Math.floor(CARD_MAX_BYTES / 3) - 2)}`;
  assert.ok(cardByteSize(body) > Buffer.byteLength(JSON.stringify(buildCard({ status: "done", body, replyToMessageId: "om" }))));
});

test("titles cover every status", () => {
  assert.equal(titleForStatus("running"), "回复中");
  assert.equal(titleForStatus("done"), "回复");
  assert.equal(titleForStatus("failed"), "出错了");
  assert.equal(titleForStatus("stopped"), "已停止");
});

function cardBody(body) {
  return buildCard({ status: "done", body, replyToMessageId: "om_in" }).body.elements[0].content;
}

// ---------------------------------------------------------------------------
// buildFinalCard — style A ("干净应用风"), the owner's pick from preview-cards.mjs
// ---------------------------------------------------------------------------

const NINE_STEPS = [
  { name: "bash", hint: 'rg -n "buildCard" src/' },
  { name: "read", hint: "src/card.ts" },
  { name: "edit", hint: "src/card.ts (+12 −4)" },
  { name: "bash", hint: "npm test" },
  { name: "read", hint: "test/card.test.mjs" },
  { name: "bash", hint: "node --test test/card.test.mjs" },
  { name: "edit", hint: "src/markdown.ts (+3 −1)" },
  { name: "bash", hint: "tsc --noEmit" },
  { name: "read", hint: "src/feishu.ts" },
];

const ANSWER_MD = "**已修复。**\n\n```js\nconsole.log(1);\n```\n\n| 检查项 | 结果 |\n| --- | --- |\n| 表格 | 正常 |";

const answerOf = (card) => card.body.elements.find((e) => e.tag === "markdown" && !e.text_size)?.content;
const panelOf = (card) => card.body.elements.find((e) => e.tag === "collapsible_panel");

test("buildFinalCard done: green status header, collapsed 9-step panel, one answer element, grey footer", () => {
  const card = buildFinalCard({
    status: "done",
    botName: "gh",
    elapsedMs: 12_400,
    steps: NINE_STEPS,
    answer: ANSWER_MD,
    model: "Qwen4 Max (DevPilot)",
    sessionTitle: "Home",
    contextTokens: 253_600,
  });
  assert.equal(card.schema, "2.0");
  assert.deepEqual(card.config, { wide_screen_mode: true, update_multi: true });
  assert.equal(card.header.template, "green");
  assert.equal(card.header.title.content, "gh · 完成 · 12.4s · 9 步");

  // The panel: collapsed by default, preview A's chrome, newest step last.
  const panel = panelOf(card);
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, "执行过程 · 9 步");
  assert.deepEqual(panel.border, { color: "grey-200", corner_radius: "6px" });
  assert.equal(panel.header.background_color, "grey-50");
  assert.equal(panel.header.icon.token, "down-small-ccm_outlined");
  const lines = panel.elements[0].content.split("\n");
  assert.equal(lines.length, 9);
  assert.equal(lines[0], '🔧 bash: rg -n "buildCard" src/');
  assert.equal(lines[8], "🔧 read: src/feishu.ts");

  // The answer: ONE markdown element, fences/tables/bold untouched.
  assert.equal(answerOf(card), ANSWER_MD);
  assert.equal(card.body.elements.filter((e) => e.tag === "markdown" && !e.text_size).length, 1);

  // The footer: hr + notation-size grey markdown (schema 2.0 has no note tag).
  const footer = card.body.elements.at(-1);
  assert.equal(card.body.elements.at(-2).tag, "hr");
  assert.equal(footer.tag, "markdown");
  assert.equal(footer.text_size, "notation");
  assert.equal(footer.content, "<font color='grey'>用时 12.4s · 上下文 253.6k · Home · Qwen4 Max (DevPilot)</font>");

  assert.ok(!card.body.elements.some((e) => e.tag === "button"), "no stop button on a final card");
  assert.ok(!JSON.stringify(card).includes('"note"'), "the 1.0 note tag is rejected by schema 2.0 (200861)");
});

test("buildFinalCard failed: red header with the short reason, answer and steps kept", () => {
  const card = buildFinalCard({
    status: "failed",
    botName: "gh",
    elapsedMs: 3_000,
    steps: [{ name: "bash", hint: "ls" }],
    answer: "**Run failed**: model refused\n\n---\n\npartial work",
    reason: "model refused",
  });
  assert.equal(card.header.template, "red");
  assert.equal(card.header.title.content, "gh · 失败 · model refused");
  assert.match(answerOf(card), /model refused/);
  assert.match(answerOf(card), /partial work/);
  assert.match(panelOf(card).elements[0].content, /🔧 bash: ls/);
});

test("buildFinalCard failed: a long reason is shortened in the header, never in the answer", () => {
  const reason = "会话历史在回合中被重写（压缩/替换），无法证明哪些输出属于本回合；已停止渲染，请在 Orca 里查看该会话";
  const card = buildFinalCard({ status: "failed", botName: "gh", reason, answer: `**会话回合失败**：${reason}` });
  const title = card.header.title.content;
  assert.match(title, /^gh · 失败 · /);
  assert.ok(title.endsWith("…"), "the header reason is capped");
  assert.ok(title.length < reason.length, "the header carries a SHORT reason");
  assert.equal(answerOf(card), `**会话回合失败**：${reason}`, "the full reason stays in the answer");
});

test("buildFinalCard stopped: grey header, no elapsed/steps in the title", () => {
  const card = buildFinalCard({
    status: "stopped",
    botName: "gh",
    elapsedMs: 9_000,
    steps: [{ name: "bash", hint: "ls" }],
    answer: "partial answer",
  });
  assert.equal(card.header.template, "grey");
  assert.equal(card.header.title.content, "gh · 已停止");
  assert.equal(answerOf(card), "partial answer");
  assert.ok(panelOf(card), "whatever steps existed are kept");
});

test("buildFinalCard zero steps: no panel, no stray divider, footer still there", () => {
  const card = buildFinalCard({ status: "done", botName: "gh", elapsedMs: 1_000, steps: [], answer: "plain answer" });
  assert.equal(panelOf(card), undefined);
  assert.equal(answerOf(card), "plain answer");
  assert.ok(!answerOf(card).includes("---"));
  assert.deepEqual(card.body.elements.map((e) => e.tag), ["markdown", "hr", "markdown"]);
  assert.equal(card.header.title.content, "gh · 完成 · 1.0s", "no step count without steps");
});

test("buildFinalCard caps the steps and counts the omission marker (merged run)", () => {
  const steps = Array.from({ length: 30 }, (_, i) => ({ name: "bash", hint: `step-${i}` }));
  const card = buildFinalCard({ status: "done", botName: "gh", elapsedMs: 1_000, steps, answer: "ok", maxSteps: 12 });
  const lines = panelOf(card).elements[0].content.split("\n");
  assert.equal(lines.length, 2, "the 12 shown bash steps merge into ONE line + the omission marker");
  assert.equal(lines[0], "…(18 earlier steps omitted)", "the marker counts REAL steps, not merged lines");
  assert.equal(lines[1], "🔧 bash ×12: step-29", "the run keeps the last step's hint");
  assert.equal(panelOf(card).header.title.content, "执行过程 · 12 步");
  assert.equal(card.header.title.content, "gh · 完成 · 1.0s · 12 步", "the header counts RENDERED steps");
});

// ---------------------------------------------------------------------------
// renderStepLines — consecutive same-tool runs collapse to ONE line
// ---------------------------------------------------------------------------

const step = (name, hint = "") => ({ name, hint });

test("renderStepLines: [bash,bash,bash,read] renders two lines with bash ×3", () => {
  const steps = [step("bash", "date"), step("bash", "ls"), step("bash", "npm test"), step("read", "src/card.ts")];
  assert.equal(renderStepLines(steps, 12), "🔧 bash ×3: npm test\n🔧 read: src/card.ts");
});

test("renderStepLines: separate bash runs either side of a read do not merge", () => {
  const steps = [step("bash", "a"), step("bash", "b"), step("read", "/x.ts"), step("bash", "c"), step("bash", "d")];
  assert.equal(renderStepLines(steps, 12), "🔧 bash ×2: b\n🔧 read: /x.ts\n🔧 bash ×2: d");
});

test("renderStepLines: a single step is unchanged; an empty hint stays bare", () => {
  assert.equal(renderStepLines([step("bash", "ls")], 12), "🔧 bash: ls");
  assert.equal(renderStepLines([step("bash")], 12), "🔧 bash");
  assert.equal(renderStepLines([], 12), "");
});

test("renderStepLines: a merged run keeps the LAST step's hint, never silently drops it", () => {
  const steps = [step("bash", "first"), step("bash", "middle"), step("bash", "last")];
  assert.equal(renderStepLines(steps, 12), "🔧 bash ×3: last");
  // An empty last hint adds nothing: the merged line stays bare.
  assert.equal(renderStepLines([step("bash", "first"), step("bash")], 12), "🔧 bash ×2");
});

test("renderStepLines: the cap slices REAL steps before merging; the marker counts real steps", () => {
  const steps = [step("bash", "b0"), step("bash", "b1"), step("bash", "b2"), step("read", "r"), step("bash", "b3"), step("bash", "b4")];
  // cap 5 keeps b1,b2,r,b3,b4: two merged bash runs + the read, 1 real step omitted.
  assert.equal(renderStepLines(steps, 5), "…(1 earlier steps omitted)\n🔧 bash ×2: b2\n🔧 read: r\n🔧 bash ×2: b4");
  // cap 1 keeps only the newest real step — no merge, no double count.
  assert.equal(renderStepLines(steps, 1), "…(5 earlier steps omitted)\n🔧 bash: b4");
});

test("buildFinalCard: [bash×3 + read + bash×2] title counts 6 REAL steps, panel shows 3 lines", () => {
  const steps = [step("bash", "date"), step("bash", "ls"), step("bash", "npm test"), step("read", "src/card.ts"), step("bash", "tsc"), step("bash", "git status")];
  const card = buildFinalCard({ status: "done", botName: "gh", elapsedMs: 1_000, steps, answer: "ok" });
  assert.equal(panelOf(card).header.title.content, "执行过程 · 6 步", "the title counts real steps, not merged lines");
  assert.equal(card.header.title.content, "gh · 完成 · 1.0s · 6 步");
  assert.equal(panelOf(card).elements[0].content, "🔧 bash ×3: npm test\n🔧 read: src/card.ts\n🔧 bash ×2: git status");
});

test("buildFinalCard: [bash×3 + read + bash] title counts 5 REAL steps", () => {
  const steps = [step("bash", "date"), step("bash", "ls"), step("bash", "npm test"), step("read", "src/card.ts"), step("bash", "tsc")];
  const card = buildFinalCard({ status: "done", botName: "gh", elapsedMs: 1_000, steps, answer: "ok" });
  assert.equal(panelOf(card).header.title.content, "执行过程 · 5 步");
  assert.equal(panelOf(card).elements[0].content, "🔧 bash ×3: npm test\n🔧 read: src/card.ts\n🔧 bash: tsc");
});

test("buildFinalCard budget: many steps + a long answer — oldest steps yield, the answer is never cut", () => {
  const chrome = Buffer.byteLength(
    JSON.stringify(buildFinalCard({ status: "done", botName: "gh", elapsedMs: 12_400, model: "m", sessionTitle: "T", answer: "" })),
  );
  const answer = "A".repeat(CARD_MAX_BYTES - chrome - cardByteSize("") - 1200);
  const steps = Array.from({ length: 30 }, (_, i) => ({ name: "bash", hint: `step-${i}-${"x".repeat(120)}` }));
  const card = buildFinalCard({ status: "done", botName: "gh", elapsedMs: 12_400, model: "m", sessionTitle: "T", steps, answer, maxSteps: 12 });
  const bytes = Buffer.byteLength(JSON.stringify(card), "utf8");
  assert.ok(bytes <= CARD_MAX_BYTES, `final card ${bytes}B > ${CARD_MAX_BYTES}B`);
  assert.ok(answerOf(card).endsWith(answer), "the answer survives intact");
  const panel = panelOf(card).elements[0].content;
  assert.match(panel, /step-29-/, "the newest step survives");
  assert.doesNotMatch(panel, /step-18-/, "the oldest shown step was dropped for budget");
  assert.match(panel, /earlier steps omitted/);
});

test("buildFinalCard budget: an answer that alone exceeds the budget is fitted, steps yield first", () => {
  const huge = "B".repeat(CARD_MAX_BYTES + 5000);
  const card = buildFinalCard({ status: "done", botName: "gh", elapsedMs: 1_000, steps: [{ name: "bash", hint: "ls" }], answer: huge });
  assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") <= CARD_MAX_BYTES);
  assert.ok(answerOf(card).startsWith("B"), "the answer head is kept");
  assert.match(answerOf(card), /…\(truncated: \d+ more characters\)/);
  // The answer was fitted FIRST; only a step that fits the leftover margin
  // survives — never the other way round.
  const panel = panelOf(card);
  if (panel) assert.equal(panel.elements[0].content, "🔧 bash: ls", "at most the one small step, no cap drop");
});

test("buildFinalCard footer carries only obtained fields; no fields, no footer/hr", () => {
  const elapsedOnly = buildFinalCard({ status: "done", elapsedMs: 2_000, answer: "a" });
  assert.equal(elapsedOnly.body.elements.at(-1).content, "<font color='grey'>用时 2.0s</font>");
  const modelOnly = buildFinalCard({ status: "done", model: "qwen-4-max", answer: "a" });
  assert.equal(modelOnly.body.elements.at(-1).content, "<font color='grey'>qwen-4-max</font>");
  const bare = buildFinalCard({ status: "done", answer: "a" });
  assert.deepEqual(bare.body.elements.map((e) => e.tag), ["markdown"], "no placeholder footer, no hr");
  assert.equal(bare.header.title.content, "完成", "no bot/elapsed/steps parts when absent");
});

test("buildFinalCard never renders an empty card", () => {
  const stepOnly = buildFinalCard({ status: "done", steps: [{ name: "bash", hint: "ls" }], answer: "" });
  assert.ok(panelOf(stepOnly), "the steps panel alone is a non-empty card");
  const nothing = buildFinalCard({ status: "stopped", answer: "" });
  assert.equal(answerOf(nothing), " ", "placeholder body, like the text-only final");
});

test("buildFinalCard sanitizes local links in the answer AND the step hints", () => {
  const card = buildFinalCard({
    status: "done",
    steps: [{ name: "read", hint: "[log](/tmp/app.log)" }],
    answer: "看图 ![截图](/Users/me/shot.png)",
  });
  assert.match(answerOf(card), /（图片见下：截图）/);
  assert.match(panelOf(card).elements[0].content, /（本地文件：log）/);
});

test("formatElapsedMs: seconds under a minute, minutes above", () => {
  assert.equal(formatElapsedMs(12_400), "12.4s");
  assert.equal(formatElapsedMs(0), "0.0s");
  assert.equal(formatElapsedMs(59_900), "59.9s");
  assert.equal(formatElapsedMs(65_000), "1m05s");
  assert.equal(formatElapsedMs(125_000), "2m05s");
});

test("formatTokenCount: 812 / 253.6k / 1.2M, one decimal above 1000", () => {
  assert.equal(formatTokenCount(812), "812");
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(1000), "1.0k");
  assert.equal(formatTokenCount(253_600), "253.6k");
  assert.equal(formatTokenCount(253_649), "253.6k");
  assert.equal(formatTokenCount(999_949), "999.9k");
  assert.equal(formatTokenCount(999_950), "1.0M", "a k value rounding to 1000.0 becomes 1.0M");
  assert.equal(formatTokenCount(1_200_000), "1.2M");
  assert.equal(formatTokenCount(1_234_567), "1.2M");
});

test("buildFinalCard footer: 用时 + 上下文 + bare title + bare model, one line", () => {
  const card = buildFinalCard({
    status: "done",
    elapsedMs: 12_400,
    contextTokens: 253_600,
    sessionTitle: "Home",
    model: "deepseek-v4-1-flash",
    answer: "a",
  });
  const footer = card.body.elements.at(-1);
  assert.equal(footer.content, "<font color='grey'>用时 12.4s · 上下文 253.6k · Home · deepseek-v4-1-flash</font>");
  assert.ok(!footer.content.includes("\n"), "the footer stays ONE line");
});

test("buildFinalCard footer: missing context/title/model items are dropped, never placeholders", () => {
  const noContext = buildFinalCard({ status: "done", elapsedMs: 1_000, sessionTitle: "Home", model: "m", answer: "a" });
  assert.equal(noContext.body.elements.at(-1).content, "<font color='grey'>用时 1.0s · Home · m</font>");
  const contextOnly = buildFinalCard({ status: "done", contextTokens: 812, answer: "a" });
  assert.equal(contextOnly.body.elements.at(-1).content, "<font color='grey'>上下文 812</font>");
  const megaContext = buildFinalCard({ status: "done", contextTokens: 1_200_000, answer: "a" });
  assert.equal(megaContext.body.elements.at(-1).content, "<font color='grey'>上下文 1.2M</font>");
  const whitespaceTitle = buildFinalCard({ status: "done", sessionTitle: "  Home\n  sweet  home ", answer: "a" });
  assert.equal(whitespaceTitle.body.elements.at(-1).content, "<font color='grey'>Home sweet home</font>");
});

test("buildFinalCard budget: a very long session title cannot push the card over", () => {
  const longTitle = "长标题".repeat(6000); // ~54KB raw, far past the whole card budget
  const answer = "A".repeat(CARD_MAX_BYTES);
  const card = buildFinalCard({
    status: "done",
    botName: "gh",
    elapsedMs: 12_400,
    contextTokens: 253_600,
    sessionTitle: longTitle,
    model: "deepseek-v4-1-flash",
    steps: [{ name: "bash", hint: "ls" }],
    answer,
  });
  const bytes = Buffer.byteLength(JSON.stringify(card), "utf8");
  assert.ok(bytes <= CARD_MAX_BYTES, `final card ${bytes}B > ${CARD_MAX_BYTES}B`);
  const footer = card.body.elements.at(-1).content;
  assert.ok(footer.includes("上下文 253.6k"), "the usage item survives");
  assert.ok(footer.includes("…"), "the title is capped, not dropped silently");
  assert.ok(!footer.includes("\n"), "still one line");
  assert.ok(answerOf(card).startsWith("A"), "the answer is fitted, the card still renders");
});
