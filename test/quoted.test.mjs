/**
 * Quoted context: an incoming reply carries the parent message as `quote`.
 * Two things break silently if this regresses:
 *  - a quoted CardKit 2.0 card comes back as an id unless `card_msg_content_type`
 *    is passed (pi-feishu-bridge shipped that fix in #6);
 *  - a quoted image/file has no text, so the quote must still say something.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FeishuBridge } from "../src/feishu.ts";
import { extractTextFromInteractiveCard, extractTextFromMsgType } from "../src/quoted.ts";

/** A bridge-shaped object with only the fields getQuotedContext touches. */
function bridgeWithParent(parent) {
  const calls = [];
  const bridge = Object.create(FeishuBridge.prototype);
  bridge.client = {
    im: {
      message: {
        get: async (payload) => {
          calls.push(payload);
          if (!parent) return { data: { items: [] } };
          return {
            data: {
              items: [{ msg_type: parent.msgType, body: { content: parent.content }, chat_id: "oc_1" }],
            },
          };
        },
      },
    },
  };
  bridge.options = { log: () => {}, quoteMaxChars: 8000 };
  bridge.botOpenId = undefined;
  return { bridge, calls };
}

const cardV2 = {
  schema: "2.0",
  header: { title: { tag: "plain_text", content: "部署结果" } },
  body: {
    elements: [
      { tag: "markdown", element_id: "content", content: "构建通过，服务已重启。" },
      { tag: "button", text: { tag: "plain_text", content: "重试" } },
    ],
  },
};

test("interactive card JSON is flattened into readable text", () => {
  const { text, attachments } = extractTextFromInteractiveCard(JSON.stringify(cardV2));
  assert.match(text, /部署结果/);
  assert.match(text, /构建通过，服务已重启。/);
  assert.match(text, /\[按钮\] 重试/);
  assert.deepEqual(attachments, []);
});

test("card template variables are substituted, images collected", () => {
  const card = {
    elements: [
      { tag: "div", text: { tag: "lark_md", content: "${status} ${count}" } },
      { tag: "img", img_key: "img_v3_1" },
    ],
    variables: { status: "完成", count: 3 },
  };
  const { text, attachments } = extractTextFromInteractiveCard(JSON.stringify({ type: "interactive", card }));
  assert.match(text, /完成 3/);
  assert.deepEqual(attachments, [{ kind: "image", fileKey: "img_v3_1" }]);
});

test("unparseable card content falls back to the raw content, not an empty quote", () => {
  const { text } = extractTextFromInteractiveCard("not json at all");
  assert.equal(text, "not json at all");
  // An empty payload is valid JSON but has nothing to read: keep a marker, not "".
  assert.match(extractTextFromInteractiveCard("").text, /^\[Interactive Card\]/);
});

test("quoted CardKit 2.0 parent is fetched with card_msg_content_type=user_card_content", async () => {
  const { bridge, calls } = bridgeWithParent({ msgType: "interactive", content: JSON.stringify(cardV2) });
  const quoted = await bridge.getQuotedContext({ parentId: "om_parent" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path.message_id, "om_parent");
  assert.equal(calls[0].params.card_msg_content_type, "user_card_content");
  assert.equal(quoted.msgType, "interactive");
  assert.equal(quoted.messageId, "om_parent");
  assert.match(quoted.text, /构建通过/);
});

test("quoted image/file: attachment references come back even without text", async () => {
  const { bridge } = bridgeWithParent({
    msgType: "file",
    content: JSON.stringify({ file_key: "file_v3_abc", file_name: "app_logs.zip" }),
  });
  const quoted = await bridge.getQuotedContext({ parentId: "om_parent_file" });
  assert.equal(quoted.attachments.length, 1);
  assert.equal(quoted.attachments[0].fileKey, "file_v3_abc");
  assert.equal(quoted.attachments[0].fileName, "app_logs.zip");
  // Empty text would be dropped upstream; the note keeps the quote alive.
  assert.match(quoted.text, /引用了一条 file 消息/);
});

test("no parent/root means no quote; a failed lookup returns null instead of throwing", async () => {
  const { bridge, calls } = bridgeWithParent(undefined);
  assert.equal(await bridge.getQuotedContext({}), null);
  assert.equal(calls.length, 0);
  assert.equal(await bridge.getQuotedContext({ parentId: "om_missing" }), null);
});

test("long quoted text is capped like the pi bridge", async () => {
  const { bridge } = bridgeWithParent({
    msgType: "text",
    content: JSON.stringify({ text: "x".repeat(9000) }),
  });
  const quoted = await bridge.getQuotedContext({ parentId: "om_long" });
  assert.ok(quoted.text.length < 9000);
  assert.match(quoted.text, /…\(truncated\)$/);
});

test("extractTextFromMsgType covers text, post and attachments", () => {
  assert.equal(extractTextFromMsgType("text", JSON.stringify({ text: "hi" })).text, "hi");
  const post = {
    post: {
      zh_cn: {
        title: "标题",
        content: [
          [{ tag: "text", text: "第一段 " }, { tag: "a", text: "链接", href: "https://e.com" }],
          [{ tag: "img", image_key: "img_1" }],
        ],
      },
    },
  };
  const extracted = extractTextFromMsgType("post", JSON.stringify(post));
  assert.match(extracted.text, /标题/);
  assert.match(extracted.text, /第一段 链接/);
  assert.deepEqual(extracted.attachments, [{ kind: "image", fileKey: "img_1" }]);
  assert.deepEqual(extractTextFromMsgType("image", JSON.stringify({ image_key: "img_2" })), {
    text: "",
    attachments: [{ kind: "image", fileKey: "img_2" }],
  });
  assert.deepEqual(extractTextFromMsgType("file", JSON.stringify({ file_key: "f_1", file_name: "a.txt" })), {
    text: "",
    attachments: [{ kind: "file", fileKey: "f_1", fileName: "a.txt" }],
  });
});
