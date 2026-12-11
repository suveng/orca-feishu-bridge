/**
 * Run mirror (src/run-mirror.ts): after a forward, the bridge tails the run's
 * pi session JSONL and renders PROGRESS + INTERMEDIATE text into the card it
 * pre-created. All fakes: in-memory session files, a fake clock, a fake card
 * API and a fake `automations runs` lookup — no real bot folder, no Orca, no
 * Feishu. Covers: picking the file by session_info.name (ignoring newer
 * unrelated files), resumed-session history, the /new rotated chat (session
 * named after the chat title, not a run title), rendering rules (tool steps +
 * assistant text; never thinking/system/user by default), step and size caps,
 * partial last line mid-write, ownership vs the API writer, run end (status,
 * idle, external final) and the no-file fallback.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CARD_MAX_BYTES } from "../src/card.ts";
import { CardService } from "../src/card-kit.ts";
import { loadConfig } from "../src/config.ts";
import { forwardMentionWithCard } from "../src/forwarder.ts";
import {
  compactToolHint,
  createOrcaChatTitleLookup,
  renderMirrorBody,
  RunMirror,
  sessionInfoName,
  sessionsDirForCwd,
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
// Rendering rules
// ---------------------------------------------------------------------------

test("renders tool steps + assistant text; never thinking, system, user or tool output", async () => {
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
  assert.match(content, /🔧 bash: rg -n reaction src/);
  assert.match(content, /intermediate answer/);
  assert.doesNotMatch(content, /MEMORY-SECRET/);
  assert.doesNotMatch(content, /WEBHOOK-PAYLOAD-SECRET/);
  assert.doesNotMatch(content, /SECRET-THOUGHT/);
  assert.doesNotMatch(content, /TOOL-OUTPUT-SECRET/);
  assert.doesNotMatch(content, /this line is not json/);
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

test("caps the rendered steps at maxSteps (newest kept) and fits the card size", async () => {
  const blocks = [];
  for (let i = 0; i < 20; i++) blocks.push(toolCall("bash", { command: `step-${i} --flag` }));
  blocks.push(textBlock("测".repeat(40_000))); // ~120KB of CJK: far over the 30KB card limit
  const files = new Map([
    ["target.jsonl", { content: sessionHead(RUN.title) + assistant(blocks, T0 + 3000), mtimeMs: T0 + 4000 }],
  ]);
  const r = await rig({ files }); // default maxSteps 12
  await r.mirror.tick();
  const content = r.lastContent();
  assert.ok(content, "the oversized body was fitted and pushed, not skipped");
  assert.match(content, /8 earlier steps omitted/);
  assert.match(content, /step-19 --flag/);
  assert.doesNotMatch(content, /step-7 --flag/);
  assert.match(content, /truncated: \d+ more characters/);
  assert.ok(Buffer.byteLength(content, "utf8") <= CARD_MAX_BYTES);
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

test("run completed: the card ends done with the LAST assistant text, reaction settles", async () => {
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
  assert.equal(finalCard.header.title.content, "回复");
  assert.equal(finalCard.header.template, "green");
  assert.equal(finalCard.body.elements[0].content, "LAST ANSWER");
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
  assert.equal(finalCard.header.title.content, "出错了");
  assert.match(finalCard.body.elements[0].content, /model refused/);
  assert.match(finalCard.body.elements[0].content, /partial work/);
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
  assert.equal(finalCard.header.title.content, "回复");
  assert.equal(finalCard.body.elements[0].content, "the answer");
});

test("idle with no answer text ends failed, never 正在回复…", async () => {
  const files = new Map([["target.jsonl", { content: sessionHead(RUN.title), mtimeMs: T0 + 4000 }]]);
  const r = await rig({ files, mirrorOptions: { idleEndMs: 5000 } });
  await r.mirror.tick();
  r.advance(6000);
  await r.mirror.tick();
  const finalCard = r.finalCards().at(-1);
  assert.equal(finalCard.header.title.content, "出错了");
  assert.match(finalCard.body.elements[0].content, /without an answer/);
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
  assert.equal(finalCard.header.title.content, "回复");
  assert.equal(finalCard.body.elements[0].content, "final snapshot answer");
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

test("mirror config defaults: on, 1500ms, 12 steps, thinking off, 90s idle, gh bot folder", () => {
  const config = loadConfig(REQUIRED_ENV);
  assert.equal(config.mirrorEnabled, true);
  assert.equal(config.mirrorPollMs, 1500);
  assert.equal(config.mirrorMaxSteps, 12);
  assert.equal(config.mirrorIncludeThinking, false);
  assert.equal(config.mirrorIdleMs, 90_000);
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
    MIRROR_BOT_CWD: "/tmp/bot",
  });
  assert.equal(config.mirrorEnabled, false);
  assert.equal(config.mirrorPollMs, 2000);
  assert.equal(config.mirrorMaxSteps, 5);
  assert.equal(config.mirrorIncludeThinking, true);
  assert.equal(config.mirrorIdleMs, 30_000);
  assert.equal(config.mirrorBotCwd, "/tmp/bot");
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_POLL_MS: "abc" }), /MIRROR_POLL_MS/);
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_MAX_STEPS: "0" }), /MIRROR_MAX_STEPS/);
  assert.throws(() => loadConfig({ ...REQUIRED_ENV, MIRROR_RUN: "maybe" }), /MIRROR_RUN/);
});

test("sessionsDirForCwd matches pi's directory naming", () => {
  assert.equal(
    sessionsDirForCwd("/Users/suwenguang/.orca/bots/gh", "/Users/suwenguang"),
    "/Users/suwenguang/.pi/agent/sessions/--Users-suwenguang-.orca-bots-gh--",
  );
});

test("compactToolHint: preferred arg, collapsed whitespace, 100-char cap, empty args", () => {
  assert.equal(compactToolHint({ command: "rg -n reaction src", path: "/x" }), "rg -n reaction src");
  assert.equal(compactToolHint({ command: "ls\n  -la   /tmp" }), "ls -la /tmp");
  assert.equal(compactToolHint({ path: "/a/b.ts" }), "/a/b.ts");
  assert.equal(compactToolHint({ command: "x".repeat(300) }).length, 100);
  assert.equal(compactToolHint({ n: 3 }), '{"n":3}');
  assert.equal(compactToolHint(undefined), "");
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