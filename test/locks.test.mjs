/**
 * Connection lock: one Feishu app id, one long connection per machine.
 *
 * Everything here works on a temp lock file (`locksFile` option, the same knob
 * BRIDGE_LOCKS_FILE gives the CLI) and on real pids, so the tests prove the
 * decisions the bridge actually makes: reuse, reclaim, busy (same checkout),
 * busy (foreign checkout, 裸开保护), release, and the symlink comparison that
 * pi-feishu-bridge had to fix in its PR #2.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { envFilePath, instanceDir, normalizeDir } from "../src/instance.ts";
import {
  acquireConnectionLock,
  DEFAULT_LOCKS_DIR,
  describeConnectionLockBusy,
  isProcessAlive,
  locksFilePath,
  readAllConnectionOwners,
  readConnectionOwner,
  releaseConnectionLock,
} from "../src/locks.ts";

const APP_ID = "cli_test_app";
const OTHER_APP_ID = "cli_other_app";

/** A checkout-ish directory in the temp dir (nothing is run from it). */
function tempDir(prefix = "bridge-instance-") {
  return normalizeDir(mkdtempSync(join(tmpdir(), prefix)));
}

function locksFileIn(dir) {
  return join(dir, "locks.json");
}

/** Read the lock file the way an operator would (raw JSON). */
function readLocks(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

/** A pid that was alive a moment ago and is reaped by now. */
function deadPid() {
  const result = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(result.status, 0);
  assert.equal(typeof result.pid, "number");
  return result.pid;
}

test("locksFilePath defaults to ~/.orca-feishu-bridge/locks.json and honours BRIDGE_LOCKS_FILE", () => {
  assert.equal(locksFilePath({}), join(DEFAULT_LOCKS_DIR, "locks.json"));
  assert.match(locksFilePath({}), /\.orca-feishu-bridge\/locks\.json$/);
  assert.equal(locksFilePath({ BRIDGE_LOCKS_FILE: "/tmp/x/locks.json" }), "/tmp/x/locks.json");
  // Whitespace-only is "unset", not a path.
  assert.equal(locksFilePath({ BRIDGE_LOCKS_FILE: "   " }), join(DEFAULT_LOCKS_DIR, "locks.json"));
});

test("a free app id is acquired, written keyed by appId, and released", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);

  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(result.status, "acquired");
  assert.equal(result.reused, false);
  assert.equal(result.reclaimed, undefined);
  assert.equal(result.owner.appId, APP_ID);
  assert.equal(result.owner.pid, process.pid);
  assert.equal(result.owner.instanceDir, normalizeDir(dir));

  const written = readLocks(file);
  assert.equal(written.version, 1);
  assert.equal(written.locks[APP_ID].pid, process.pid);
  assert.equal(written.locks[APP_ID].instanceDir, normalizeDir(dir));
  assert.match(written.locks[APP_ID].startedAt, /^\d{4}-\d{2}-\d{2}T/);

  // The mutex directory is cleaned up, so a later start is not blocked.
  assert.equal(existsSync(`${file}.lock`), false);

  assert.equal(readConnectionOwner(APP_ID, { locksFile: file })?.pid, process.pid);
  assert.equal(releaseConnectionLock({ appId: APP_ID, locksFile: file }), true);
  assert.equal(readConnectionOwner(APP_ID, { locksFile: file }), undefined);
  assert.equal(readLocks(file).locks[APP_ID], undefined);
  // Idempotent: nothing left to release.
  assert.equal(releaseConnectionLock({ appId: APP_ID, locksFile: file }), false);
});

test("a different app id (another bot) is a different lock key", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);
  assert.equal(acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file }).status, "acquired");
  const second = acquireConnectionLock({ appId: OTHER_APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(second.status, "acquired");
  assert.deepEqual(readAllConnectionOwners({ locksFile: file }).map((owner) => owner.appId).sort(), [
    OTHER_APP_ID,
    APP_ID,
  ].sort());
});

test("same-pid re-entry is reuse, not busy, and does not rewrite the file", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);

  const first = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(first.status, "acquired");
  const before = readFileSync(file, "utf8");

  const again = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(again.status, "acquired");
  assert.equal(again.reused, true);
  // A second copy of the module in one process shares the lock instead of
  // killing the daemon (the 2026-11-21 pi incident).
  assert.equal(again.owner.startedAt, first.owner.startedAt);
  assert.equal(readFileSync(file, "utf8"), before);

  assert.equal(releaseConnectionLock({ appId: APP_ID, locksFile: file }), true);
});

