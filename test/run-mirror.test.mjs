/**
 * Run mirror (src/run-mirror.ts): after a forward, the bridge tails the run's
 * pi session JSONL and renders the TOOL STEPS into the card it pre-created
 * while the run is RUNNING — the answer appears once, in the final style-A
 * card. A pure-text run (no steps) keeps streaming its growing text as the
 * deliberate fallback (otherwise the card would sit at 「正在回复…」 with
 * nothing to show). All fakes: in-memory session files, a fake clock, a fake card
 * API and a fake `automations runs` lookup — no real bot folder, no Orca, no
 * Feishu. Covers: picking the file by session_info.name (ignoring newer
 * unrelated files), reused chats (a pre-existing file whose mtime predates
 * the forward — creation/age is never an attach criterion), resumed-session
 * history, the /new rotated chat (session named after the chat title, not a
 * run title), pre-forward resolution (mirrored:true only when a file was
 * resolved; the automation config's bot.chat is authoritative — right after
 * /new the latest run still belongs to the old chat), rendering rules (running
 * frames: steps only, pure-text fallback; never thinking/system/user by
 * default), step and size caps, partial last line
 * mid-write, ownership vs the API writer, run end (status, idle, external
 * final), the no-file fallback and the stale-card hard backstop. Also covers
 * the discovery fallback's rotate shape where the run record has NO
 * chatSessionId yet (the pinned chat title as the deterministic session-name
 * source, exact titles only — never a "Feishu: 新会话" prefix), the
 * late-appearing chatSessionId, and non-empty fallback/final bodies for
 * tool-only runs. The pinned-chat fallback is ordered: its snapshot is
 * accepted only when the read completed before the run existed (blocker
 * repros A/B: retry-after-repoint and late-first-read must never attach the
 * next run's session), discovery refreshes every tick, the mirroring phase
 * never spawns the pinned lookup, and the fallback preserves an
 * agent-streamed body.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildFinalCard, CARD_MAX_BYTES, cardByteSize, STOP_ACTION } from "../src/card.ts";
import { CardService } from "../src/card-kit.ts";
import { loadConfig } from "../src/config.ts";
import { forwardMentionWithCard } from "../src/forwarder.ts";
import {
  compactToolHint,
  createOrcaAutomationChatLookup,
  createOrcaChatTitleLookup,
  DEFAULT_MIRROR_STALE_MS,
  renderMirrorBody,
  readContextUsage,
  resolveMirrorTarget,
  RunMirror,
  sessionInfoName,
  sessionsDirForCwd,
  StaleCardBackstop,
} from "../src/run-mirror.ts";

const T0 = Date.parse("2026-12-11T08:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const line = (obj) => JSON.stringify(obj) + "\n";

const RUN = {
  id: "run-1",
  title: "Feishu: answer @mention run 4",
  status: "running",
  chatSessionId: "chat-1",
  createdAt: T0 + 1000,
  subject: "om_mention",
  output: "final snapshot answer",
};

function sessionHead(name, ts = T0 + 1500) {
  return (
    line({ type: "session", version: 3, id: "s", timestamp: iso(ts), cwd: "/bot" }) +
    line({ type: "session_info", timestamp: iso(ts + 10), name })
  );
}

const assistant = (blocks, ts) => line({ type: "message", timestamp: iso(ts), message: { role: "assistant", content: blocks } });
const toolCall = (name, args) => ({ type: "toolCall", id: `call_${name}_${JSON.stringify(args).length}`, name, arguments: args });
const textBlock = (text) => ({ type: "text", text });

/** Style A final card: the answer is the top-level markdown without the notation footer. */
const answerOf = (card) => card.body.elements.find((e) => e.tag === "markdown" && !e.text_size)?.content;
/** The collapsed steps panel, when the turn had steps. */
const panelOf = (card) => card.body.elements.find((e) => e.tag === "collapsible_panel");

