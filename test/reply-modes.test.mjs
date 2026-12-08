/**
 * /reply must *render* markdown, not ship `**bold**` and `## titles` raw.
 * The bridge picks the Feishu message type per answer: text, post (rich text)
 * or interactive card. This drives the real methods with a fake SDK client.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FeishuBridge } from "../src/feishu.ts";

function bridge() {
  const replies = [];
  const created = [];
  const instance = Object.create(FeishuBridge.prototype);
  instance.options = { log: () => {}, inboxDir: "/tmp", quoteMaxChars: 8000 };
  instance.client = {
    im: {
      message: {
        reply: async (payload) => {
          replies.push(payload);
          return { data: { message_id: `om_${replies.length}` } };
        },
        create: async (payload) => {
          created.push(payload);
          return { data: { message_id: `om_created_${created.length}` } };
        },
      },
    },
  };
  return { instance, replies, created };
}

test("a short answer is a plain text reply", async () => {
  const { instance, replies } = bridge();
  const id = await instance.replyMarkdown("om_in", "1+1=2");
  assert.equal(replies.length, 1);
  assert.equal(replies[0].path.message_id, "om_in");
  assert.equal(replies[0].data.msg_type, "text");
  assert.deepEqual(JSON.parse(replies[0].data.content), { text: "1+1=2" });
  assert.equal(id, "om_1");
});

test("a markdown-ish answer is a post (rich text) with both locales", async () => {
  const { instance, replies } = bridge();
  await instance.replyMarkdown("om_in", "## 状态\n- 构建通过\n- 服务已重启");
  assert.equal(replies.length, 1);
  assert.equal(replies[0].data.msg_type, "post");
  const post = JSON.parse(replies[0].data.content);
  assert.ok(post.zh_cn && post.en_us);
  assert.equal(post.zh_cn.title, "状态");
  assert.ok(
    post.zh_cn.content.some((paragraph) => paragraph.some((element) => element.text.includes("构建通过"))),
    "list items survive as post elements",
  );
});

test("a code-block answer is an interactive markdown card", async () => {
  const { instance, replies } = bridge();
  await instance.replyMarkdown("om_in", "结果如下：\n\n```sh\nnpm test\n```\n\n全部通过");
  assert.equal(replies.length, 1);
  assert.equal(replies[0].data.msg_type, "interactive");
  const card = JSON.parse(replies[0].data.content);
  assert.equal(card.schema, "2.0");
  assert.equal(card.body.elements[0].tag, "markdown");
  assert.match(card.body.elements[0].content, /```sh/);
});

test("an oversized card answer is split into several replies, each under 30KB", async () => {
  const { instance, replies } = bridge();
  const answer = `# 大结果\n\n${Array.from({ length: 400 }, (_, i) => `## 小节 ${i}\n\n${"内容".repeat(40)}`).join("\n\n")}`;
  await instance.replyMarkdown("om_in", answer);
  assert.ok(replies.length > 1);
  for (const reply of replies) {
    assert.equal(reply.data.msg_type, "interactive");
    assert.ok(Buffer.byteLength(reply.data.content, "utf8") < 30 * 1024);
  }
});

test("plain-text replies (/reply on short answers) still chunk at the 6000-char limit", async () => {
  const { instance, replies } = bridge();
  await instance.replyText("om_in", "x".repeat(7000));
  assert.equal(replies.length, 2);
  for (const reply of replies) {
    assert.equal(reply.data.msg_type, "text");
    assert.ok(JSON.parse(reply.data.content).text.length <= 6000);
  }
});

test("/notify stays plain text so background wakes never look like answers", async () => {
  const { instance, created } = bridge();
  const ids = await instance.sendText("oc_1", "PR #123 merged");
  assert.deepEqual(ids, ["om_created_1"]);
  assert.equal(created[0].data.msg_type, "text");
  assert.equal(created[0].params.receive_id_type, "chat_id");
  assert.equal(created[0].data.receive_id, "oc_1");
});