test("a stale lock (dead pid) is reclaimed instead of blocking the start", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);
  const stalePid = deadPid();
  assert.equal(isProcessAlive(stalePid), false);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: stalePid,
          instanceDir: normalizeDir(dir),
          startedAt: "2020-01-01T00:00:00.000Z",
        },
      },
    }),
  );

  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(result.status, "acquired");
  assert.equal(result.reused, false);
  assert.equal(result.reclaimed?.pid, stalePid);
  assert.equal(readLocks(file).locks[APP_ID].pid, process.pid);
});

test("a live pid from the same checkout is busy: same-instance", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);
  const livePid = process.ppid; // the test runner itself
  assert.equal(isProcessAlive(livePid), true);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: { appId: APP_ID, pid: livePid, instanceDir: normalizeDir(dir), startedAt: "2026-01-01T00:00:00.000Z" },
      },
    }),
  );

  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(result.status, "busy");
  assert.equal(result.reason, "same-instance");
  assert.equal(result.owner.pid, livePid);
  // Nothing was written: the owner's entry is untouched.
  assert.equal(readLocks(file).locks[APP_ID].pid, livePid);
  assert.equal(readConnectionOwner(APP_ID, { locksFile: file })?.pid, livePid);
  const message = describeConnectionLockBusy(result);
  assert.match(message, new RegExp(`pid ${livePid}`));
  assert.match(message, /already connected/);
});

test("裸开保护: a live pid from another checkout is busy: foreign-instance", () => {
  const ownerDir = tempDir("bridge-owner-");
  const impostorDir = tempDir("bridge-impostor-");
  const file = locksFileIn(ownerDir);
  const livePid = process.ppid;
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: livePid,
          instanceDir: normalizeDir(ownerDir),
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );

  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: impostorDir, locksFile: file });
  assert.equal(result.status, "busy");
  assert.equal(result.reason, "foreign-instance");

  const message = describeConnectionLockBusy(result);
  assert.match(message, new RegExp(APP_ID));
  assert.match(message, new RegExp(normalizeDir(ownerDir)));
  assert.match(message, /another bridge instance/);
  assert.match(message, /FEISHU_APP_ID/);
});

test("裸开保护 through BRIDGE_ENV_FILE: a .env in another checkout belongs to that checkout", () => {
  const repo = tempDir("bridge-repo-");
  const elsewhere = tempDir("bridge-env-");
  // The impostor's instance dir is the repo, but its config is another checkout's.
  const impostorInstance = instanceDir({ BRIDGE_ENV_FILE: join(elsewhere, ".env") }, repo);
  assert.equal(impostorInstance, normalizeDir(elsewhere));

  const file = locksFileIn(repo);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: process.ppid,
          instanceDir: normalizeDir(repo),
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );

  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: impostorInstance, locksFile: file });
  assert.equal(result.status, "busy");
  assert.equal(result.reason, "foreign-instance");
});

test("instanceDir follows the .env file and is realpath-normalised (the pi PR #2 symlink bug)", () => {
  const real = tempDir("bridge-real-");
  const link = join(tempDir("bridge-link-"), "checkout");
  symlinkSync(real, link);

  const viaLink = instanceDir({ BRIDGE_ENV_FILE: join(link, ".env") });
  const viaReal = instanceDir({ BRIDGE_ENV_FILE: join(real, ".env") });
  assert.equal(viaLink, viaReal);
  assert.equal(envFilePath({ BRIDGE_ENV_FILE: join(link, ".env") }), join(link, ".env"));

  // Same checkout reached through a symlink is "same-instance", not "foreign".
  const file = locksFileIn(real);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: process.ppid,
          instanceDir: viaReal,
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );
  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: viaLink, locksFile: file });
  assert.equal(result.status, "busy");
  assert.equal(result.reason, "same-instance");
});