function fakeApi() {
  const calls = [];
  let seq = 0;
  return {
    calls,
    api: {
      createCard: async () => ({ card_id: `card-${++seq}`, code: 0 }),
      replyCard: async (replyToMessageId, cardId) => ({ message_id: `om_${cardId}`, code: 0 }),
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

function fakeFs(files) {
  return {
    list: async () =>
      [...files.entries()].map(([name, f]) => ({ name, mtimeMs: f.mtimeMs, size: Buffer.byteLength(f.content) })),
    read: async (path, start, length) => {
      const f = files.get(path.split("/").pop());
      if (!f) throw new Error(`ENOENT: ${path}`);
      return Buffer.from(f.content).subarray(start, start + length);
    },
  };
}

/** CardService + RunMirror on fakes; `advance` moves the fake clock. */
async function rig({ files = new Map(), runs = [RUN], mirrorOptions = {} } = {}) {
  const { calls, api } = fakeApi();
  const cardLogs = [];
  const cards = new CardService({ api, log: (event, data) => cardLogs.push({ event, ...data }) });
  const state = await cards.create({ chatId: "oc_chat", replyToMessageId: "om_mention" });
  const logs = [];
  const clock = { now: T0 };
  const runList = [...runs];
  const finals = [];
  const mirror = new RunMirror({
    cardId: state.cardId,
    messageId: "om_mention",
    forwardTimeMs: T0,
    sessionsDir: "/sessions",
    cards,
    runs: async () => runList,
    fs: fakeFs(files),
    now: () => clock.now,
    log: (event, data) => logs.push({ event, ...data }),
    statusEveryTicks: 1,
    onFinal: (outcome) => finals.push(outcome),
    ...mirrorOptions,
  });
  return {
    cards,
    cardId: state.cardId,
    calls,
    cardLogs,
    mirror,
    logs,
    runList,
    finals,
    files,
    advance: (ms) => {
      clock.now += ms;
    },
    contents: () => calls.filter((c) => c.op === "putContent").map((c) => c.content),
    lastContent: () => calls.filter((c) => c.op === "putContent").at(-1)?.content,
    finalCards: () => calls.filter((c) => c.op === "putCard").map((c) => c.card),
  };
}

// ---------------------------------------------------------------------------
// File selection
// ---------------------------------------------------------------------------

test("attaches to the session named by the run title, ignoring newer unrelated files", async () => {
  const files = new Map([
    // Newer, but a different chat (the bot's Home/owner chat writes here too).
    ["unrelated.jsonl", { content: sessionHead("Home"), mtimeMs: T0 + 9000 }],
    // Newer still, and no session_info at all.
    ["no-info.jsonl", { content: line({ type: "session", timestamp: iso(T0 + 9500) }), mtimeMs: T0 + 9500 }],
    ["target.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 5000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "mirror attached");
  assert.equal(attached.file, "target.jsonl");
  assert.equal(attached.sessionName, RUN.title);
  assert.equal(r.mirror.active, true);
});

test("a resumed session file matches via an older run title sharing the chat; pre-forward history is skipped", async () => {
  const run5 = { ...RUN, id: "run-5", title: "Feishu: answer @mention run 5", createdAt: T0 + 1000 };
  const files = new Map([
    [
      "resumed.jsonl",
      {
        // pi resumed run 4's file for run 5: session_info still names run 4.
        content:
          sessionHead(RUN.title, T0 - 60_000) +
          assistant([textBlock("OLD-ANSWER from run 4")], T0 - 50_000) +
          assistant([textBlock("NEW-ANSWER for run 5")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files, runs: [run5, RUN] });
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_attached"));
  const content = r.lastContent();
  assert.match(content, /NEW-ANSWER for run 5/);
  assert.doesNotMatch(content, /OLD-ANSWER/);
});

test("no matching run or no file yet: keeps discovering without touching the card", async () => {
  const r = await rig({ files: new Map(), runs: [] });
  await r.mirror.tick();
  assert.equal(r.calls.filter((c) => c.op === "putContent").length, 0);
  assert.equal(r.mirror.active, true);
  assert.equal(r.cards.isMirrorOwned(r.cardId), true);
});

test("/new rotated chat: attaches via the chat title when no run title matches", async () => {
  // /new pointed the automation at a fresh chat titled by its subject; pi
  // names the session after the CHAT title, which equals no run title.
  const rotatedTitle = "Feishu: 新会话 2026-12-11T07:57:38Z";
  const files = new Map([
    [
      "rotated.jsonl",
      {
        content:
          sessionHead(rotatedTitle, T0 - 60_000) +
          assistant([textBlock("OLD-HANDOFF answer")], T0 - 50_000) +
          assistant([textBlock("ANSWER-ROTATED")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({
    files,
    mirrorOptions: { chatTitleFor: async (id) => (id === RUN.chatSessionId ? rotatedTitle : undefined) },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "mirror attached via the chat title");
  assert.equal(attached.file, "rotated.jsonl");
  assert.equal(attached.sessionName, rotatedTitle);
  const content = r.lastContent();
  assert.match(content, /ANSWER-ROTATED/);
  assert.doesNotMatch(content, /OLD-HANDOFF/);
});

test("the chat title is scoped to the run's chat: another chat's title never attaches", async () => {
  const files = new Map([
    ["other.jsonl", { content: sessionHead("Some Other Chat"), mtimeMs: T0 + 5000 }],
  ]);
  const r = await rig({
    files,
    mirrorOptions: { chatTitleFor: async (id) => (id === "chat-OTHER" ? "Some Other Chat" : undefined) },
  });
  await r.mirror.tick();
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false);
  assert.equal(r.mirror.active, true, "still discovering");
  assert.equal(r.calls.filter((c) => c.op === "putContent").length, 0);
});

test("a failing chat-title lookup never blocks run-title matching", async () => {
  const files = new Map([["target.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 5000 }]]);
  const r = await rig({
    files,
    mirrorOptions: {
      chatTitleFor: async () => {
        throw new Error("CLI down");
      },
    },
  });
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_attached"));
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_chat_title_failed"));
});

// ---------------------------------------------------------------------------
// Reused chat: the session file pre-exists the forward (live bug, 2026-12-11)
// ---------------------------------------------------------------------------

test("reused chat: attaches to a pre-existing file whose mtime predates the forward, then follows its growth", async () => {
  // The chat was first used 90 min ago; pi RESUMES the same file. At forward
  // time the run is still cold-starting, so the file's mtime is OLD — creation
  // time and mtime must never be attach criteria.
  const chatTitle = "Feishu: 新会话 2026-12-11T07:57:38Z";
  const created = T0 - 90 * 60_000;
  const files = new Map([
    [
      "reused.jsonl",
      {
        content: sessionHead(chatTitle, created) + assistant([textBlock("OLD-ANSWER from the previous run")], created + 60_000),
        mtimeMs: created + 60_000,
      },
    ],
  ]);
  const r = await rig({
    files,
    mirrorOptions: { chatTitleFor: async (id) => (id === RUN.chatSessionId ? chatTitle : undefined) },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "attached although no file was created after the forward");
  assert.equal(attached.file, "reused.jsonl");
  assert.equal(attached.sessionName, chatTitle);
  // The run appends to the SAME file (no new file appears).
  files.get("reused.jsonl").content += assistant([textBlock("NEW-ANSWER on the reused chat")], T0 + 3000);
  files.get("reused.jsonl").mtimeMs = T0 + 4000;
  await r.mirror.tick();
  assert.match(r.lastContent(), /NEW-ANSWER on the reused chat/);
  assert.doesNotMatch(r.lastContent(), /OLD-ANSWER/);
});

test("reused chat: a newer unrelated file with a different title never steals the attach", async () => {
  const chatTitle = "Feishu: 新会话 X";
  const files = new Map([
    ["unrelated.jsonl", { content: sessionHead("Home"), mtimeMs: T0 + 9000 }],
    ["reused.jsonl", { content: sessionHead(chatTitle, T0 - 3600_000), mtimeMs: T0 - 3600_000 }],
  ]);
  const r = await rig({
    files,
    mirrorOptions: { chatTitleFor: async (id) => (id === RUN.chatSessionId ? chatTitle : undefined) },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached);
  assert.equal(attached.file, "reused.jsonl");
});

test("only unrelated files with different titles: no attach even with fresh mtimes", async () => {
  const files = new Map([
    ["home.jsonl", { content: sessionHead("Home"), mtimeMs: T0 + 9000 }],
    ["other.jsonl", { content: sessionHead("Feishu: 新会话 SOMEONE-ELSE"), mtimeMs: T0 + 9500 }],
  ]);
  const r = await rig({
    files,
    mirrorOptions: { chatTitleFor: async (id) => (id === RUN.chatSessionId ? "Feishu: 新会话 MINE" : undefined) },
  });
  await r.mirror.tick();
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false);
  assert.equal(r.mirror.active, true, "still discovering");
  assert.equal(r.calls.filter((c) => c.op === "putContent").length, 0);
});

// ---------------------------------------------------------------------------
// Expected target: the resolver's file is attached directly, no re-discovery
// ---------------------------------------------------------------------------

test("expected target: attaches immediately with source=resolver, discovery never runs", async () => {
  // The file's session name matches NO run title and there is no run at all:
  // the title-matching discovery could never attach here — the expected
  // target must bypass it entirely (the live 09:58 gap).
  const files = new Map([
    [
      "pinned.jsonl",
      {
        content: sessionHead("Feishu: 新会话 X", T0 - 3600_000) + assistant([textBlock("ANSWER-EXPECTED")], T0 + 3000),
        mtimeMs: T0 - 3600_000,
      },
    ],
  ]);
  let listed = 0;
  const fs = {
    ...fakeFs(files),
    list: async () => {
      listed++;
      throw new Error("ENOENT: sessions dir");
    },
  };
  const r = await rig({
    files,
    runs: [],
    mirrorOptions: { fs, expected: { filePath: "/sessions/pinned.jsonl", sessionName: "Feishu: 新会话 X" } },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "attached on the first tick");
  assert.equal(attached.source, "resolver");
  assert.equal(attached.file, "pinned.jsonl");
  assert.equal(attached.sessionName, "Feishu: 新会话 X");
  assert.equal(listed, 0, "the discovering phase never listed the directory");
  assert.match(r.lastContent(), /ANSWER-EXPECTED/);
  assert.equal(r.mirror.active, true);
  assert.equal(r.cards.isMirrorOwned(r.cardId), true);
  // Past the discovery window: still mirroring, never unavailable.
  r.advance(20_000);
  await r.mirror.tick();
  assert.equal(r.mirror.active, true);
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_unavailable"), false);
});

test("expected target with no run: keeps streaming and ends idle, never mirror_unavailable", async () => {
  const files = new Map([
    ["pinned.jsonl", { content: sessionHead("X") + assistant([textBlock("STREAMED")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({
    files,
    runs: [], // the run never shows up in automations runs
    mirrorOptions: { idleEndMs: 5000, expected: { filePath: "/sessions/pinned.jsonl" } },
  });
  await r.mirror.tick();
  assert.match(r.lastContent(), /STREAMED/);
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_run_unknown"), "the missing run is logged");
  // The file keeps growing past the discovery window: the mirror stays attached.
  r.advance(11_000);
  files.get("pinned.jsonl").content += assistant([textBlock("LATE TURN")], T0 + 12_000);
  files.get("pinned.jsonl").mtimeMs = T0 + 12_000;
  await r.mirror.tick();
  assert.match(r.lastContent(), /LATE TURN/);
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_unavailable"), false);
  assert.equal(r.cards.isMirrorOwned(r.cardId), true, "ownership never released");
  // The file goes idle: the card ends from the mirrored text, not the run.
  r.advance(6000);
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^完成/);
  assert.equal(answerOf(finalCard), "LATE TURN");
  assert.deepEqual(r.finals, ["done"]);
});

test("expected target still resolves the run: a completed run ends done with the last text", async () => {
  const files = new Map([
    ["pinned.jsonl", { content: sessionHead("X") + assistant([textBlock("MIRRORED ANSWER")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({
    files,
    runs: [],
    mirrorOptions: { expected: { filePath: "/sessions/pinned.jsonl", sessionName: "X" } },
  });
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_attached" && l.source === "resolver"));
  // The run appears in the lookup after the attach: its status still ends the card.
  r.runList.push({ ...RUN, status: "completed" });
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^完成/);
  assert.equal(answerOf(finalCard), "MIRRORED ANSWER");
  assert.deepEqual(r.finals, ["done"]);
});

test("mirror_unavailable carries discovery diagnostics: titles, jsonl count, newest 3 names (never bodies)", async () => {
  const files = new Map([
    ["a.jsonl", { content: sessionHead("Home") + assistant([textBlock("BODY-SECRET")], T0 + 1000), mtimeMs: T0 + 1000 }],
    ["b.jsonl", { content: sessionHead("Feishu: 新会话 OTHER"), mtimeMs: T0 + 4000 }],
    ["c.jsonl", { content: line({ type: "session" }), mtimeMs: T0 + 3000 }],
    ["d.jsonl", { content: sessionHead("Newest Chat"), mtimeMs: T0 + 5000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick(); // discovery: run found, no title matches
  r.advance(10_001);
  await r.mirror.tick();
  const unavailable = r.logs.find((l) => l.event === "bridge.mirror_unavailable");
  assert.ok(unavailable);
  assert.equal(unavailable.runFound, true);
  assert.ok(unavailable.titles.includes(RUN.title), "the titles it matched against");
  assert.equal(unavailable.jsonlFiles, 4);
  assert.deepEqual(unavailable.newest, [
    { file: "d.jsonl", sessionName: "Newest Chat" },
    { file: "b.jsonl", sessionName: "Feishu: 新会话 OTHER" },
    { file: "c.jsonl", sessionName: null },
  ]);
  assert.doesNotMatch(JSON.stringify(unavailable), /BODY-SECRET/, "names only, never file bodies");
});

test("mirror_unavailable diagnostics tolerate a missing sessions directory", async () => {
  const r = await rig({
    files: new Map(),
    mirrorOptions: { fs: { list: async () => { throw new Error("ENOENT"); }, read: async () => Buffer.alloc(0) } },
  });
  r.advance(10_001);
  await r.mirror.tick();
  const unavailable = r.logs.find((l) => l.event === "bridge.mirror_unavailable");
  assert.ok(unavailable);
  assert.equal(unavailable.jsonlFiles, 0);
  assert.deepEqual(unavailable.newest, []);
  assert.match(unavailable.listError, /ENOENT/);
});

// ---------------------------------------------------------------------------
// Pre-forward resolution: mirrored:true is only promised when a file exists
// ---------------------------------------------------------------------------

test("resolveMirrorTarget: finds the reused chat's OLD file via the chat title", async () => {
  const chatTitle = "Feishu: 新会话 X";
  const files = new Map([
    ["reused.jsonl", { content: sessionHead(chatTitle, T0 - 3600_000), mtimeMs: T0 - 3600_000 }],
  ]);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [RUN],
    chatTitleFor: async (id) => (id === RUN.chatSessionId ? chatTitle : undefined),
    fs: fakeFs(files),
  });
  assert.ok(target, "an old file is a valid target: pi appends on resume");
  assert.equal(target.filePath, "/sessions/reused.jsonl");
  assert.equal(target.sessionName, chatTitle);
  assert.equal(target.chatSessionId, RUN.chatSessionId);
});

test("resolveMirrorTarget: an older run title sharing the chat resolves without a chat-title lookup", async () => {
  const run5 = { ...RUN, id: "run-5", title: "Feishu: answer @mention run 5", createdAt: T0 - 1000 };
  const files = new Map([["resumed.jsonl", { content: sessionHead(RUN.title, T0 - 3600_000), mtimeMs: T0 - 3600_000 }]]);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [run5, RUN],
    fs: fakeFs(files),
  });
  assert.ok(target);
  assert.equal(target.sessionName, RUN.title);
});

test("resolveMirrorTarget: undefined when nothing matches — no run, no chat, no file, or a failing lookup", async () => {
  const chatTitleFor = async () => "Feishu: 新会话 MINE";
  const unrelated = new Map([["other.jsonl", { content: sessionHead("Home"), mtimeMs: T0 + 9000 }]]);
  const base = { sessionsDir: "/sessions", chatTitleFor, fs: fakeFs(unrelated) };
  assert.equal(await resolveMirrorTarget({ ...base, runs: async () => [] }), undefined, "no run yet");
  assert.equal(
    await resolveMirrorTarget({ ...base, runs: async () => [{ ...RUN, chatSessionId: undefined }] }),
    undefined,
    "fresh-chat automation: the new run's file does not exist yet",
  );
  assert.equal(await resolveMirrorTarget({ ...base, runs: async () => [RUN] }), undefined, "no file with a matching title");
  const logs = [];
  assert.equal(
    await resolveMirrorTarget({ ...base, runs: async () => { throw new Error("CLI down"); }, log: (e, d) => logs.push({ event: e, ...d }) }),
    undefined,
  );
  assert.ok(logs.some((l) => l.event === "bridge.mirror_target_runs_failed"));
  assert.equal(
    await resolveMirrorTarget({ ...base, runs: async () => [RUN], fs: { list: async () => { throw new Error("ENOENT"); }, read: async () => Buffer.alloc(0) } }),
    undefined,
    "sessions directory not there",
  );
});

test("reused chat after /new: the rotated title resolves AND the mirror attaches to the same old file", async () => {
  // /new rotated the automation into a fresh chat; that chat has been reused
  // since, so its session file pre-exists this forward under the NEW title.
  const rotatedTitle = "Feishu: 新会话 2026-12-11T09:00:00Z";
  const files = new Map([
    [
      "rotated.jsonl",
      {
        content: sessionHead(rotatedTitle, T0 - 600_000) + assistant([textBlock("OLD-ROTATED answer")], T0 - 500_000),
        mtimeMs: T0 - 500_000,
      },
    ],
  ]);
  const chatTitleFor = async (id) => (id === RUN.chatSessionId ? rotatedTitle : undefined);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [RUN],
    chatTitleFor,
    fs: fakeFs(files),
  });
  assert.ok(target, "the rotated chat title resolves");
  assert.equal(target.sessionName, rotatedTitle);
  const r = await rig({ files, mirrorOptions: { chatTitleFor } });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached);
  assert.equal(attached.file, "rotated.jsonl");
  files.get("rotated.jsonl").content += assistant([textBlock("ANSWER after rotation reuse")], T0 + 3000);
  files.get("rotated.jsonl").mtimeMs = T0 + 4000;
  await r.mirror.tick();
  assert.match(r.lastContent(), /ANSWER after rotation reuse/);
  assert.doesNotMatch(r.lastContent(), /OLD-ROTATED/);
});

test("createOrcaChatTitleLookup reads the title by chat id from bot chats", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    return {
      code: 0,
      stdout: JSON.stringify({
        id: "x",
        ok: true,
        result: {
          chats: [
            { id: "chat-1", title: "Feishu: 新会话 X" },
            { id: "chat-2", title: "Home" },
            { id: "chat-3", title: "" },
          ],
        },
      }),
      stderr: "",
    };
  };
  const lookup = createOrcaChatTitleLookup(runner, "gh");
  assert.equal(await lookup("chat-1"), "Feishu: 新会话 X");
  assert.equal(await lookup("chat-2"), "Home");
  assert.equal(await lookup("chat-3"), undefined, "empty title is no title");
  assert.equal(await lookup("chat-unknown"), undefined);
  assert.deepEqual(calls[0], ["bot", "chats", "--bot", "gh", "--json"]);
});

// ---------------------------------------------------------------------------
// Automation-chat authority: bot.chat wins over a stale latest run (/new)
// ---------------------------------------------------------------------------

test("resolveMirrorTarget: bot.chat wins over a stale latest run — the exact /new scenario", async () => {
  // /new repointed the automation to chat B; the latest run (run 6) still
  // belongs to the OLD chat A. Only B's session file may be chosen, even
  // though A's file is newer and matches the latest run's title.
  const newChatTitle = "Feishu: 新会话 2026-12-11T09:34:41.000Z";
  const staleRun = { ...RUN, id: "run-6", chatSessionId: "chat-A", createdAt: T0 + 5000 };
  const files = new Map([
    ["old-chat.jsonl", { content: sessionHead(staleRun.title, T0 - 7200_000), mtimeMs: T0 + 9000 }],
    ["new-chat.jsonl", { content: sessionHead(newChatTitle, T0 - 600_000), mtimeMs: T0 - 600_000 }],
  ]);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [staleRun],
    automationChatFor: async () => ({ sessionId: "chat-B", title: newChatTitle }),
    fs: fakeFs(files),
  });
  assert.ok(target, "the pinned chat's file resolves even with zero runs in it yet");
  assert.equal(target.filePath, "/sessions/new-chat.jsonl");
  assert.equal(target.sessionName, newChatTitle);
  assert.equal(target.chatSessionId, "chat-B");
});

test("resolveMirrorTarget: pinned chat also collects run titles of ITS session id, not the latest run's", async () => {
  // The pinned chat B has older runs; the latest run overall is in chat A.
  const runB = { ...RUN, id: "run-3", chatSessionId: "chat-B", title: "Feishu: answer @mention run 3", createdAt: T0 - 2000 };
  const staleRunA = { ...RUN, id: "run-6", chatSessionId: "chat-A", createdAt: T0 + 5000 };
  const files = new Map([
    ["b.jsonl", { content: sessionHead(runB.title, T0 - 3600_000), mtimeMs: T0 - 3600_000 }],
    ["a.jsonl", { content: sessionHead(staleRunA.title, T0 - 3600_000), mtimeMs: T0 + 9000 }],
  ]);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [staleRunA, runB],
    automationChatFor: async () => ({ sessionId: "chat-B", title: "Feishu: 新会话 B" }),
    fs: fakeFs(files),
  });
  assert.ok(target);
  assert.equal(target.filePath, "/sessions/b.jsonl", "B's old run title matches; A's newer file must not win");
  assert.equal(target.chatSessionId, "chat-B");
});

test("resolveMirrorTarget: missing bot.chat falls back to the latest run", async () => {
  const files = new Map([["reused.jsonl", { content: sessionHead(RUN.title, T0 - 3600_000), mtimeMs: T0 - 3600_000 }]]);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [RUN],
    automationChatFor: async () => undefined, // older Orca: no bot.chat in the config
    fs: fakeFs(files),
  });
  assert.ok(target, "latest-run fallback keeps working without bot.chat");
  assert.equal(target.filePath, "/sessions/reused.jsonl");
  assert.equal(target.chatSessionId, RUN.chatSessionId);
});

test("resolveMirrorTarget: missing bot.chat + fresh-chat-per-run automation returns undefined", async () => {
  const files = new Map([["other.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 9000 }]]);
  assert.equal(
    await resolveMirrorTarget({
      sessionsDir: "/sessions",
      runs: async () => [{ ...RUN, chatSessionId: undefined }],
      automationChatFor: async () => undefined,
      fs: fakeFs(files),
    }),
    undefined,
    "each run gets its own chat: the new run's file does not exist yet",
  );
});

test("resolveMirrorTarget: a renamed chat still matches — automation title OR any run title of that session id", async () => {
  const oldName = "Feishu: 新会话 OLD-NAME";
  const newName = "Renamed by the owner";
  // Case 1: the config carries the NEW title, the session file keeps the OLD
  // name — an older run of the PINNED session id still names it.
  const runB = { ...RUN, id: "run-2", chatSessionId: "chat-B", title: oldName, createdAt: T0 - 2000 };
  const filesOld = new Map([["b.jsonl", { content: sessionHead(oldName, T0 - 3600_000), mtimeMs: T0 - 3600_000 }]]);
  const viaRunTitle = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [runB],
    automationChatFor: async () => ({ sessionId: "chat-B", title: newName }),
    fs: fakeFs(filesOld),
  });
  assert.ok(viaRunTitle, "the pinned session's old run title matches the renamed chat's file");
  assert.equal(viaRunTitle.sessionName, oldName);
  assert.equal(viaRunTitle.chatSessionId, "chat-B");
  // Case 2: the config title is stale (the OLD name) and no run of chat B
  // carries it — the automation chat title alone still matches the file.
  const runB2 = { ...runB, title: "Feishu: answer @mention run 9" };
  const viaAutomationTitle = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [runB2],
    automationChatFor: async () => ({ sessionId: "chat-B", title: oldName }),
    fs: fakeFs(filesOld),
  });
  assert.ok(viaAutomationTitle, "the automation chat title matches even when no run title does");
  assert.equal(viaAutomationTitle.sessionName, oldName);
  // Case 3: the live chat title (bot chats) is still accepted for the pinned id.
  const viaChatTitle = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [runB2],
    automationChatFor: async () => ({ sessionId: "chat-B" }),
    chatTitleFor: async (id) => (id === "chat-B" ? oldName : undefined),
    fs: fakeFs(filesOld),
  });
  assert.ok(viaChatTitle, "chatTitleFor is consulted for the PINNED session id");
  assert.equal(viaChatTitle.sessionName, oldName);
});

test("resolveMirrorTarget: a failing automation lookup promises nothing (never a stale-chat mirror)", async () => {
  const logs = [];
  const files = new Map([["old.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 9000 }]]);
  const target = await resolveMirrorTarget({
    sessionsDir: "/sessions",
    runs: async () => [RUN],
    automationChatFor: async () => { throw new Error("CLI down"); },
    fs: fakeFs(files),
    log: (e, d) => logs.push({ event: e, ...d }),
  });
  assert.equal(target, undefined, "without the config the pinned chat cannot be verified");
  assert.ok(logs.some((l) => l.event === "bridge.mirror_target_automation_failed"));
});

test("createOrcaAutomationChatLookup reads bot.chat of the configured automation from automations list", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    return {
      code: 0,
      stdout: JSON.stringify({
        id: "x",
        ok: true,
        result: {
          automations: [
            { id: "auto-other", bot: { runsIn: "chat:chat-Z", chat: { sessionId: "chat-Z", title: "Other" } } },
            { id: "auto-mention", bot: { runsIn: "chat:chat-B", chat: { sessionId: "chat-B", title: "Feishu: 新会话 B" } } },
            { id: "auto-fresh", bot: { runsIn: "new-chat" } },
            { id: "auto-empty", bot: { chat: { sessionId: "", title: "x" } } },
          ],
        },
      }),
      stderr: "",
    };
  };
  assert.deepEqual(await createOrcaAutomationChatLookup(runner, "auto-mention")(), {
    sessionId: "chat-B",
    title: "Feishu: 新会话 B",
  });
  assert.deepEqual(calls[0], ["automations", "list", "--json"]);
  assert.equal(await createOrcaAutomationChatLookup(runner, "auto-fresh")(), undefined, "no bot.chat: fresh chat per run");
  assert.equal(await createOrcaAutomationChatLookup(runner, "auto-empty")(), undefined, "empty sessionId is no pinned chat");
  assert.equal(await createOrcaAutomationChatLookup(runner, "auto-unknown")(), undefined, "id not in the list");
  const failing = async () => ({ code: 1, stdout: JSON.stringify({ id: "x", ok: false, error: { message: "boom" } }), stderr: "" });
  await assert.rejects(() => createOrcaAutomationChatLookup(failing, "auto-mention")(), /boom/);
});

// ---------------------------------------------------------------------------
// Discovery fallback: rotate shape with NO chatSessionId on the run record
// (the 2026-12-11 09:34 incident)
// ---------------------------------------------------------------------------

const ROTATED_TITLE = "Feishu: 新会话 2026-12-11T07:57:38Z";
const RUN_NO_CHAT = { ...RUN, chatSessionId: undefined };

/** The real incident's directory: the run's chat-titled file plus a NEWER stray
 * session of the freshly rotated chat (same "Feishu: 新会话" prefix, another run). */
function rotateFiles() {
  return new Map([
    [
      "stray-new-chat.jsonl",
      {
        content: sessionHead("Feishu: 新会话 2026-12-11T09:34:41.000Z") + assistant([textBlock("STRAY-NEW-CHAT")], T0 + 5000),
        mtimeMs: T0 + 6000,
      },
    ],
    [
      "rotated.jsonl",
      {
        content:
          sessionHead(ROTATED_TITLE, T0 - 60_000) +
          assistant([textBlock("OLD-HANDOFF answer")], T0 - 50_000) +
          assistant([textBlock("ANSWER-ROTATED")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
}

test("discovery: run without chatSessionId attaches via the pinned chat title, not the newer stray", async () => {
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT],
    mirrorOptions: {
      automationChatFor: async () => ({ sessionId: "chat-rotated", title: ROTATED_TITLE }),
    },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "mirror attached without a chatSessionId on the run");
  assert.equal(attached.file, "rotated.jsonl", "the exact chat title wins over the newer same-prefix stray");
  assert.equal(attached.sessionName, ROTATED_TITLE);
  const content = r.lastContent();
  assert.match(content, /ANSWER-ROTATED/);
  assert.doesNotMatch(content, /OLD-HANDOFF/);
  assert.doesNotMatch(content, /STRAY-NEW-CHAT/);
});

test("discovery: without the pinned-chat lookup a 新会话-prefixed session is NOT attached blindly", async () => {
  const r = await rig({ files: rotateFiles(), runs: [RUN_NO_CHAT] });
  await r.mirror.tick();
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false, "no prefix guessing");
  assert.equal(r.mirror.active, true, "still discovering");
  assert.equal(r.calls.filter((c) => c.op === "putContent").length, 0);
});

test("discovery: chatSessionId appearing after the first snapshot rebuilds the titles and attaches", async () => {
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT],
    mirrorOptions: { chatTitleFor: async (id) => (id === "chat-1" ? ROTATED_TITLE : undefined) },
  });
  await r.mirror.tick();
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false, "no chat id yet: no chat title");
  // Orca assigns the chat session lazily; the next discovery refresh sees it.
  r.runList[0] = { ...RUN };
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "attached once chatSessionId appeared");
  assert.equal(attached.file, "rotated.jsonl");
  assert.match(r.lastContent(), /ANSWER-ROTATED/);
});

test("discovery: the run's own chat wins over a repointed automation; the pinned-chat lookup is not even called", async () => {
  let automationCalls = 0;
  const files = new Map([
    ["new-chat.jsonl", { content: sessionHead("Feishu: 新会话 NEW") + assistant([textBlock("NEXT-RUN")], T0 + 5000), mtimeMs: T0 + 6000 }],
    ["run-chat.jsonl", { content: sessionHead("Old Chat Title") + assistant([textBlock("THIS-RUN")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({
    files,
    mirrorOptions: {
      chatTitleFor: async (id) => (id === "chat-1" ? "Old Chat Title" : undefined),
      automationChatFor: async () => {
        automationCalls++;
        return { sessionId: "chat-new", title: "Feishu: 新会话 NEW" };
      },
    },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached);
  assert.equal(attached.file, "run-chat.jsonl");
  assert.match(r.lastContent(), /THIS-RUN/);
  assert.doesNotMatch(r.lastContent(), /NEXT-RUN/);
  assert.equal(automationCalls, 0, "with a chatSessionId the pinned-chat fallback is unnecessary");
});

test("discovery: a failing pinned-chat lookup never blocks run-title matching", async () => {
  let calls = 0;
  const files = new Map([["target.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 5000 }]]);
  const r = await rig({
    files,
    runs: [RUN_NO_CHAT],
    mirrorOptions: {
      automationChatFor: async () => {
        calls++;
        throw new Error("CLI down");
      },
    },
  });
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_attached"));
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_automation_chat_failed"));
  assert.equal(calls, 1);
});

test("discovery ORDERING (blocker A): a retry after the run repointed is never attempted — no wrong attach", async () => {
  // First read fails; by the time a retry could land, the run exists and has
  // repointed the automation to the NEW chat. A retry then would read the
  // next run's chat title and attach its session — it must not be attempted.
  let calls = 0;
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT],
    mirrorOptions: {
      automationChatFor: async () => {
        calls++;
        if (calls === 1) throw new Error("CLI down");
        return { sessionId: "chat-new", title: "Feishu: 新会话 2026-12-11T09:34:41.000Z" }; // post-repoint
      },
    },
  });
  await r.mirror.tick(); // read throws; run found; no pinned title, no attach
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false);
  r.advance(5000); // now past the run's createdAt: the mid-run repoint landed
  await r.mirror.tick();
  assert.equal(calls, 1, "no retry once a read can no longer be ordered before the run");
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false, "the stray session never attaches");
  assert.equal(r.calls.filter((c) => c.op === "putContent").length, 0, "no next-run answer rendered");
});

test("discovery ORDERING (blocker B): a first read completing after the run's creation is rejected — no wrong attach", async () => {
  // No failure at all: the first read is simply slow and completes after the
  // run was created and repointed. Its title may name the NEXT run's chat, so
  // it must be rejected, not accepted by exact equality.
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT],
    mirrorOptions: {
      automationChatFor: async () => {
        r.advance(5000); // the read completes after the run's createdAt (+1000)
        return { sessionId: "chat-new", title: "Feishu: 新会话 2026-12-11T09:34:41.000Z" }; // post-repoint
      },
    },
  });
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_pinned_chat_rejected"), "the late read is rejected out loud");
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false, "the stray session never attaches");
  assert.equal(r.calls.filter((c) => c.op === "putContent").length, 0, "no next-run answer rendered");
});

test("discovery ORDERING: a read completing before the run's creation is still accepted (the legitimate rotate)", async () => {
  // The guard must not kill the real fix: a snapshot read before the run
  // exists cannot carry this run's repoint, so its title is accepted.
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT], // createdAt T0+1000; the read below completes at T0
    mirrorOptions: { automationChatFor: async () => ({ sessionId: "chat-rotated", title: ROTATED_TITLE }) },
  });
  await r.mirror.tick();
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "the ordered pre-run read attaches the run's own chat session");
  assert.equal(attached.file, "rotated.jsonl");
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_pinned_chat_rejected"), false);
});

test("discovery refreshes EVERY tick: a late chatSessionId attaches even with statusEveryTicks=4", async () => {
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT],
    mirrorOptions: {
      statusEveryTicks: 4, // the production default; tick 2 is not a refresh tick under the old throttle
      chatTitleFor: async (id) => (id === "chat-1" ? ROTATED_TITLE : undefined),
    },
  });
  await r.mirror.tick();
  assert.equal(r.logs.some((l) => l.event === "bridge.mirror_attached"), false);
  r.runList[0] = { ...RUN }; // chatSessionId assigned between status refreshes
  await r.mirror.tick(); // tick 2: discovery refreshes every tick now
  const attached = r.logs.find((l) => l.event === "bridge.mirror_attached");
  assert.ok(attached, "attached on tick 2 despite statusEveryTicks=4");
  assert.equal(attached.file, "rotated.jsonl");
});

test("mirroring phase (expected target) never spawns the pinned-chat lookup", async () => {
  let calls = 0;
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("answer")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({
    files,
    mirrorOptions: {
      expected: { filePath: "/sessions/target.jsonl", sessionName: RUN.title },
      automationChatFor: async () => {
        calls++;
        return { sessionId: "chat-x", title: "unused" };
      },
    },
  });
  await r.mirror.tick();
  await r.mirror.tick();
  assert.equal(calls, 0, "no wasted automations list while mirroring");
  assert.match(r.lastContent(), /answer/);
});

test("discovery: the pinned-chat snapshot is frozen — a later repoint cannot swap the accepted title", async () => {
  // The snapshot is read once, before the run exists (ordering guard); the
  // rotate run then repoints the automation — the frozen pre-edit title stays
  // the accepted one, and no second read happens.
  let title = ROTATED_TITLE;
  let calls = 0;
  const r = await rig({
    files: rotateFiles(),
    runs: [RUN_NO_CHAT],
    mirrorOptions: {
      automationChatFor: async () => {
        calls++;
        return { sessionId: "chat-rotated", title };
      },
    },
  });
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_attached"));
  title = "Feishu: 新会话 2026-12-11T09:34:41.000Z"; // the rotate edit landed
  await r.mirror.tick();
  assert.match(r.lastContent(), /ANSWER-ROTATED/);
  assert.doesNotMatch(r.lastContent(), /STRAY-NEW-CHAT/);
  assert.equal(calls, 1, "the snapshot is read once");
});

// ---------------------------------------------------------------------------
// Rendering rules
// ---------------------------------------------------------------------------

test("running frames show ONLY the tool steps; the answer lands in the final card; never thinking, system, user or tool output", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          line({ type: "message", timestamp: iso(T0 + 2000), message: { role: "system", content: [{ type: "text", text: "MEMORY-SECRET" }] } }) +
          line({ type: "message", timestamp: iso(T0 + 2100), message: { role: "user", content: [{ type: "text", text: "WEBHOOK-PAYLOAD-SECRET" }] } }) +
          assistant(
            [
              { type: "thinking", thinking: "SECRET-THOUGHT" },
              toolCall("bash", { command: "rg -n reaction src" }),
              textBlock("intermediate answer"),
            ],
            T0 + 3000,
          ) +
          line({
            type: "message",
            timestamp: iso(T0 + 3100),
            message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "TOOL-OUTPUT-SECRET" }] },
          }) +
          "this line is not json\n",
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  const content = r.lastContent();
  assert.ok(content, "something was pushed");
  assert.match(content, /🔧 bash: rg reaction …/);
  assert.doesNotMatch(content, /intermediate answer/, "the running frame carries no assistant text");
  assert.doesNotMatch(content, /MEMORY-SECRET/);
  assert.doesNotMatch(content, /WEBHOOK-PAYLOAD-SECRET/);
  assert.doesNotMatch(content, /SECRET-THOUGHT/);
  assert.doesNotMatch(content, /TOOL-OUTPUT-SECRET/);
  assert.doesNotMatch(content, /this line is not json/);
  // The FINAL card keeps BOTH: the steps panel content and the answer.
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.match(panelOf(card).elements[0].content, /🔧 bash: rg reaction …/);
  assert.equal(answerOf(card), "intermediate answer");
  const json = JSON.stringify(card);
  for (const secret of ["MEMORY-SECRET", "WEBHOOK-PAYLOAD-SECRET", "SECRET-THOUGHT", "TOOL-OUTPUT-SECRET"]) {
    assert.ok(!json.includes(secret), `the final card never leaks ${secret}`);
  }
});

test("an unchanged render across ticks pushes once; text-only growth is invisible, a new step pushes again", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" }), textBlock("partial answer")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  // Six polls with NOTHING new in the session file: the render is identical
  // every tick, so exactly one putContent may reach Feishu (no repaint loop).
  for (let i = 0; i < 6; i += 1) {
    await r.mirror.tick();
    r.advance(1500);
  }
  assert.equal(r.contents().length, 1, "identical frames are not re-sent");
  assert.equal(r.cardLogs.filter((l) => l.event === "card.updated").length, 1, "no card.updated spam");
  const firstSeq = r.calls.find((c) => c.op === "putContent").sequence;

  // Text-only growth: the running frame is steps-only, so the render is
  // IDENTICAL and the dedupe suppresses it — the answer waits for the final.
  files.get("target.jsonl").content += assistant([textBlock("more answer")], T0 + 12_000);
  files.get("target.jsonl").mtimeMs = T0 + 12_000;
  await r.mirror.tick();
  assert.equal(r.contents().length, 1, "text-only growth does not repaint a steps-only frame");

  // A new tool step is real growth: it pushes again with a fresh sequence.
  files.get("target.jsonl").content += assistant([toolCall("read", { path: "/b.ts" })], T0 + 15_000);
  files.get("target.jsonl").mtimeMs = T0 + 15_000;
  await r.mirror.tick();
  assert.equal(r.contents().length, 2, "a changed render still streams");
  assert.match(r.lastContent(), /🔧 read: \/b\.ts/);
  assert.doesNotMatch(r.lastContent(), /more answer/, "still no assistant text while running");
  const seqs = r.calls.filter((c) => c.op === "putContent").map((c) => c.sequence);
  assert.equal(seqs[1], firstSeq + 1, "the skipped ticks consumed no sequence numbers");
  r.mirror.stop();
});

test("MIRROR_INCLUDE_THINKING renders thinking as a capped progress line", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([{ type: "thinking", thinking: "pondering the answer" }], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files, mirrorOptions: { includeThinking: true } });
  await r.mirror.tick();
  assert.match(r.lastContent(), /thinking: pondering the answer/);
});

test("caps the rendered steps at maxSteps (newest kept); the running frame stays steps-only and small", async () => {
  const blocks = [];
  for (let i = 0; i < 20; i++) blocks.push(toolCall("bash", { command: `step-${i} --flag` }));
  blocks.push(textBlock("测".repeat(40_000))); // ~120KB of CJK: far over the 30KB card limit
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant(blocks, T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files }); // default maxSteps 12
  await r.mirror.tick();
  const content = r.lastContent();
  assert.ok(content, "the steps were pushed");
  assert.match(content, /8 earlier steps omitted/);
  assert.match(content, /🔧 bash ×12: step-19 …/, "the 12 shown bash steps merge into one line with the last hint");
  assert.doesNotMatch(content, /step-7/, "the omitted steps stay omitted");
  assert.doesNotMatch(content, /测/, "the running frame carries none of the long answer");
  assert.doesNotMatch(content, /truncated/, "no text to fit, no truncation marker");
  assert.ok(Buffer.byteLength(content, "utf8") <= CARD_MAX_BYTES);
  // The FINAL card still carries the (fitted) answer AND fits the byte limit.
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.match(answerOf(card), /测/);
  assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") <= CARD_MAX_BYTES);
});

test("tolerates a partial last line mid-write and picks it up once complete", async () => {
  const complete = assistant([textBlock("second turn")], T0 + 5000);
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([textBlock("first turn")], T0 + 3000) + complete.slice(0, 40),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  assert.match(r.lastContent(), /first turn/);
  assert.doesNotMatch(r.lastContent(), /second turn/);
  // the writer finishes the line
  files.get("target.jsonl").content += complete.slice(40);
  files.get("target.jsonl").mtimeMs = T0 + 6000;
  await r.mirror.tick();
  assert.match(r.lastContent(), /second turn/);
});

// ---------------------------------------------------------------------------
// RUNNING frames: steps only; the answer appears once, in the final card
// ---------------------------------------------------------------------------

test("steps + growing text: every running frame is steps-only; the final card keeps steps + answer", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" }), textBlock("partial answer")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.advance(1500);
  // The answer grows…
  files.get("target.jsonl").content += assistant([textBlock("more answer")], T0 + 5000);
  files.get("target.jsonl").mtimeMs = T0 + 5000;
  await r.mirror.tick();
  r.advance(1500);
  // …and a new step lands with yet more text.
  files.get("target.jsonl").content += assistant([toolCall("read", { path: "/a.ts" }), textBlock("even more")], T0 + 7000);
  files.get("target.jsonl").mtimeMs = T0 + 7000;
  await r.mirror.tick();
  const frames = r.contents();
  assert.equal(frames.length, 2, "text-only growth does not repaint; the new step does");
  for (const frame of frames) {
    assert.match(frame, /🔧 bash: ls/, "every running frame carries the steps");
    assert.doesNotMatch(frame, /partial answer|more answer|even more/, "no assistant text while running");
  }
  assert.match(frames.at(-1), /🔧 read: \/a\.ts/);
  // The final style-A card keeps BOTH the steps panel content and the answer.
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.equal(panelOf(card).elements[0].content, "🔧 bash: ls\n🔧 read: /a.ts");
  assert.equal(answerOf(card), "even more", "the last turn's text is the answer");
});

test("steps but no text: running frames show the steps (unchanged)", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" })], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  assert.equal(r.lastContent(), "🔧 bash: ls");
  r.advance(1500);
  files.get("target.jsonl").content += assistant([toolCall("read", { path: "/a.ts" })], T0 + 5000);
  files.get("target.jsonl").mtimeMs = T0 + 5000;
  await r.mirror.tick();
  assert.deepEqual(r.contents(), ["🔧 bash: ls", "🔧 bash: ls\n🔧 read: /a.ts"]);
});

