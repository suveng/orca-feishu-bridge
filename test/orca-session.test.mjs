/**
 * Orca session CLI helpers (src/orca-session.ts): argv construction, envelope
 * normalization and the incremental dedupe `agent read` needs (no cursor, no
 * entry ids). All fakes: a stub runner records argv and replays envelopes —
 * no real Orca is touched, and nothing is ever sent to a live chat.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diffSessionEntries,
  entryKey,
  isValidSessionId,
  listBotChats,
  normalizeEntry,
  readAgentSession,
  refreshToolStates,
  sendAgentMessage,
  sessionAddress,
  waitAgentTurn,
} from "../src/orca-session.ts";
import { OrcaCliError } from "../src/orca-cli.ts";

const SID = "fbf15bf9-f78c-46d8-9ddf-b3ee6f2e0770";
const ADDR = `orca_session_id:${SID}`;

/** A runner that records argv and answers from a script keyed by command. */
function stubRunner(handler) {
  const calls = [];
  const run = async (args, options) => {
    calls.push({ args, options });
    const result = handler(args, calls.length);
    return { code: result.ok === false ? 1 : 0, stdout: JSON.stringify(result), stderr: "" };
  };
  return { run, calls };
}

const envelope = (result) => ({ id: "cli-1", ok: true, result });

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

test("session ids: bare and prefixed UUIDs are accepted, junk is not", () => {
  assert.equal(isValidSessionId(SID), true);
  assert.equal(isValidSessionId(ADDR), true);
  assert.equal(isValidSessionId(SID.toUpperCase()), true);
  assert.equal(isValidSessionId("not-a-uuid"), false);
  assert.equal(isValidSessionId(""), false);
  assert.equal(isValidSessionId(undefined), false);
  assert.equal(sessionAddress(ADDR), ADDR, "already prefixed stays as it is");
  assert.equal(sessionAddress(SID.toUpperCase()), ADDR, "normalized to lowercase prefixed");
  assert.throws(() => sessionAddress("junk"), /not an Orca session id/);
});

// ---------------------------------------------------------------------------
// bot chats
// ---------------------------------------------------------------------------

test("listBotChats spawns `bot chats --bot <name> --json` and sorts newest first", async () => {
  const { run, calls } = stubRunner(() => envelope({
    bot: "gh",
    chats: [
      { id: "old", title: "Old", lastActivityAt: 1000, lastSaid: "hi" },
      { id: "new", title: "New", lastActivityAt: 3000, lastAsked: "q", home: true },
      { id: "no-activity", title: "Quiet" },
      { title: "no id is dropped" },
    ],
  }));
  const chats = await listBotChats(run, "gh");
  assert.deepEqual(calls[0].args, ["bot", "chats", "--bot", "gh", "--json"]);
  assert.deepEqual(chats.map((c) => c.id), ["new", "old", "no-activity"]);
  assert.equal(chats[0].home, true);
  assert.equal(chats[0].lastAsked, "q");
  assert.equal(chats[1].lastSaid, "hi");
  assert.equal(chats[2].title, "Quiet");
});

test("listBotChats tolerates an empty/missing chats array", async () => {
  const { run } = stubRunner(() => envelope({}));
  assert.deepEqual(await listBotChats(run, "gh"), []);
});

// ---------------------------------------------------------------------------
// agent read
// ---------------------------------------------------------------------------

test("readAgentSession spawns `agent read <address> --limit N --json` and normalizes entries", async () => {
  const { run, calls } = stubRunner(() => envelope({
    orcaSessionId: SID,
    kind: "chat",
    state: "working",
    limited: true,
    entries: [
      { kind: "message", role: "user", text: "q" },
      { kind: "tool", name: "bash", state: "completed" },
      { kind: "message", role: "assistant", text: "a" },
      { kind: "error", text: "boom" },
      { kind: "question", text: "pick one", pending: true },
      { noKind: true },
    ],
  }));
  const read = await readAgentSession(run, SID, { limit: 100 });
  assert.deepEqual(calls[0].args, ["agent", "read", ADDR, "--limit", "100", "--json"]);
  assert.equal(read.state, "working");
  assert.equal(read.limited, true);
  assert.equal(read.entries.length, 5, "the entry without a kind is dropped");
  assert.deepEqual(read.entries[1], { kind: "tool", name: "bash", state: "completed" });
  assert.deepEqual(read.entries[4], { kind: "other", rawKind: "question", text: "pick one", pending: true });
});

test("readAgentSession caps the limit at 100 and defaults to 20", async () => {
  const { run, calls } = stubRunner(() => envelope({ entries: [] }));
  await readAgentSession(run, SID, { limit: 500 });
  assert.deepEqual(calls[0].args.slice(3, 5), ["--limit", "100"]);
  await readAgentSession(run, SID);
  assert.deepEqual(calls[1].args.slice(3, 5), ["--limit", "20"]);
  assert.equal((await readAgentSession(run, SID)).limited, false);
});

