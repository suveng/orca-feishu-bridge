/**
 * The /chats card builder (src/chats-card.ts): pure JSON assertions — list
 * rendering (title, relative activity, truncated last said), paging, the
 * per-chat bind button with the conversation key baked in, bound marks, and
 * the unbound-topic prompt card. No Feishu, no Orca.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHATS_ACTION_PREFIX,
  CHATS_PAGE_SIZE,
  buildChatsCard,
  buildUnboundCard,
  formatRelativeTime,
  isChatsActionValue,
  parseChatsActionValue,
  truncateLine,
} from "../src/chats-card.ts";

const NOW = Date.parse("2026-12-11T09:00:00.000Z");
const KEY = "topic:oc_g:om_root";

const chat = (id, overrides = {}) => ({
  id,
  title: `Chat ${id}`,
  lastActivityAt: NOW - 60_000,
  lastSaid: "the last thing it said",
  ...overrides,
});

const markdowns = (card) => card.elements.filter((e) => e.tag === "markdown").map((e) => e.content);
const buttons = (card) => card.elements.filter((e) => e.tag === "action").flatMap((e) => e.actions);

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test("the card lists chats with title, id, relative activity and truncated last said", () => {
  const card = buildChatsCard(
    [chat("a", { lastActivityAt: NOW - 3 * 60_000, lastSaid: "x".repeat(200) }), chat("b", { home: true })],
    { key: KEY, now: NOW },
  );
  assert.equal(card.header.title.content, "💬 Orca 会话（2）");
  const text = markdowns(card).join("\n");
  assert.match(text, /Chat a/);
  assert.match(text, /`a`/);
  assert.match(text, /3 分钟前/);
  assert.match(text, /🏠/, "the home chat is marked");
  const said = markdowns(card).find((m) => m.includes("最后说"));
  assert.ok(said.includes("…"), "long last said is truncated");
  assert.ok(!said.includes("x".repeat(100)), "truncation really cuts");
});

test("every chat gets one 接入这个话题 button carrying the conversation key", () => {
  const card = buildChatsCard([chat("a"), chat("b")], { key: KEY, now: NOW });
  const bindButtons = buttons(card).filter((b) => b.value.action === `${CHATS_ACTION_PREFIX}bind`);
  assert.equal(bindButtons.length, 2);
  assert.deepEqual(bindButtons.map((b) => b.value.session_id), ["a", "b"]);
  for (const button of bindButtons) {
    assert.equal(button.value.key, KEY, "the key is baked in at render time");
    assert.equal(button.text.content, "接入这个话题");
  }
});

test("the bound chat shows ✅ and an unbind button instead of bind", () => {
  const card = buildChatsCard([chat("a"), chat("b")], {
    key: KEY, now: NOW, boundSessionId: "a", boundSessionIds: new Set(["a", "b"]),
  });
  const text = markdowns(card).join("\n");
  assert.match(text, /本话题已绑定/);
  assert.match(text, /已被其他话题绑定/, "b is marked as bound elsewhere");
  const actions = buttons(card).map((b) => b.value.action);
  assert.ok(actions.includes(`${CHATS_ACTION_PREFIX}unbind`));
  assert.equal(actions.filter((a) => a === `${CHATS_ACTION_PREFIX}bind`).length, 1, "only b keeps a bind button");
});

test("paging: 5 per page, newest first, pager buttons carry the target page", () => {
  const chats = Array.from({ length: 12 }, (_, i) => chat(`c${i}`));
  const page0 = buildChatsCard(chats, { key: KEY, now: NOW });
  assert.match(markdowns(page0).join("\n"), /第 1\/3 页/);
  const page0Binds = buttons(page0).filter((b) => b.value.action === `${CHATS_ACTION_PREFIX}bind`);
  assert.equal(page0Binds.length, CHATS_PAGE_SIZE);
  assert.deepEqual(page0Binds.map((b) => b.value.session_id), ["c0", "c1", "c2", "c3", "c4"]);
  const next = buttons(page0).find((b) => b.text.content === "下一页");
  assert.equal(next.value.page, 1);
  assert.equal(buttons(page0).find((b) => b.text.content === "上一页"), undefined);

  const page2 = buildChatsCard(chats, { key: KEY, page: 2, now: NOW });
  const page2Binds = buttons(page2).filter((b) => b.value.action === `${CHATS_ACTION_PREFIX}bind`);
  assert.deepEqual(page2Binds.map((b) => b.value.session_id), ["c10", "c11"]);
  assert.ok(buttons(page2).find((b) => b.text.content === "上一页"));
  assert.equal(buttons(page2).find((b) => b.text.content === "下一页"), undefined);

  // Out-of-range pages clamp instead of rendering an empty card.
  const clamped = buildChatsCard(chats, { key: KEY, page: 99, now: NOW });
  assert.match(markdowns(clamped).join("\n"), /第 3\/3 页/);
});

test("an empty list still renders the card, with a working 新建一条 button", () => {
  const card = buildChatsCard([], { key: KEY, now: NOW });
  assert.equal(card.header.title.content, "💬 Orca 会话（0）");
  assert.match(markdowns(card).join("\n"), /还没有会话/);
  // The hint must not advertise a button that does not exist: a fresh bot
  // creates its first session right here (owner-gated at click time).
  const create = buttons(card).find((b) => b.value.action === `${CHATS_ACTION_PREFIX}new_session`);
  assert.ok(create, "新建一条 is rendered on the empty card");
  assert.equal(create.text.content, "新建一条");
  assert.equal(create.value.key, KEY);
});

test("every chats card renders 新建一条 with the conversation key (open_chats destroys the unbound prompt)", () => {
  for (const chats of [[chat("a")], Array.from({ length: 12 }, (_, i) => chat(`c${i}`))]) {
    for (const page of [0, 2]) {
      const card = buildChatsCard(chats, { key: KEY, page, now: NOW });
      const create = buttons(card).find((b) => b.value.action === `${CHATS_ACTION_PREFIX}new_session`);
      assert.ok(create, `新建一条 missing on page ${page} of ${chats.length} chats`);
      assert.equal(create.value.key, KEY);
    }
  }
});

test("a note (bind result / refusal) is rendered above the list", () => {
  const card = buildChatsCard([chat("a")], { key: KEY, now: NOW, note: "✅ 已接入：Chat a" });
  assert.equal(markdowns(card)[0], "✅ 已接入：Chat a");
});

// ---------------------------------------------------------------------------
// The unbound-topic prompt
// ---------------------------------------------------------------------------

test("the unbound card offers 选一条已有会话 and 新建一条 with the key baked in", () => {
  const card = buildUnboundCard({ key: KEY });
  assert.equal(card.header.title.content, "本话题未绑定会话");
  const [pick, create] = buttons(card);
  assert.equal(pick.text.content, "选一条已有会话");
  assert.equal(pick.value.action, `${CHATS_ACTION_PREFIX}open_chats`);
  assert.equal(pick.value.key, KEY);
  assert.equal(create.text.content, "新建一条");
  assert.equal(create.value.action, `${CHATS_ACTION_PREFIX}new_session`);
  assert.equal(create.value.key, KEY);
});

// ---------------------------------------------------------------------------
// Callback values
// ---------------------------------------------------------------------------

test("action values round-trip through parse; foreign values are not ours", () => {
  const bind = { action: `${CHATS_ACTION_PREFIX}bind`, session_id: "a", key: KEY, page: 2 };
  assert.equal(isChatsActionValue(bind), true);
  assert.deepEqual(parseChatsActionValue(bind), { kind: "bind", sessionId: "a", key: KEY, page: 2 });
  assert.deepEqual(parseChatsActionValue({ action: `${CHATS_ACTION_PREFIX}page`, key: KEY, page: 1 }), { kind: "page", key: KEY, page: 1 });
  assert.deepEqual(parseChatsActionValue({ action: `${CHATS_ACTION_PREFIX}new_session`, key: KEY }), { kind: "new_session", key: KEY });
  assert.deepEqual(parseChatsActionValue({ action: `${CHATS_ACTION_PREFIX}open_chats`, key: KEY }), { kind: "open_chats", key: KEY });
  // Junk: missing key/session, unknown action, foreign prefixes.
  assert.equal(parseChatsActionValue({ action: `${CHATS_ACTION_PREFIX}bind`, key: KEY }), undefined);
  assert.equal(parseChatsActionValue({ action: `${CHATS_ACTION_PREFIX}bind`, session_id: "a" }), undefined);
  assert.equal(parseChatsActionValue({ action: `${CHATS_ACTION_PREFIX}wat`, key: KEY }), undefined);
  assert.equal(isChatsActionValue({ action: "orca_feishu_stop" }), false);
  assert.equal(isChatsActionValue({ action: "orca_feishu_sched_toggle", id: "x" }), false);
  assert.equal(parseChatsActionValue(null), undefined);
});

// ---------------------------------------------------------------------------
// Small formatters
// ---------------------------------------------------------------------------

test("relative time reads naturally in Chinese", () => {
  assert.equal(formatRelativeTime(NOW - 30_000, NOW), "刚刚");
  assert.equal(formatRelativeTime(NOW - 5 * 60_000, NOW), "5 分钟前");
  assert.equal(formatRelativeTime(NOW - 3 * 3_600_000, NOW), "3 小时前");
  assert.equal(formatRelativeTime(NOW - 2 * 86_400_000, NOW), "2 天前");
  assert.equal(formatRelativeTime(undefined, NOW), "未知");
  assert.equal(formatRelativeTime(NOW + 60_000, NOW), "刚刚", "clock skew never reads negative");
});

test("truncateLine collapses whitespace and cuts with an ellipsis", () => {
  assert.equal(truncateLine("a\n b   c", 10), "a b c");
  assert.equal(truncateLine("x".repeat(100), 60), `${"x".repeat(60)}…`);
  assert.equal(truncateLine(undefined, 60), "（无）");
  assert.equal(truncateLine("   ", 60), "（无）");
});