test("consecutive same-tool steps merge in the running frame AND the final panel (owner's noisy bash run)", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          assistant(
            [
              toolCall("bash", { command: "date +%Y-%m-%d %H:%M" }),
              toolCall("bash", { command: "orca orchestration send --to bot:gh --chat new --body hello" }),
              toolCall("bash", { command: "orca automations edit 892781ed-1ab0-4212-9c3d-abcdef123456 --on pick" }),
              toolCall("read", { path: "/a.ts" }),
              toolCall("bash", { command: "npm test" }),
              toolCall("bash", { command: "tsc --noEmit" }),
            ],
            T0 + 3000,
          ),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  const expected = "🔧 bash ×3: orca automations edit …\n🔧 read: /a.ts\n🔧 bash ×2: tsc …";
  assert.equal(r.lastContent(), expected, "the running frame merges each same-tool run");
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.equal(panelOf(card).elements[0].content, expected, "the final panel matches the running frame line for line");
  assert.equal(panelOf(card).header.title.content, "执行过程 · 6 步", "the title counts the 6 REAL steps");
});

test("text and no steps: running frames keep streaming the growing text (deliberate fallback)", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("first")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  assert.equal(r.lastContent(), "first");
  r.advance(1500);
  files.get("target.jsonl").content += assistant([textBlock("second")], T0 + 5000);
  files.get("target.jsonl").mtimeMs = T0 + 5000;
  await r.mirror.tick();
  // Without steps the card would sit at 「正在回复…」 with nothing to show,
  // so the growing text keeps streaming — exactly today's behaviour.
  assert.deepEqual(r.contents(), ["first", "first\n\nsecond"]);
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  assert.equal(answerOf(r.finalCards().at(-1)), "second");
});

