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
  buildStopButton,
  cardByteSize,
  CARD_MAX_BYTES,
  fitCardBody,
  parseStopActionValue,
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
