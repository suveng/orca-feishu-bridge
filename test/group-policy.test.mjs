/**
 * Group trigger policy: the decision table that decides whether a group/thread
 * message wakes the automation at all, and the persisted memory that makes
 * "reply to the bot continues without @" survive a restart.
 *
 * The table is tested twice: as a pure function, and through the real WS
 * handler (`FeishuBridge.handleEvent`) with a stubbed SDK client, so the wiring
 * (mentions, root_id folding, parent lookup) is covered too.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideGroupTrigger,
  extractTriggerText,
  mentionTargetsBot,
  mentionsAll,
  parseGroupKeywords,
  textMatchesKeywords,
} from "../src/group-policy.ts";
import { FeishuBridge } from "../src/feishu.ts";
import { SentMessageStore } from "../src/sent-messages.ts";

// ---------------------------------------------------------------------------
// Pure decision table
// ---------------------------------------------------------------------------

const base = {
  chatType: "group",
  groupPolicy: "mention",
  mentioned: false,
  text: "普通消息",
  keywords: [],
  replyTrigger: false,
  replyToBot: false,
};

test("DMs always pass, whatever the group policy says", () => {
  for (const groupPolicy of ["mention", "open"]) {
    assert.deepEqual(
      decideGroupTrigger({ ...base, chatType: "p2p", groupPolicy, text: "", keywords: [] }),
      { accept: true, reason: "p2p" },
    );
  }
});

test("mention policy accepts @bot and rejects everything else", () => {
  assert.deepEqual(decideGroupTrigger({ ...base, mentioned: true }), { accept: true, reason: "mentioned" });
  assert.deepEqual(decideGroupTrigger(base), { accept: false, reason: "not_mentioned" });
});

test("mention policy accepts a keyword hit without @", () => {
  const keywords = parseGroupKeywords("报警, Build Broken");
  assert.deepEqual(
    decideGroupTrigger({ ...base, text: "刚刚   build   BROKEN 了", keywords }),
    { accept: true, reason: "keyword" },
  );
  assert.deepEqual(
    decideGroupTrigger({ ...base, text: "今天天气不错", keywords }),
    { accept: false, reason: "not_mentioned" },
  );
});

test("reply trigger only fires when enabled and the parent is a bot message", () => {
  assert.deepEqual(
    decideGroupTrigger({ ...base, replyTrigger: true, replyToBot: true }),
    { accept: true, reason: "reply_to_bot" },
  );
  // REPLY_TRIGGER off: a reply to the bot is just another unmentioned message.
  assert.deepEqual(decideGroupTrigger({ ...base, replyTrigger: false, replyToBot: true }), {
    accept: false,
    reason: "not_mentioned",
  });
  // Enabled but replying to a human: still ignored.
  assert.deepEqual(decideGroupTrigger({ ...base, replyTrigger: true, replyToBot: false }), {
    accept: false,
    reason: "not_mentioned",
  });
});

test("open policy accepts every group/thread message except an @all-only one", () => {
  assert.deepEqual(decideGroupTrigger({ ...base, groupPolicy: "open" }), { accept: true, reason: "open" });
  assert.deepEqual(decideGroupTrigger({ ...base, groupPolicy: "open", mentioned: true }), {
    accept: true,
    reason: "open",
  });
  // @所有人 is not an @bot: accepting it would run the automation on every announcement.
  assert.deepEqual(
    decideGroupTrigger({ ...base, groupPolicy: "open", mentionAllOnly: true }),
    { accept: false, reason: "mention_all_only" },
  );
  // Explicitly mentioned AND @all is a real mention, keep it.
  assert.deepEqual(
    decideGroupTrigger({ ...base, groupPolicy: "open", mentioned: true, mentionAllOnly: true }),
    { accept: true, reason: "open" },
  );
});

test("@all never satisfies the mention policy, even with keywords configured", () => {
  assert.deepEqual(
    decideGroupTrigger({ ...base, mentionAllOnly: true, keywords: ["x"] }),
    { accept: false, reason: "not_mentioned" },
  );
});

test("keyword parsing accepts commas, semicolons and full-width punctuation", () => {
  assert.deepEqual(parseGroupKeywords("报警, 告警;build broken"), ["报警", "告警", "build broken"]);
  assert.deepEqual(parseGroupKeywords("报警，告警；加班"), ["报警", "告警", "加班"]);
  assert.deepEqual(parseGroupKeywords([" a ", "", "b"]), ["a", "b"]);
  assert.deepEqual(parseGroupKeywords(undefined), []);
  assert.deepEqual(parseGroupKeywords("  "), []);
});

test("keyword matching is a case-insensitive substring on collapsed whitespace", () => {
  assert.equal(textMatchesKeywords("Deploy  FAILED  again", ["deploy failed"]), true);
  assert.equal(textMatchesKeywords("报警：CPU 95%", ["报警"]), true);
  assert.equal(textMatchesKeywords("", ["报警"]), false);
  assert.equal(textMatchesKeywords("anything", []), false);
  assert.equal(textMatchesKeywords("anything", ["  "]), false);
});

test("mentions are matched by open_id/union_id and @all is recognised separately", () => {
  assert.equal(mentionTargetsBot([{ id: { open_id: "ou_bot" } }], "ou_bot"), true);
  assert.equal(mentionTargetsBot([{ id: { union_id: "ou_bot" } }], "ou_bot"), true);
  assert.equal(mentionTargetsBot([{ id: { open_id: "ou_other" } }], "ou_bot"), false);
  // No probed bot id: never claim a match, or open policy would answer everything.
  assert.equal(mentionTargetsBot([{ id: { open_id: "ou_bot" } }], undefined), false);
  assert.equal(mentionsAll([{ key: "@_all" }], "{}"), true);
  assert.equal(mentionsAll([], JSON.stringify({ text: "@_all hi" })), true);
  assert.equal(mentionsAll([{ key: "@_user_1" }], JSON.stringify({ text: "@_user_1 hi" })), false);
});

test("trigger text is extracted for text, post and interactive messages", () => {
  assert.equal(extractTriggerText("text", JSON.stringify({ text: "构建失败" })), "构建失败");
  const post = JSON.stringify({
    zh_cn: { title: "日报", content: [[{ tag: "text", text: "构建通过" }], [{ tag: "at", user_name: "张三" }]] },
  });
  assert.equal(extractTriggerText("post", post), "日报\n构建通过\n@张三");
  const card = JSON.stringify({
    schema: "2.0",
    body: { elements: [{ tag: "markdown", content: "告警：磁盘满" }] },
  });
  assert.match(extractTriggerText("interactive", card), /告警/);
  assert.equal(extractTriggerText("image", JSON.stringify({ image_key: "img_x" })), "");
  assert.equal(extractTriggerText("text", "not json"), "");
});

// ---------------------------------------------------------------------------
// The same decisions through the real WS handler
// ---------------------------------------------------------------------------

function makeEvent({
  messageId = "om_in",
  chatId = "oc_group",
  chatType = "group",
  messageType = "text",
  text = "hello",
  rootId,
  parentId,
  mentions = [],
  content,
} = {}) {
  return {
    event: {
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: messageType,
        content: content ?? JSON.stringify({ text }),
        mentions,
        ...(rootId ? { root_id: rootId } : {}),
        ...(parentId ? { parent_id: parentId } : {}),
      },
      sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
    },
  };
}

function makeBridge({ group = { policy: "mention" }, store, onSlashCommand } = {}) {
  const forwards = [];
  const logs = [];
  let wake;
  const forwarded = new Promise((resolve) => {
    wake = resolve;
  });
  const instance = Object.create(FeishuBridge.prototype);
  instance.options = {
    log: (event, data) => logs.push({ event, ...data }),
    inboxDir: "/tmp/bridge-group-policy-test",
    group,
    ...(store ? { sentMessages: store } : {}),
    onMention: async (payload) => {
      forwards.push(payload);
      wake(payload);
    },
    ...(onSlashCommand ? { onSlashCommand } : {}),
  };
  instance.botOpenId = "ou_bot";
  instance.seenEvents = new Map();
  instance.nameCache = new Map();
  instance.outboundIds = new Set();
  instance.outboundOrder = [];
  instance.client = {
    request: async () => ({ data: { user: { name: "Tester" } } }),
    im: {
      message: {
        get: async () => ({ data: { items: [] } }),
        reply: async () => ({ data: { message_id: "om_bot_reply" } }),
        create: async () => ({ data: { message_id: "om_bot_created" } }),
      },
    },
  };
  return { instance, forwards, logs, forwarded };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function within(promise, ms = 800) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("no mention was forwarded")), ms)),
  ]);
}

const mention = { id: { open_id: "ou_bot" }, key: "@_user_1" };

test("mention policy: a plain group message is dropped as not_mentioned", async () => {
  const { instance, forwards, logs } = makeBridge();
  await instance.handleEvent(makeEvent({ text: "看看这个" }));
  await settle();
  assert.equal(forwards.length, 0);
  const ignored = logs.find((entry) => entry.event === "feishu.ignored" && entry.reason === "not_mentioned");
  assert.ok(ignored, "drop reason is logged");
  assert.equal(ignored.chatId, "oc_group");
});

test("mention policy: @bot in a group thread is forwarded and keeps root_id folding", async () => {
  const { instance, forwarded } = makeBridge();
  await instance.handleEvent(
    makeEvent({ text: "@_user_1 帮我看下", mentions: [mention], rootId: "om_thread_root", messageId: "om_reply" }),
  );
  const payload = await within(forwarded);
  assert.equal(payload.root_id, "om_thread_root");
  assert.equal(payload.message_id, "om_reply");
  assert.equal(payload.text, "帮我看下");
  assert.equal(payload.chat_type, "group");
});

test("keyword policy: a hit triggers without @, in the group and in its threads", async () => {
  const group = { policy: "mention", keywords: ["报警", "build broken"] };
  const { instance, forwarded } = makeBridge({ group });
  await instance.handleEvent(makeEvent({ messageId: "om_1", text: "监控 报警：CPU 99%" }));
  const first = await within(forwarded);
  assert.equal(first.message_id, "om_1");

  const second = makeBridge({ group });
  await second.instance.handleEvent(
    makeEvent({ messageId: "om_2", text: "BUILD broken on main", rootId: "om_root" }),
  );
  const threaded = await within(second.forwarded);
  assert.equal(threaded.root_id, "om_root");
});

test("reply trigger: replying to a bot message continues without @, also after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-state-"));
  const statePath = join(dir, ".bridge-state.json");
  // A previous process answered in this thread: only the file knows the id.
  const first = new SentMessageStore({ path: statePath, flushDelayMs: 0 });
  first.remember("om_bot_answer");
  first.flush();

  const store = new SentMessageStore({ path: statePath, flushDelayMs: 0 });
  const { instance, forwarded } = makeBridge({ group: { policy: "mention", replyTrigger: true }, store });
  await instance.handleEvent(
    makeEvent({ messageId: "om_follow", text: "那第二点呢", parentId: "om_bot_answer", rootId: "om_root" }),
  );
  const payload = await within(forwarded);
  assert.equal(payload.message_id, "om_follow");
});

test("reply trigger off: the same follow-up is dropped", async () => {
  const store = new SentMessageStore({ path: join(mkdtempSync(join(tmpdir(), "bridge-state-")), "s.json"), flushDelayMs: 0 });
  store.remember("om_bot_answer");
  const { instance, forwards } = makeBridge({ group: { policy: "mention", replyTrigger: false }, store });
  await instance.handleEvent(makeEvent({ text: "那第二点呢", parentId: "om_bot_answer" }));
  await settle();
  assert.equal(forwards.length, 0);
});

test("reply trigger ignores a parent that a human wrote", async () => {
  const store = new SentMessageStore({ path: join(mkdtempSync(join(tmpdir(), "bridge-state-")), "s.json"), flushDelayMs: 0 });
  store.remember("om_bot_answer");
  const { instance, forwards } = makeBridge({ group: { policy: "mention", replyTrigger: true }, store });
  await instance.handleEvent(makeEvent({ text: "继续", parentId: "om_from_a_human" }));
  await settle();
  assert.equal(forwards.length, 0);
});

test("open policy forwards a group message with no mention at all", async () => {
  const { instance, forwarded } = makeBridge({ group: { policy: "open" } });
  await instance.handleEvent(makeEvent({ text: "大家早" }));
  const payload = await within(forwarded);
  assert.equal(payload.text, "大家早");
});

test("open policy still drops an @所有人-only message", async () => {
  const { instance, forwards, logs } = makeBridge({ group: { policy: "open" } });
  await instance.handleEvent(
    makeEvent({ text: "@_all 下午开会", mentions: [{ key: "@_all", id: { open_id: "@_all" } }] }),
  );
  await settle();
  assert.equal(forwards.length, 0);
  assert.ok(logs.some((entry) => entry.reason === "mention_all_only"));
});

test("a DM passes under the mention policy", async () => {
  const { instance, forwarded } = makeBridge();
  await instance.handleEvent(makeEvent({ chatType: "p2p", chatId: "oc_dm", text: "在吗" }));
  const payload = await within(forwarded);
  assert.equal(payload.chat_type, "p2p");
});

test("the bridge remembers the ids it sends, so a later reply is recognised", async () => {
  const store = new SentMessageStore({ path: join(mkdtempSync(join(tmpdir(), "bridge-state-")), "s.json"), flushDelayMs: 0 });
  const { instance, forwarded } = makeBridge({ group: { policy: "mention", replyTrigger: true }, store });
  const replyId = await instance.replyText("om_in", "答案在下面");
  assert.equal(replyId, "om_bot_reply");
  assert.equal(store.has("om_bot_reply"), true, "reply id is persisted");

  await instance.handleEvent(makeEvent({ messageId: "om_follow", text: "继续", parentId: "om_bot_reply" }));
  const payload = await within(forwarded);
  assert.equal(payload.message_id, "om_follow");
});

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

test("state file round-trips, trims to the limit and survives corruption", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-state-"));
  const path = join(dir, ".bridge-state.json");

  const store = new SentMessageStore({ path, limit: 2, flushDelayMs: 0 });
  store.remember("om_1");
  store.remember("om_2");
  store.remember("om_3");
  assert.equal(store.has("om_1"), false, "oldest id is dropped at the limit");
  assert.equal(store.flush(), true);
  const written = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(written, { version: 1, sent_message_ids: ["om_2", "om_3"] });

  const reloaded = new SentMessageStore({ path, limit: 2 });
  assert.equal(reloaded.isReplyToBot({ rootId: "om_2" }), true);
  assert.equal(reloaded.isReplyToBot({ parentId: "om_1" }), false);
  assert.equal(reloaded.has("om_3"), true);

  writeFileSync(path, "{ not json");
  const logs = [];
  const broken = new SentMessageStore({ path, log: (event, data) => logs.push({ event, ...data }) });
  assert.equal(broken.size, 0);
  assert.ok(logs.some((entry) => entry.event === "bridge.state_load_failed"));
});

test("missing state file is not an error and nothing is written before a send", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-state-"));
  const path = join(dir, "does-not-exist.json");
  const store = new SentMessageStore({ path, flushDelayMs: 0 });
  assert.equal(store.size, 0);
  assert.equal(store.flush(), true);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(path), false);
});

test("remember ignores empty ids and dedupes", () => {
  const store = new SentMessageStore({
    path: join(mkdtempSync(join(tmpdir(), "bridge-state-")), "s.json"),
    load: false,
    flushDelayMs: 0,
  });
  assert.equal(store.remember(undefined), false);
  assert.equal(store.remember("om_1"), true);
  assert.equal(store.remember("om_1"), false);
  assert.equal(store.size, 1);
});