// ---------------------------------------------------------------------------
// Ownership: one writer per card
// ---------------------------------------------------------------------------

test("while the mirror owns the card, API updates are ignored; the mirror still renders", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("mirror text")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  assert.equal(r.cards.isMirrorOwned(r.cardId), true);
  const ignored = await r.cards.update(r.cardId, "agent tries to stream");
  assert.equal(ignored.pushed, false);
  assert.ok(r.cardLogs.some((l) => l.event === "card.update_mirror_ignored"));
  await r.mirror.tick();
  assert.match(r.lastContent(), /mirror text/);
  assert.doesNotMatch(r.lastContent(), /agent tries to stream/);
});

test("an external /card/final (or stop) wins: the mirror stands down without overwriting", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("mirror text")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  await r.cards.final(r.cardId, "agent final answer", "done");
  const putCardsBefore = r.finalCards().length;
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  assert.equal(r.cards.isMirrorOwned(r.cardId), false);
  assert.equal(r.finalCards().length, putCardsBefore, "the mirror did not repaint the finalized card");
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_stopped" && l.reason === "card_finalized_externally"));
});

// ---------------------------------------------------------------------------
// Ending the card
// ---------------------------------------------------------------------------

test("run completed: the card ends done with the step list + LAST assistant text, reaction settles", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          assistant([toolCall("bash", { command: "ls" }), textBlock("first turn")], T0 + 3000) +
          assistant([textBlock("LAST ANSWER")], T0 + 6000),
        mtimeMs: T0 + 7000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^完成/);
  assert.equal(finalCard.header.template, "green");
  // Style A: the steps live in the collapsed panel, the answer is one element.
  const panel = panelOf(finalCard);
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, "执行过程 · 1 步");
  assert.equal(panel.elements[0].content, "🔧 bash: ls");
  assert.equal(answerOf(finalCard), "LAST ANSWER");
  assert.deepEqual(r.finals, ["done"]);
  assert.equal(r.cards.isMirrorOwned(r.cardId), false);
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_final" && l.status === "done"));
});