test("normalizeEntry keeps unknown kinds as `other` instead of guessing", () => {
  assert.deepEqual(normalizeEntry({ kind: "approval", text: "ok?", pending: true }), {
    kind: "other", rawKind: "approval", text: "ok?", pending: true,
  });
  assert.equal(normalizeEntry(null), undefined);
  assert.equal(normalizeEntry({}), undefined);
  assert.deepEqual(normalizeEntry({ kind: "message" }), { kind: "message", role: "assistant", text: "" });
});

// ---------------------------------------------------------------------------
// agent send / wait
// ---------------------------------------------------------------------------

test("sendAgentMessage passes the text as ONE argv element and returns the receipt", async () => {
  const nasty = 'quotes " and $(rm -rf /) and\nnewlines';
  const { run, calls } = stubRunner(() => envelope({ status: "accepted", receipt: { requestId: "req-1" } }));
  const sent = await sendAgentMessage(run, SID, nasty);
  assert.deepEqual(calls[0].args, ["agent", "send", ADDR, nasty, "--json"]);
  assert.equal(sent.requestId, "req-1");
});

test("sendAgentMessage refuses a non-accepted status and a missing receipt", async () => {
  const refused = stubRunner(() => envelope({ status: "refused", message: "no" }));
  await assert.rejects(() => sendAgentMessage(refused.run, SID, "x"), /not accepted/);
  const noReceipt = stubRunner(() => envelope({ status: "accepted" }));
  await assert.rejects(() => sendAgentMessage(noReceipt.run, SID, "x"), /not accepted/);
});

test("sendAgentMessage surfaces the CLI error code (agent_unknown is not an identity error)", async () => {
  const { run } = stubRunner(() => ({
    id: "cli-1",
    ok: false,
    error: { code: "agent_unknown", message: "No agent … on this Orca.", data: { effectsApplied: false } },
  }));
  await assert.rejects(
    () => sendAgentMessage(run, "00000000-dead-beef-0000-000000000000", "probe"),
    (error) => error instanceof OrcaCliError && error.cliCode === "agent_unknown",
  );
});

test("waitAgentTurn spawns `agent wait <request> --timeout S --json` with a runner grace margin", async () => {
  const { run, calls } = stubRunner(() => envelope({ status: "done", outcome: "success", orcaSessionId: SID }));
  const result = await waitAgentTurn(run, "req-1", { timeoutSeconds: 10 });
  assert.deepEqual(calls[0].args, ["agent", "wait", "req-1", "--timeout", "10", "--json"]);
  assert.equal(calls[0].options.timeoutMs, 10 * 1000 + 15_000);
  assert.deepEqual(result, { status: "done", outcome: "success" });
});

test("waitAgentTurn reports timed_out stage and refuses a missing status", async () => {
  const timed = stubRunner(() => envelope({ status: "timed_out", stage: "running" }));
  assert.deepEqual(await waitAgentTurn(timed.run, "req-1"), { status: "timed_out", stage: "running" });
  const broken = stubRunner(() => envelope({}));
  await assert.rejects(() => waitAgentTurn(broken.run, "req-1"), /no status/);
});

// ---------------------------------------------------------------------------
// Incremental dedupe: agent read has no cursor and entries have no ids
// ---------------------------------------------------------------------------

const msg = (role, text) => ({ kind: "message", role, text });
const tool = (name, state = "completed") => ({ kind: "tool", name, state });

test("diff: an unchanged window yields nothing fresh", () => {
  const history = [msg("user", "q"), tool("bash"), msg("assistant", "a")];
  const diff = diffSessionEntries(history, [...history]);
  assert.deepEqual(diff, { fresh: [], replaceTail: [], realigned: false });
});

test("diff: appended entries are fresh, old history is not re-rendered", () => {
  const prev = [msg("user", "q"), tool("bash")];
  const next = [...prev, msg("assistant", "partial"), tool("read")];
  const diff = diffSessionEntries(prev, next);
  assert.deepEqual(diff.fresh, [msg("assistant", "partial"), tool("read")]);
  assert.deepEqual(diff.replaceTail, []);
  assert.equal(diff.realigned, false);
});

test("diff: identical repeated entries stay distinct (positional, not a set)", () => {
  const prev = [tool("bash"), tool("bash")];
  const next = [tool("bash"), tool("bash"), tool("bash")];
  const diff = diffSessionEntries(prev, next);
  assert.equal(diff.fresh.length, 1, "exactly the third bash call is fresh");
});

