/**
 * Markdown rendering: which message type an answer goes out as, and the limits
 * Feishu enforces (post bodies are truncated in the client, cards above 30KB
 * are rejected outright). Structure + limit tests, same style as the pi suite.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMarkdownCardParts,
  buildPostMessages,
  chooseMessageMode,
  detectLanguage,
  MAX_CARD_BYTES,
  MAX_POST_CHARS,
} from "../src/markdown.ts";

test("short plain answers stay plain text", () => {
  assert.equal(chooseMessageMode("1+1=2"), "text");
  assert.equal(chooseMessageMode("40 秒后就绪"), "text");
  assert.equal(chooseMessageMode(""), "text");
});

test("markdown-ish multi-line answers go out as post (rich text)", () => {
  assert.equal(chooseMessageMode("## 状态\n- 绿"), "post");
  assert.equal(chooseMessageMode("见 **这里**：\n第二行"), "post");
  // Two short plain lines with no markdown markers stay text.
  assert.equal(chooseMessageMode("第一行\n第二行"), "text");
  // A long single block escalates to a card: posts get cramped past a screen.
  assert.equal(chooseMessageMode("正文".repeat(650)), "interactive");
});

test("tables, code blocks and long answers become interactive cards", () => {
  const table = "| a | b |\n| --- | --- |\n| 1 | 2 |";
  assert.equal(chooseMessageMode(table), "interactive");
  assert.equal(chooseMessageMode("```sh\nnpm test\n```"), "interactive");
  assert.equal(chooseMessageMode("# 一\n# 二\n# 三\n正文"), "interactive");
  assert.equal(chooseMessageMode("x".repeat(1200)), "interactive");
});

test("post messages chunk at 3500 chars and render both locales", () => {
  const text = ["# 部署结果", ...Array.from({ length: 220 }, (_, i) => `- 第 ${i + 1} 条检查通过，没有发现问题`)].join("\n");
  assert.ok(text.length > MAX_POST_CHARS);
  const posts = buildPostMessages(text);
  assert.ok(posts.length > 1);
  for (const post of posts) {
    const zh = post.zh_cn;
    assert.ok(zh, "zh_cn locale is present");
    assert.ok(post.en_us, "en_us fallback is present");
    assert.ok(zh.title.length <= 120, "post title is capped by Feishu");
    // Rebuild the chunk's body text from the post elements: it must stay inside
    // the 3500-char chunk the client can render without truncating.
    const body = zh.content.map((paragraph) => paragraph.map((element) => element.text).join("")).join("\n");
    assert.ok(body.length <= MAX_POST_CHARS, `${body.length} > ${MAX_POST_CHARS}`);
  }
  assert.equal(posts.length, new Set(posts.map((post) => post.zh_cn.title)).size, "每段标题唯一");
  assert.match(posts[1].zh_cn.title, /\(2\/\d+\)$/);
});

test("a single huge answer splits into cards that each fit 30KB", () => {
  const text = `# 大结果\n\n${Array.from({ length: 400 }, (_, i) => `## 小节 ${i}\n\n${"内容".repeat(40)}`).join("\n\n")}`;
  assert.ok(Buffer.byteLength(text, "utf8") > MAX_CARD_BYTES * 2);
  const parts = buildMarkdownCardParts(text);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(Buffer.byteLength(JSON.stringify(part.card), "utf8") < MAX_CARD_BYTES, "each card under 30KB");
    assert.equal(part.card.schema, "2.0");
    assert.equal(part.card.body.elements[0].tag, "markdown");
    // The markdown that becomes the card body is exactly the part's markdown.
    assert.equal(part.card.body.elements[0].content, part.markdown);
  }
  assert.match(parts[0].card.header.title.content, /^大结果/);
  assert.match(parts[0].card.header.title.content, /\(1\/\d+\)$/);
});

test("a normal answer becomes a single card titled by its first line", () => {
  const parts = buildMarkdownCardParts("# 结论\n\n全部通过，无需改动。");
  assert.equal(parts.length, 1);
  assert.equal(parts[0].card.header.title.content, "结论");
  assert.equal(parts[0].markdown, "全部通过，无需改动。");
});

test("language is guessed from the text so empty replies read naturally", () => {
  assert.equal(detectLanguage("测试一下"), "zh");
  assert.equal(detectLanguage("run the tests"), "en");
  // An all-whitespace answer has no language to detect: English fallback unless asked.
  assert.equal(buildMarkdownCardParts("   ")[0].markdown, "(empty response)");
  assert.equal(buildMarkdownCardParts("   ", "zh")[0].markdown, "（空回复）");
});