test("run failed: the card ends failed with the reason", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("partial work")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "failed", error: "model refused" };
  await r.mirror.tick();
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^失败/);
  assert.match(answerOf(finalCard), /model refused/);
  assert.match(answerOf(finalCard), /partial work/);
  assert.deepEqual(r.finals, ["failed"]);
});

test("a session that stops growing ends the card (idle backstop)", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("the answer")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files, mirrorOptions: { idleEndMs: 5000 } });
  await r.mirror.tick();
  r.advance(6000);
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^完成/);
  assert.equal(answerOf(finalCard), "the answer");
});

test("idle with no answer text ends failed, never 正在回复…", async () => {
  const files = new Map([["target.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 4000 }]]);
  const r = await rig({ files, mirrorOptions: { idleEndMs: 5000 } });
  await r.mirror.tick();
  r.advance(6000);
  await r.mirror.tick();
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^失败/);
  assert.match(answerOf(finalCard), /without an answer/);
});

// ---------------------------------------------------------------------------
// Fallback: no session file within the discovery window
// ---------------------------------------------------------------------------

test("no file within ~10s: bridge.mirror_unavailable, the agent may drive the card again", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick();
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_unavailable"));
  assert.equal(r.cards.isMirrorOwned(r.cardId), false, "ownership released: today's behaviour is back");
  const pushed = await r.cards.update(r.cardId, "agent drives the card");
  assert.equal(pushed.pushed, true);
});

test("fallback still watches the run: a completed run finalizes the card from its output snapshot", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick(); // -> fallback
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^完成/);
  assert.equal(answerOf(finalCard), "final snapshot answer");
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_fallback_final"));
  assert.deepEqual(r.finals, ["done"]);
});

test("fallback: an agent-finalized card ends the watcher without a repaint", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick();
  await r.cards.final(r.cardId, "agent answer", "done");
  const before = r.finalCards().length;
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  assert.equal(r.finalCards().length, before);
});

test("fallback with no run ever named gives up after a grace period, leaving the card to the agent", async () => {
  const r = await rig({ files: new Map(), runs: [] });
  r.advance(10_001);
  await r.mirror.tick(); // -> fallback, run unknown
  r.advance(61_000);
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  assert.ok(r.logs.some((l) => l.event === "bridge.mirror_stopped" && l.reason === "run_unknown"));
  assert.equal(r.finalCards().length, 0);
});

test("fallback: a completed run with no output snapshot still finalizes with a non-empty body", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick(); // -> fallback
  r.runList[0] = { ...RUN, status: "completed", output: undefined };
  await r.mirror.tick();
  assert.equal(r.mirror.active, false);
  const body = answerOf(r.finalCards().at(-1));
  assert.ok(body.trim().length > 0, "the card body is not empty");
  assert.match(body, /without text/);
  assert.deepEqual(r.finals, ["done"]);
});

test("fallback: a whitespace-only output snapshot is treated as no text, not an empty card", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed", output: "  \n " };
  await r.mirror.tick();
  const body = answerOf(r.finalCards().at(-1));
  assert.ok(body.trim().length > 0);
  assert.match(body, /without text/);
});