test("a corrupt or legacy-shaped lock file reads as free", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);
  mkdirSync(dir, { recursive: true });

  writeFileSync(file, "{not json");
  const garbage = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(garbage.status, "acquired");
  assert.equal(readLocks(file).locks[APP_ID].pid, process.pid);
  releaseConnectionLock({ appId: APP_ID, locksFile: file });

  // An entry that does not match its key (or has a bogus pid) is not trusted.
  writeFileSync(file, JSON.stringify({ version: 1, locks: { [APP_ID]: { appId: "other", pid: 1 } } }));
  const shape = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(shape.status, "acquired");
  assert.equal(readConnectionOwner(APP_ID, { locksFile: file })?.pid, process.pid);
});

test("a lock left by a killed owner does not block a new start (mutex too)", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);
  // Leftover mutex from a crash: older than the 10 s stale window.
  mkdirSync(`${file}.lock`, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${file}.lock`, old, old);

  const result = acquireConnectionLock({ appId: APP_ID, instanceDir: dir, locksFile: file });
  assert.equal(result.status, "acquired");
  assert.equal(existsSync(`${file}.lock`), false);
});

/** Run the real entry point with a temp lock file; it must refuse before any Feishu call. */
function runBridge(env) {
  return spawnSync(process.execPath, [new URL("../src/index.ts", import.meta.url).pathname], {
    encoding: "utf8",
    env: {
      ...process.env,
      FEISHU_APP_ID: APP_ID,
      FEISHU_APP_SECRET: "secret",
      ORCA_WEBHOOK_URL: "http://127.0.0.1:9/webhook",
      BRIDGE_SECRET: "bridge-secret",
      ...env,
    },
    timeout: 20_000,
  });
}

test("the bridge refuses to start (exit 2) when this checkout already holds the app id", () => {
  const dir = tempDir();
  const file = locksFileIn(dir);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: process.ppid,
          instanceDir: normalizeDir(new URL("..", import.meta.url).pathname),
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );

  const result = runBridge({ BRIDGE_LOCKS_FILE: file });
  assert.equal(result.status, 2, result.stderr);
  const lines = `${result.stdout}${result.stderr}`
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const busy = lines.find((line) => line.event === "bridge.lock_busy");
  assert.ok(busy, `expected bridge.lock_busy, got ${result.stdout}${result.stderr}`);
  assert.equal(busy.appId, APP_ID);
  assert.equal(busy.ownerPid, process.ppid);
  assert.match(busy.message, /already connected/);
  // It must not have claimed anything.
  assert.equal(JSON.parse(readFileSync(file, "utf8")).locks[APP_ID].pid, process.ppid);
});

test("the bridge refuses to start when the app id belongs to another checkout (裸开保护)", () => {
  const ownerDir = tempDir("bridge-owner-");
  const file = locksFileIn(ownerDir);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: process.ppid,
          instanceDir: normalizeDir(ownerDir),
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );

  const result = runBridge({ BRIDGE_LOCKS_FILE: file });
  assert.equal(result.status, 2, result.stderr);
  const lines = `${result.stdout}${result.stderr}`
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const foreign = lines.find((line) => line.event === "bridge.instance_foreign");
  assert.ok(foreign, `expected bridge.instance_foreign, got ${result.stdout}${result.stderr}`);
  assert.equal(foreign.ownerInstanceDir, normalizeDir(ownerDir));
  assert.match(foreign.message, /another bridge instance/);
});

test("the bridge refuses to start when BRIDGE_ENV_FILE points at another checkout's .env", () => {
  const repo = normalizeDir(new URL("..", import.meta.url).pathname);
  const elsewhere = tempDir("bridge-envfile-");
  const envFile = join(elsewhere, ".env");
  writeFileSync(envFile, "FEISHU_APP_ID=cli_test_app\n");

  const file = locksFileIn(elsewhere);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      locks: {
        [APP_ID]: {
          appId: APP_ID,
          pid: process.ppid,
          instanceDir: repo,
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
  );

  const result = runBridge({ BRIDGE_LOCKS_FILE: file, BRIDGE_ENV_FILE: envFile });
  assert.equal(result.status, 2, result.stderr);
  const lines = `${result.stdout}${result.stderr}`
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const foreign = lines.find((line) => line.event === "bridge.instance_foreign");
  assert.ok(foreign, `expected bridge.instance_foreign, got ${result.stdout}${result.stderr}`);
  assert.equal(foreign.instanceDir, normalizeDir(elsewhere));
});