test("diff: a tool finishing (running → completed) is the SAME step, not a new one", () => {
  const prev = [msg("user", "q"), tool("bash", "running")];
  const next = [msg("user", "q"), tool("bash", "completed"), msg("assistant", "a")];
  const diff = diffSessionEntries(prev, next);
  assert.deepEqual(diff.fresh, [msg("assistant", "a")]);
  assert.deepEqual(diff.replaceTail, []);
  assert.notEqual(entryKey(tool("bash", "running")), entryKey(msg("assistant", "a")));
  assert.equal(entryKey(tool("bash", "running")), entryKey(tool("bash", "completed")));
  // The state itself is refreshed separately (refreshToolStates below), so the
  // card does not keep saying 运行中 for a finished tool.
});

test("refreshToolStates: a lone running → completed change updates the rendered step", () => {
  const rendered = [msg("user", "q"), msg("assistant", "thinking"), tool("bash", "running")];
  const window = [msg("user", "q"), msg("assistant", "thinking"), tool("bash", "completed")];
  assert.deepEqual(diffSessionEntries(rendered, window).fresh, [], "the diff alone reports nothing");
  assert.equal(refreshToolStates(rendered, window), 1);
  assert.equal(rendered[2].state, "completed");
});

test("refreshToolStates: repeated tool names refresh positionally, non-matching tails are left alone", () => {
  const rendered = [tool("bash", "running"), tool("read", "running"), tool("bash", "running")];
  const window = [tool("bash", "completed"), tool("read", "completed"), tool("bash", "completed")];
  assert.equal(refreshToolStates(rendered, window), 3);
  assert.deepEqual(rendered.map((e) => e.state), ["completed", "completed", "completed"]);
  // A rewritten (non-matching) tail: nothing is guessed.
  const other = [tool("bash", "running")];
  assert.equal(refreshToolStates(other, [msg("assistant", "unrelated")]), 0);
  assert.equal(other[0].state, "running");
  assert.equal(refreshToolStates([], window), 0);
});

test("diff: a streaming assistant text growing is an in-place tail update", () => {
  const prev = [msg("user", "q"), msg("assistant", "partial")];
  const next = [msg("user", "q"), msg("assistant", "partial answer"), tool("bash")];
  const diff = diffSessionEntries(prev, next);
  assert.deepEqual(diff.replaceTail, [msg("assistant", "partial answer")]);
  assert.deepEqual(diff.fresh, [tool("bash")]);
  assert.equal(diff.realigned, false);
});

test("diff: several tail entries updated at once (text grew + question answered)", () => {
  const prev = [
    msg("user", "q"),
    msg("assistant", "part"),
    { kind: "other", rawKind: "question", text: "pick?", pending: true },
  ];
  const next = [
    msg("user", "q"),
    msg("assistant", "part two"),
    { kind: "other", rawKind: "question", text: "pick?", pending: false },
    msg("assistant", "done"),
  ];
  const diff = diffSessionEntries(prev, next);
  assert.equal(diff.replaceTail.length, 2);
  assert.deepEqual(diff.fresh, [msg("assistant", "done")]);
});

test("diff: an unrelated assistant message is NOT mistaken for a tail update", () => {
  // prev's tail scrolled out of the window entirely: no anchor, and the whole
  // prev is not the updated tail → realignment, not a silent replacement.
  const prev = [msg("user", "old question"), msg("assistant", "old answer")];
  const next = [msg("user", "new question"), msg("assistant", "new answer")];
  const diff = diffSessionEntries(prev, next);
  assert.equal(diff.realigned, true);
  assert.deepEqual(diff.fresh, next);
});

test("diff: a message whose text changed non-prefix is not an in-place update", () => {
  const prev = [msg("user", "q"), msg("assistant", "AAA")];
  const next = [msg("user", "q"), msg("assistant", "BBB"), msg("assistant", "CCC")];
  const diff = diffSessionEntries(prev, next);
  // No prefix relation → the tail-update pass refuses; history realigns.
  assert.equal(diff.realigned, true);
});

test("diff: empty prev takes everything; empty next yields nothing", () => {
  const entries = [msg("assistant", "a")];
  assert.deepEqual(diffSessionEntries([], entries).fresh, entries);
  assert.deepEqual(diffSessionEntries(entries, []).fresh, []);
  assert.deepEqual(diffSessionEntries([], []), { fresh: [], replaceTail: [], realigned: false });
});

test("diff: the window sliding (old entries dropped from the front) still aligns", () => {
  const prev = [msg("user", "q1"), tool("bash"), msg("assistant", "a1")];
  // q1 slid out of the 100-entry window; the rest is a suffix of prev.
  const next = [tool("bash"), msg("assistant", "a1"), msg("user", "q2")];
  const diff = diffSessionEntries(prev, next);
  assert.deepEqual(diff.fresh, [msg("user", "q2")]);
  assert.equal(diff.realigned, false);
});