test("fallback: a stopped run without output ends with a neutral stopped line", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "cancelled", output: undefined };
  await r.mirror.tick();
  const finalCard = r.finalCards().at(-1);
  assert.equal(finalCard.header.title.content, "已停止");
  assert.ok(answerOf(finalCard).trim().length > 0);
  assert.match(answerOf(finalCard), /stopped without text/);
});

test("fallback: a whitespace-only error still names the failure", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "failed", error: "   ", output: undefined };
  await r.mirror.tick();
  const body = answerOf(r.finalCards().at(-1));
  assert.match(body, /\*\*Run failed\*\*: the Orca run failed/);
});

test("fallback preserves an agent-streamed body instead of overwriting it with the neutral line", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick(); // -> fallback, ownership released
  const pushed = await r.cards.update(r.cardId, "the agent's real streamed answer");
  assert.equal(pushed.pushed, true);
  r.runList[0] = { ...RUN, status: "completed", output: undefined }; // tool-only run, no snapshot
  await r.mirror.tick();
  const body = answerOf(r.finalCards().at(-1));
  assert.match(body, /the agent's real streamed answer/);
  assert.doesNotMatch(body, /without text/);
});

test("fallback failed run keeps the agent-streamed body under the reason", async () => {
  const r = await rig({ files: new Map() });
  r.advance(10_001);
  await r.mirror.tick();
  await r.cards.update(r.cardId, "partial streamed work");
  r.runList[0] = { ...RUN, status: "failed", error: "model refused", output: undefined };
  await r.mirror.tick();
  const body = answerOf(r.finalCards().at(-1));
  assert.match(body, /\*\*Run failed\*\*: model refused/);
  assert.match(body, /partial streamed work/);
});

test("mirrored final: a tool-only run with no output snapshot ends on its progress, never empty", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" })], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed", output: undefined };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.match(panelOf(card).elements[0].content, /🔧 bash: ls/);
  assert.match(answerOf(card), /without text/, "the neutral line still names the missing answer");
});

test("mirrored final: a run with no transcript content at all ends on a neutral line", async () => {
  const files = new Map([["target.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 4000 }]]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed", output: undefined };
  await r.mirror.tick();
  const body = answerOf(r.finalCards().at(-1));
  assert.ok(body.trim().length > 0);
  assert.match(body, /without text/);
});

test("mirrored final keeps the step list above the answer (regression: steps were dropped)", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          assistant([toolCall("bash", { command: "ls" }), toolCall("read", { path: "/a.ts" })], T0 + 3000) +
          assistant([textBlock("FINAL ANSWER")], T0 + 6000),
        mtimeMs: T0 + 7000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.equal(card.header.template, "green");
  const panel = panelOf(card);
  assert.equal(panel.expanded, false, "the steps panel is collapsed by default");
  assert.equal(panel.elements[0].content, "🔧 bash: ls\n🔧 read: /a.ts");
  assert.equal(answerOf(card), "FINAL ANSWER");
  assert.ok(card.body.elements.indexOf(panel) < card.body.elements.findIndex((e) => e.tag === "markdown" && !e.text_size), "the panel sits above the answer");
});

test("mirrored final: a no-step turn renders the answer alone, no stray divider", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([textBlock("PLAIN ANSWER")], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.equal(answerOf(card), "PLAIN ANSWER");
  assert.equal(panelOf(card), undefined, "no panel without steps");
  assert.ok(!answerOf(card).includes("---"), "no divider without steps");
});

test("mirrored final: a step-only turn shows its steps, never an empty card", async () => {
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" })], T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed", output: undefined };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.match(panelOf(card).elements[0].content, /🔧 bash: ls/);
  assert.match(answerOf(card), /without text/, "the neutral line still names the missing answer");
});

test("mirrored final: a failed run keeps the reason prefix AND the step list", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" }), textBlock("partial work")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "failed", error: "model refused" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.equal(card.header.template, "red");
  assert.match(answerOf(card), /\*\*Run failed\*\*: model refused/);
  assert.match(answerOf(card), /partial work/);
  assert.match(panelOf(card).elements[0].content, /🔧 bash: ls/);
});

test("mirrored final: many long steps + a long answer stay under the card byte limit", async () => {
  // Size the answer so it fits alone but NOT together with the full step
  // panel: the budget must drop the oldest steps, never cut the answer.
  const chrome = Buffer.byteLength(
    JSON.stringify(buildFinalCard({ status: "done", elapsedMs: 0, sessionTitle: RUN.title, answer: "" })),
  );
  const answer = "A".repeat(CARD_MAX_BYTES - chrome - cardByteSize("") - 1200);
  const tools = Array.from({ length: 30 }, (_, i) => toolCall("bash", { command: `step-${i}-${"x".repeat(150)}` }));
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant(tools, T0 + 3000) + assistant([textBlock(answer)], T0 + 6000),
        mtimeMs: T0 + 7000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  const bytes = Buffer.byteLength(JSON.stringify(card), "utf8");
  assert.ok(bytes <= CARD_MAX_BYTES, `final card ${bytes}B > ${CARD_MAX_BYTES}B`);
  assert.ok(answerOf(card).endsWith(answer), "the answer is never cut to make room for steps");
  const panel = panelOf(card).elements[0].content;
  assert.match(panel, /step-29-/, "the newest step survives");
  assert.doesNotMatch(panel, /step-18-/, "the oldest shown step was dropped for budget");
  assert.match(panel, /earlier steps omitted/);
});

test("mirrored final: header/footer carry the real elapsed, the session file's model and title", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          line({
            type: "message",
            timestamp: iso(T0 + 3000),
            message: { role: "assistant", model: "qwen-4-max", content: [toolCall("bash", { command: "ls" }), textBlock("ANSWER")] },
          }),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files, mirrorOptions: { botName: "gh" } });
  await r.mirror.tick();
  r.advance(12_400);
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const card = r.finalCards().at(-1);
  assert.equal(card.header.title.content, "gh · 完成 · 12.4s · 1 步");
  const footer = card.body.elements.at(-1);
  assert.equal(footer.text_size, "notation");
  // No usage entry in the file → no 上下文 item (no placeholder), one log line.
  assert.match(footer.content, /<font color='grey'>用时 12\.4s · Feishu: answer @mention run 4 · qwen-4-max<\/font>/);
  const unavailable = r.logs.filter((l) => l.event === "bridge.context_usage_unavailable");
  assert.equal(unavailable.length, 1);
  assert.match(unavailable[0].reason, /no usage entry/);
});

test("mirrored final: the footer carries 上下文 from the attached file's last usage", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          line({ type: "model_change", timestamp: iso(T0 + 1600), provider: "devpilot", modelId: "deepseek-v4-1-flash" }) +
          line({
            type: "message",
            timestamp: iso(T0 + 3000),
            message: {
              role: "assistant",
              model: "deepseek-v4-1-flash",
              usage: { input: 938, output: 938, cacheRead: 251_724, cacheWrite: 0, totalTokens: 253_600 },
              content: [toolCall("bash", { command: "ls" }), textBlock("ANSWER")],
            },
          }),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files, mirrorOptions: { botName: "gh" } });
  await r.mirror.tick();
  r.advance(12_400);
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const footer = r.finalCards().at(-1).body.elements.at(-1);
  assert.match(footer.content, /<font color='grey'>用时 12\.4s · 上下文 253\.6k · Feishu: answer @mention run 4 · deepseek-v4-1-flash<\/font>/);
  assert.equal(r.logs.filter((l) => l.event === "bridge.context_usage_unavailable").length, 0);
});

test("mirrored final: usage older than the forward → no 上下文 item, one log line", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content:
          sessionHead(RUN.title) +
          line({
            type: "message",
            timestamp: iso(T0 - 60_000), // a previous run's usage, resumed history
            message: { role: "assistant", model: "m", usage: { totalTokens: 999_000 }, content: [textBlock("OLD")] },
          }) +
          assistant([textBlock("ANSWER")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files });
  await r.mirror.tick();
  r.advance(5000);
  r.runList[0] = { ...RUN, status: "completed" };
  await r.mirror.tick();
  const footer = r.finalCards().at(-1).body.elements.at(-1);
  assert.doesNotMatch(footer.content, /上下文/);
  const unavailable = r.logs.filter((l) => l.event === "bridge.context_usage_unavailable");
  assert.equal(unavailable.length, 1);
  assert.match(unavailable[0].reason, /older than the turn/);
});

// ---------------------------------------------------------------------------
// readContextUsage: the shared session-file usage lookup (discovery mode)
// ---------------------------------------------------------------------------

const usageEntry = (ts, usage, model) =>
  line({ type: "message", timestamp: iso(ts), message: { role: "assistant", ...(model ? { model } : {}), usage, content: [textBlock("x")] } });

test("readContextUsage: exact title match, fresh usage, model from the last model_change", async () => {
  const files = new Map([
    ["unrelated.jsonl", { content: sessionHead("Other chat") + usageEntry(T0 + 9000, { totalTokens: 1 }), mtimeMs: T0 + 9000 }],
    [
      "home.jsonl",
      {
        content:
          sessionHead("Home") +
          line({ type: "model_change", timestamp: iso(T0 + 100), modelId: "old-model" }) +
          usageEntry(T0 + 2000, { totalTokens: 100_000 }, "old-model") +
          line({ type: "model_change", timestamp: iso(T0 + 2500), modelId: "deepseek-v4-1-flash" }) +
          usageEntry(T0 + 3000, { input: 600, cacheRead: 253_000, cacheWrite: 0, totalTokens: 253_600 }, "deepseek-v4-1-flash"),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.deepEqual(result, { ok: true, tokens: 253_600, model: "deepseek-v4-1-flash" });
});

test("readContextUsage: no totalTokens → input + cacheRead + cacheWrite; no model_change → assistant model", async () => {
  const files = new Map([
    ["home.jsonl", { content: sessionHead("Home") + usageEntry(T0 + 3000, { input: 600, cacheRead: 253_000, cacheWrite: 0 }, "m-assistant"), mtimeMs: T0 + 4000 }],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.deepEqual(result, { ok: true, tokens: 253_600, model: "m-assistant" });
});

test("readContextUsage: no matching file / no title / unreadable dir → ok:false with a reason", async () => {
  const files = new Map([["other.jsonl", { content: sessionHead("Other"), mtimeMs: T0 }]]);
  const absent = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.equal(absent.ok, false);
  assert.match(absent.reason, /no session file named/);
  const noTitle = await readContextUsage({ sessionsDir: "/sessions", title: "  ", turnStartMs: T0, fs: fakeFs(files) });
  assert.equal(noTitle.ok, false);
  const unreadable = await readContextUsage({
    sessionsDir: "/sessions", title: "Home", turnStartMs: T0,
    fs: { list: async () => { throw new Error("ENOENT"); }, read: async () => Buffer.alloc(0) },
  });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.reason, /unreadable/);
});

test("readContextUsage: two files share the title → ambiguous, omitted (no guess)", async () => {
  const files = new Map([
    ["a.jsonl", { content: sessionHead("Home") + usageEntry(T0 + 3000, { totalTokens: 1000 }), mtimeMs: T0 + 4000 }],
    ["b.jsonl", { content: sessionHead("Home") + usageEntry(T0 + 3500, { totalTokens: 2000 }), mtimeMs: T0 + 5000 }],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /ambiguous/);
});

test("readContextUsage: THREE same-title files, one fresh → the fresh file wins (freshness before ambiguity)", async () => {
  // The live "Home" shape: rotated chats leave namesake files. The fresh file
  // is NOT the newest by mtime — freshness, not recency, must pick it.
  const files = new Map([
    ["stale-newest.jsonl", { content: sessionHead("Home") + usageEntry(T0 - 60_000, { totalTokens: 999_000 }), mtimeMs: T0 + 9000 }],
    ["no-usage.jsonl", { content: sessionHead("Home") + assistant([textBlock("hi")], T0 + 2000), mtimeMs: T0 + 5000 }],
    [
      "live.jsonl",
      {
        content:
          sessionHead("Home") +
          line({ type: "model_change", timestamp: iso(T0 + 100), modelId: "deepseek-v4-1-flash" }) +
          usageEntry(T0 + 3000, { totalTokens: 253_600 }, "deepseek-v4-1-flash"),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.deepEqual(result, { ok: true, tokens: 253_600, model: "deepseek-v4-1-flash" });
});

test("readContextUsage: three same-title files ALL stale → omitted with the survivor count", async () => {
  const files = new Map([
    ["a.jsonl", { content: sessionHead("Home") + usageEntry(T0 - 60_000, { totalTokens: 1000 }), mtimeMs: T0 + 9000 }],
    ["b.jsonl", { content: sessionHead("Home") + usageEntry(T0 - 120_000, { totalTokens: 2000 }), mtimeMs: T0 + 5000 }],
    ["c.jsonl", { content: sessionHead("Home") + usageEntry(T0 - 180_000, { totalTokens: 3000 }), mtimeMs: T0 + 4000 }],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no fresh candidate among 3 same-title files/);
  assert.match(result.reason, /older than the turn/);
});

test("readContextUsage: three same-title files, TWO fresh → still ambiguous, omitted", async () => {
  const files = new Map([
    ["a.jsonl", { content: sessionHead("Home") + usageEntry(T0 - 60_000, { totalTokens: 1000 }), mtimeMs: T0 + 9000 }],
    ["b.jsonl", { content: sessionHead("Home") + usageEntry(T0 + 3000, { totalTokens: 2000 }), mtimeMs: T0 + 5000 }],
    ["c.jsonl", { content: sessionHead("Home") + usageEntry(T0 + 3500, { totalTokens: 3000 }), mtimeMs: T0 + 4000 }],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /ambiguous: 2 fresh session files/);
});

test("readContextUsage: newest usage older than the turn → ok:false (stale, not reported)", async () => {
  const files = new Map([
    ["home.jsonl", { content: sessionHead("Home") + usageEntry(T0 - 60_000, { totalTokens: 500_000 }), mtimeMs: T0 + 4000 }],
  ]);
  const result = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(files) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /older than the turn/);
});

test("readContextUsage: no usage at all / untimestamped usage → ok:false, never a guess", async () => {
  const noUsage = new Map([["home.jsonl", { content: sessionHead("Home") + assistant([textBlock("hi")], T0 + 3000), mtimeMs: T0 + 4000 }]]);
  const a = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(noUsage) });
  assert.equal(a.ok, false);
  assert.match(a.reason, /no usage entry/);
  const noTs = new Map([
    ["home.jsonl", { content: sessionHead("Home") + line({ type: "message", message: { role: "assistant", usage: { totalTokens: 5 }, content: [] } }), mtimeMs: T0 + 4000 }],
  ]);
  const b = await readContextUsage({ sessionsDir: "/sessions", title: "Home", turnStartMs: T0, fs: fakeFs(noTs) });
  assert.equal(b.ok, false);
  assert.match(b.reason, /no timestamp/);
});

test("stop button during a mirrored run: style-A stopped card with the live steps; the mirror stands down", async () => {
  const files = new Map([
    [
      "target.jsonl",
      {
        content: sessionHead(RUN.title) + assistant([toolCall("bash", { command: "ls" }), textBlock("partial")], T0 + 3000),
        mtimeMs: T0 + 4000,
      },
    ],
  ]);
  const r = await rig({ files, mirrorOptions: { botName: "gh" } });
  await r.mirror.tick(); // attach + render the step and partial text
  const result = await r.cards.handleStop({ action: STOP_ACTION, reply_to_message_id: "om_mention", card_id: r.cardId });
  assert.ok(result);
  assert.equal(result.card.header.template, "grey");
  assert.equal(result.card.header.title.content, "gh · 已停止");
  assert.match(panelOf(result.card).elements[0].content, /🔧 bash: ls/);
  assert.equal(answerOf(result.card), "partial");
  await r.mirror.tick();
  assert.equal(r.mirror.active, false, "the mirror stood down");
  assert.equal(r.finalCards().length, 1, "the mirror did not repaint the stopped card");
});

// ---------------------------------------------------------------------------
// The mirrored flag in the webhook body
// ---------------------------------------------------------------------------

const SECRET = "test-secret-0123456789";
const payload = {
  chat_id: "oc_chat",
  message_id: "om_mention",
  root_id: "om_root",
  sender_name: "Alice",
  sender_open_id: "ou_alice",
  chat_type: "group",
  text: "hi",
};

let webhook;
let webhookUrl;
let captured;

before(async () => {
  webhook = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
  });
  await new Promise((resolve) => webhook.listen(0, "127.0.0.1", resolve));
  webhookUrl = `http://127.0.0.1:${webhook.address().port}/webhook`;
});

after(() => new Promise((resolve) => webhook.close(resolve)));

test("mirrored:true rides in the body next to card_id", async () => {
  await forwardMentionWithCard({
    webhookUrl,
    secret: SECRET,
    payload,
    log: () => {},
    createCard: async () => ({ cardId: "card-pre", messageId: "om_card" }),
    mirrored: true,
  });
  assert.equal(captured.card_id, "card-pre");
  assert.equal(captured.mirrored, true);
});

test("no mirrored key without the flag, and none when the pre-create failed", async () => {
  await forwardMentionWithCard({
    webhookUrl,
    secret: SECRET,
    payload,
    log: () => {},
    createCard: async () => ({ cardId: "card-pre" }),
  });
  assert.equal("mirrored" in captured, false);

  await forwardMentionWithCard({
    webhookUrl,
    secret: SECRET,
    payload,
    log: () => {},
    createCard: async () => {
      throw new Error("cardkit down");
    },
    mirrored: true,
  });
  assert.equal("card_id" in captured, false);
  assert.equal("mirrored" in captured, false, "no card to mirror into: the run creates its own");
});

test("mirrored:true only when the resolver confirmed the session file; absent otherwise", async () => {
  const base = { webhookUrl, secret: SECRET, payload, log: () => {}, createCard: async () => ({ cardId: "card-pre" }) };
  await forwardMentionWithCard({ ...base, resolveMirrored: async () => true });
  assert.equal(captured.card_id, "card-pre");
  assert.equal(captured.mirrored, true, "session file resolved: the promise is safe");

  await forwardMentionWithCard({ ...base, resolveMirrored: async () => false });
  assert.equal(captured.card_id, "card-pre");
  assert.equal("mirrored" in captured, false, "no resolved file: the run drives the card itself");
});

test("a rejecting resolver sends no mirrored flag, and overrides a stale static flag", async () => {
  const base = { webhookUrl, secret: SECRET, payload, log: () => {}, createCard: async () => ({ cardId: "card-pre" }) };
  await forwardMentionWithCard({
    ...base,
    resolveMirrored: async () => {
      throw new Error("CLI down");
    },
  });
  assert.equal("mirrored" in captured, false);

  await forwardMentionWithCard({ ...base, mirrored: true, resolveMirrored: async () => false });
  assert.equal("mirrored" in captured, false, "the resolver wins over the static flag");
});

test("the resolver is skipped when the pre-create failed: no card, no mirrored", async () => {
  let resolverCalled = false;
  await forwardMentionWithCard({
    webhookUrl,
    secret: SECRET,
    payload,
    log: () => {},
    createCard: async () => {
      throw new Error("cardkit down");
    },
    resolveMirrored: async () => {
      resolverCalled = true;
      return true;
    },
  });
  assert.equal(resolverCalled, false);
  assert.equal("card_id" in captured, false);
  assert.equal("mirrored" in captured, false);
});

// ---------------------------------------------------------------------------
// Hard backstop: a card can never sit at 正在回复… forever
// ---------------------------------------------------------------------------

/** CardService + StaleCardBackstop on fakes, no mirror (the orphan case). */
async function backstopRig({ staleMs, stopMirror, api: apiOverride } = {}) {
  const { calls, api } = fakeApi();
  const cards = new CardService({ api: apiOverride ?? api, log: () => {} });
  const state = await cards.create({ chatId: "oc_chat", replyToMessageId: "om_mention" });
  const clock = { now: T0 };
  const logs = [];
  const finals = [];
  const backstop = new StaleCardBackstop({
    cardId: state.cardId,
    forwardTimeMs: T0,
    cards,
    ...(staleMs !== undefined ? { staleMs } : {}),
    now: () => clock.now,
    log: (event, data) => logs.push({ event, ...data }),
    onFinal: () => finals.push("done"),
    ...(stopMirror ? { stopMirror } : {}),
  });
  return {
    cards,
    cardId: state.cardId,
    calls,
    backstop,
    logs,
    finals,
    clock,
    finalCards: () => calls.filter((c) => c.op === "putCard").map((c) => c.card),
  };
}

test("stale backstop: a card still running MIRROR_STALE_MS after its forward ends done with the note", async () => {
  const r = await backstopRig({ staleMs: 600_000 });
  r.clock.now = T0 + 599_000;
  await r.backstop.tick();
  assert.equal(r.backstop.active, true, "not stale yet");
  assert.equal(r.finalCards().length, 0);
  r.clock.now = T0 + 600_000;
  await r.backstop.tick();
  assert.equal(r.backstop.active, false);
  const finalCard = r.finalCards().at(-1);
  assert.match(finalCard.header.title.content, /^完成/);
  assert.equal(finalCard.header.template, "green");
  assert.match(answerOf(finalCard), /实时镜像未接入/);
  assert.deepEqual(r.finals, ["done"]);
  assert.ok(r.logs.some((l) => l.event === "bridge.card_stale_final"));
  assert.equal(r.cards.get(r.cardId).status, "done");
});

test("stale backstop default window is 10 minutes", async () => {
  assert.equal(DEFAULT_MIRROR_STALE_MS, 600_000);
  const r = await backstopRig();
  r.clock.now = T0 + 599_999;
  await r.backstop.tick();
  assert.equal(r.backstop.active, true);
  r.clock.now = T0 + 600_000;
  await r.backstop.tick();
  assert.equal(r.backstop.active, false);
  assert.equal(r.finalCards().length, 1);
});

test("stale backstop: a card finalized earlier ends the watch without a repaint", async () => {
  const r = await backstopRig({ staleMs: 600_000 });
  await r.cards.final(r.cardId, "the run answered", "done");
  const before = r.finalCards().length;
  r.clock.now = T0 + 700_000;
  await r.backstop.tick();
  assert.equal(r.backstop.active, false);
  assert.equal(r.finalCards().length, before, "no repaint of a finalized card");
  assert.deepEqual(r.finals, []);
});

test("stale backstop keeps partial streamed content and appends the note", async () => {
  const r = await backstopRig({ staleMs: 600_000 });
  await r.cards.update(r.cardId, "partial answer before the stall");
  r.clock.now = T0 + 600_000;
  await r.backstop.tick();
  const body = answerOf(r.finalCards().at(-1));
  assert.match(body, /partial answer before the stall/);
  assert.match(body, /实时镜像未接入/);
});

test("stale backstop stops the live mirror before finalizing, and retries a failed final", async () => {
  let stopped = 0;
  let failOnce = true;
  const { api } = fakeApi();
  const wrapped = {
    ...api,
    putCard: async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("cardkit blip");
      }
      return api.putCard(...args);
    },
  };
  const r = await backstopRig({ staleMs: 600_000, stopMirror: () => stopped++, api: wrapped });
  r.clock.now = T0 + 600_000;
  await r.backstop.tick();
  assert.equal(stopped, 1, "the mirror was stood down first");
  assert.equal(r.backstop.active, true, "a failed final is retried");
  assert.ok(r.logs.some((l) => l.event === "bridge.card_stale_final_failed"));
  await r.backstop.tick();
  assert.equal(r.backstop.active, false);
  assert.equal(r.cards.get(r.cardId).status, "done");
  assert.deepEqual(r.finals, ["done"]);
});

test("orphaned card (mirror gave up, the run was told not to finalize): the backstop ends it", async () => {
  // The live bug: mirrored:true went out, the mirror never attached, the run
  // never finalized — the card sat at 正在回复… until the owner looked at it.
  const r = await rig({ files: new Map(), runs: [] });
  r.advance(10_001);
  await r.mirror.tick(); // -> fallback
  r.advance(61_000);
  await r.mirror.tick(); // -> run_unknown, mirror ended, card still running
  assert.equal(r.mirror.active, false);
  assert.equal(r.cards.get(r.cardId).status, "running");
  const backstop = new StaleCardBackstop({
    cardId: r.cardId,
    forwardTimeMs: T0,
    cards: r.cards,
    staleMs: 600_000,
    now: () => T0 + 600_000,
    log: () => {},
    stopMirror: () => r.mirror.stop(),
  });
  await backstop.tick();
  assert.equal(r.cards.get(r.cardId).status, "done");
  const finalCard = r.finalCards().at(-1);
  assert.match(answerOf(finalCard), /实时镜像未接入/);
});

// ---------------------------------------------------------------------------
// The prompt the run follows: README §4 and setup guidance carry the mirror rule
// ---------------------------------------------------------------------------

const README = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8");

test("README §4's prompt carries the mirrored rule and both pick flags", () => {
  assert.match(README, /mirrored: true, the bridge is mirroring your run/);
  assert.match(README, /do NOT POST \/card\/update or \/card\/final yourself/);
  assert.match(README, /body\.mirrored,body\.rotate/, "the --on pick list hands both flags to the run");
});

test("setup's automation guidance prints body.mirrored and the mirror rule", async () => {
  const { printAutomationCommand } = await import("../src/setup.ts");
  const lines = [];
  printAutomationCommand((line) => lines.push(line));
  const text = lines.join("\n");
  assert.match(text, /body\.mirrored/, "the printed --on pick list includes the mirror flag");
  assert.match(text, /mirrored:true/, "the guidance names the mirror trigger");
  assert.match(text, /NOT POST \/card\/update/, "the guidance says the run must not stream when mirrored");
});

// ---------------------------------------------------------------------------
// Config + pure helpers
// ---------------------------------------------------------------------------

const REQUIRED_ENV = {
  FEISHU_APP_ID: "cli_x",
  FEISHU_APP_SECRET: "s",
  ORCA_WEBHOOK_URL: "https://orca.example/hook",
  BRIDGE_SECRET: "secret",
};

test("mirror config defaults: on, 1500ms, 12 steps, thinking off, 90s idle, 10min stale, gh bot folder", () => {
  const config = loadConfig(REQUIRED_ENV);
  assert.equal(config.mirrorEnabled, true);
  assert.equal(config.mirrorPollMs, 1500);
  assert.equal(config.mirrorMaxSteps, 12);
  assert.equal(config.mirrorIncludeThinking, false);
  assert.equal(config.mirrorIdleMs, 90_000);
  assert.equal(config.mirrorStaleMs, 600_000);
  assert.match(config.mirrorBotCwd, /\.orca\/bots\/gh$/);
});

test("mirror config overrides and validation", () => {
  const config = loadConfig({
    ...REQUIRED_ENV,
    MIRROR_RUN: "off",
    MIRROR_POLL_MS: "2000",
    MIRROR_MAX_STEPS: "5",
    MIRROR_INCLUDE_THINKING: "on",
    MIRROR_IDLE_MS: "30000",
    MIRROR_STALE_MS: "1200000",
    MIRROR_BOT_CWD: "/tmp/bot",
  });
  assert.equal(config.mirrorEnabled, false);
  assert.equal(config.mirrorPollMs, 2000);
  assert.equal(config.mirrorMaxSteps, 5);
  assert.equal(config.mirrorIncludeThinking, true);
  assert.equal(config.mirrorIdleMs, 30_000);
  assert.equal(config.mirrorStaleMs, 1_200_000);
  assert.equal(config.mirrorBotCwd, "/tmp/bot");
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_POLL_MS: "abc" }), /MIRROR_POLL_MS/);
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_MAX_STEPS: "0" }), /MIRROR_MAX_STEPS/);
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_RUN: "maybe" }), /MIRROR_RUN/);
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_STALE_MS: "9999" }), /MIRROR_STALE_MS/);
});

test("sessionsDirForCwd matches pi's directory naming", () => {
  assert.equal(
    sessionsDirForCwd("/Users/suwenguang/.orca/bots/gh", "/Users/suwenguang"),
    "/Users/suwenguang/.pi/agent/sessions/--Users-suwenguang-.orca-bots-gh--",
  );
});

test("compactToolHint: command + first meaningful arg, collapsed ids/paths, 60-char cap, empty args", () => {
  assert.equal(compactToolHint({ command: "rg -n reaction src", path: "/x" }), "rg reaction …");
  assert.equal(compactToolHint({ command: "ls\n  -la   /tmp" }), "ls /tmp …");
  assert.equal(compactToolHint({ command: "date +%Y-%m-%d %H:%M" }), "date +%Y-%m-%d %H:%M");
  assert.equal(compactToolHint({ command: "npm run check" }), "npm run check");
  assert.equal(compactToolHint({ path: "/a/b.ts" }), "/a/b.ts");
  assert.equal(compactToolHint({ command: "x".repeat(300) }).length, 60);
  assert.equal(compactToolHint({ n: 3 }), '{"n":3}');
  assert.equal(compactToolHint(undefined), "");
});

test("compactToolHint: long ids/uuids/paths collapse to …, a lone path keeps its basename", () => {
  assert.equal(
    compactToolHint({ command: "orca automations edit 892781ed-1ab0-4212-9c3d-abcdef123456 --on pick" }),
    "orca automations edit …",
  );
  assert.equal(
    compactToolHint({ command: "orca orchestration send --to bot:gh --chat new --body hello" }),
    "orca orchestration send …",
  );
  assert.equal(compactToolHint({ command: "cd /Users/suwenguang/orca/workspaces/orca-feishu-bridge/isonade" }), "cd …");
  assert.equal(
    compactToolHint({ path: "/Users/suwenguang/orca/workspaces/orca-feishu-bridge/isonade/src/card.ts" }),
    "…/card.ts",
  );
  assert.equal(compactToolHint({ command: "git log --format=%H abcdef0123456789abcdef0123456789abcdef01" }), "git log …");
  // Every hint stays within the ~60-char display cap.
  for (const args of [
    { command: `echo ${"id".repeat(80)}` },
    { command: "orca automations edit 892781ed-1ab0-4212-9c3d-abcdef123456" },
    { path: `/Users/suwenguang/${"dir/".repeat(30)}file.ts` },
    { query: "q".repeat(200) },
  ]) {
    assert.ok(compactToolHint(args).length <= 60, JSON.stringify(args));
  }
});

test("sessionInfoName reads the name from the head and tolerates a partial tail", () => {
  const head = Buffer.from(sessionHead("Feishu: answer @mention run 4") + '{"type":"message","timest');
  assert.equal(sessionInfoName(head), "Feishu: answer @mention run 4");
  assert.equal(sessionInfoName(Buffer.from(line({ type: "session" }))), undefined);
});

test("renderMirrorBody: progress only, text only, and the step cap marker", () => {
  const steps = [{ name: "bash", hint: "ls" }, { name: "read", hint: "/a.ts" }];
  assert.equal(renderMirrorBody({ steps, texts: [], maxSteps: 12 }), "🔧 bash: ls\n🔧 read: /a.ts");
  assert.equal(renderMirrorBody({ steps: [], texts: ["answer"], maxSteps: 12 }), "answer");
  const capped = renderMirrorBody({ steps, texts: ["answer"], maxSteps: 1 });
  assert.match(capped, /1 earlier steps omitted/);
  assert.match(capped, /🔧 read: \/a\.ts/);
  assert.doesNotMatch(capped, /bash: ls/);
  assert.match(capped, /---\n\nanswer/);
});

test("renderMirrorBody and buildFinalCard agree on merged step lines (both reply paths)", () => {
  const steps = [
    { name: "bash", hint: "date +%Y-%m-%d" },
    { name: "bash", hint: "orca orchestration send …" },
    { name: "bash", hint: "orca automations edit …" },
    { name: "read", hint: "src/card.ts" },
    { name: "bash", hint: "npm test" },
    { name: "bash", hint: "tsc --noEmit" },
  ];
  const expected = "🔧 bash ×3: orca automations edit …\n🔧 read: src/card.ts\n🔧 bash ×2: tsc --noEmit";
  assert.equal(renderMirrorBody({ steps, texts: [], maxSteps: 12 }), expected);
  const card = buildFinalCard({ status: "done", steps, answer: "ok", maxSteps: 12 });
  assert.equal(panelOf(card).elements[0].content, expected, "the final style-A panel uses the same line format");
  assert.equal(panelOf(card).header.title.content, "执行过程 · 6 步");
  // The cap behaves identically on both paths: real steps sliced, marker counts real steps.
  const cappedBody = renderMirrorBody({ steps, texts: [], maxSteps: 3 });
  const cappedCard = buildFinalCard({ status: "done", steps, answer: "ok", maxSteps: 3 });
  assert.equal(cappedBody, "…(3 earlier steps omitted)\n🔧 read: src/card.ts\n🔧 bash ×2: tsc --noEmit");
  assert.equal(panelOf(cappedCard).elements[0].content, cappedBody);
  assert.equal(panelOf(cappedCard).header.title.content, "执行过程 · 3 步");
});