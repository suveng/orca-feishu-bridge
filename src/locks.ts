/**
 * Connection lock: one Feishu app id, one long connection per machine.
 *
 * Why this exists: Feishu delivers long-connection events in **cluster mode** —
 * the platform picks one of the open connections and pushes the event there. It
 * does not broadcast. Two bridges started with the same `FEISHU_APP_ID` (a
 * second checkout, a leftover launchd job, a stale daemon, two `npm start`s)
 * therefore split the traffic: each one silently misses half the messages, and
 * a DM lands in whichever process won the race. Debugging that looks like "the
 * bot ignores me sometimes" and wastes an afternoon, so the second process
 * refuses to start instead.
 *
 * The lock file is **machine-global**, not per checkout: the clash it prevents
 * is between two checkouts, so a per-instance file would never see it.
 *   default: ~/.orca-feishu-bridge/locks.json
 *   override: BRIDGE_LOCKS_FILE (tests, or a second lock namespace)
 *
 * Rules, in the order they are applied:
 * 1. same pid owns the app id -> **reuse** (a second copy of the module in one
 *    process is not a second bridge; pi-feishu-bridge hit exactly this with two
 *    installed copies of the extension and exited as "busy" forever);
 * 2. owner pid is gone -> **stale, reclaimed** (a crashed bridge must not need a
 *    manual `rm` before the next start);
 * 3. owner pid is alive and in the same instance dir -> busy, same instance
 *    (two starts of one checkout: stop one);
 * 4. owner pid is alive and in another instance dir -> busy, **foreign
 *    instance** (裸开保护: this `.env` belongs to that checkout — start that one
 *    instead of opening a second connection with its credentials).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeDir, sameDir } from "./instance.ts";

/** Machine-global lock directory (one per user). */
export const DEFAULT_LOCKS_DIR = join(homedir(), ".orca-feishu-bridge");
const LOCKS_FILE_VERSION = 1;
/** Retry budget for the read-modify-write mutex (25 ms × 40 ≈ 1 s). */
const MUTEX_ATTEMPTS = 40;
const MUTEX_WAIT_MS = 25;
/** A mutex directory older than this is a leftover from a killed process. */
const MUTEX_STALE_MS = 10_000;

export type ConnectionLockOwner = {
  /** Feishu app id — the mutex key. */
  appId: string;
  pid: number;
  /** Realpath-normalised instance directory that claimed the app id. */
  instanceDir: string;
  startedAt: string;
};

export type ConnectionLockAcquired = {
  status: "acquired";
  /** True when this process already held the lock (same-pid reuse, file untouched). */
  reused: boolean;
  /** Set when a dead process's lock was taken over. */
  reclaimed?: ConnectionLockOwner;
  owner: ConnectionLockOwner;
  locksFile: string;
};

export type ConnectionLockBusy = {
  status: "busy";
  /**
   * same-instance: another live pid from this same checkout.
   * foreign-instance: the app id belongs to a *different* checkout (裸开保护).
   */
  reason: "same-instance" | "foreign-instance";
  owner: ConnectionLockOwner;
  locksFile: string;
};

export type ConnectionLockResult = ConnectionLockAcquired | ConnectionLockBusy;

type LocksFile = {
  version: number;
  locks: Record<string, ConnectionLockOwner>;
};

export type LockOptions = {
  appId: string;
  /** Instance directory claiming the app id (defaults to the real cwd). */
  instanceDir: string;
  /** `~/.orca-feishu-bridge/locks.json` unless BRIDGE_LOCKS_FILE says otherwise. */
  locksFile?: string;
  env?: NodeJS.ProcessEnv;
  /** Overridable for tests; defaults to the current pid. */
  pid?: number;
  now?: () => Date;
};

/** Lock file path: BRIDGE_LOCKS_FILE, else `<DEFAULT_LOCKS_DIR>/locks.json`. */
export function locksFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BRIDGE_LOCKS_FILE?.trim();
  return override ? override : join(DEFAULT_LOCKS_DIR, "locks.json");
}

function resolveFile(options: LockOptions): string {
  return options.locksFile ?? locksFilePath(options.env ?? process.env);
}

/** The live owner of `appId`, or `undefined` when free / stale. Read-only. */
export function readConnectionOwner(
  appId: string,
  options: { locksFile?: string; env?: NodeJS.ProcessEnv } = {},
): ConnectionLockOwner | undefined {
  const file = options.locksFile ?? locksFilePath(options.env ?? process.env);
  const owner = readLocksFile(file).locks[appId];
  if (!owner) return undefined;
  return isProcessAlive(owner.pid) ? owner : undefined;
}

/** Every app id currently claimed by a live process (diagnostics; no side effects). */
export function readAllConnectionOwners(
  options: { locksFile?: string; env?: NodeJS.ProcessEnv } = {},
): ConnectionLockOwner[] {
  const file = options.locksFile ?? locksFilePath(options.env ?? process.env);
  return Object.values(readLocksFile(file).locks).filter((owner) => isProcessAlive(owner.pid));
}

/**
 * Claim `appId` for this process. On `busy` the caller must log and exit
 * non-zero — starting anyway would split the Feishu event stream.
 */
export function acquireConnectionLock(options: LockOptions): ConnectionLockResult {
  const locksFile = resolveFile(options);
  const pid = options.pid ?? process.pid;
  const instance = normalizeDir(options.instanceDir);
  const now = options.now ?? (() => new Date());

  return withLocksFileMutex(locksFile, () => {
    const locks = readLocksFile(locksFile);
    const existing = locks.locks[options.appId];

    if (existing && isProcessAlive(existing.pid)) {
      // Same pid: a second copy of this bridge inside one process. Reuse its
      // lock instead of reporting busy — the connection is already ours.
      if (existing.pid === pid) {
        return {
          status: "acquired" as const,
          reused: true,
          owner: existing,
          locksFile,
        };
      }
      return {
        status: "busy" as const,
        reason: sameDir(existing.instanceDir, instance) ? ("same-instance" as const) : ("foreign-instance" as const),
        owner: existing,
        locksFile,
      };
    }

    const owner: ConnectionLockOwner = {
      appId: options.appId,
      pid,
      instanceDir: instance,
      startedAt: now().toISOString(),
    };
    locks.locks[options.appId] = owner;
    writeLocksFile(locksFile, locks);

    return {
      status: "acquired" as const,
      reused: false,
      ...(existing ? { reclaimed: existing } : {}),
      owner,
      locksFile,
    };
  });
}

/**
 * Drop the lock if this process still owns it (idempotent: a second call, or a
 * lock already taken over by someone else, does nothing). Never throws — it
 * runs from `process.on("exit")` where a throw would mask the real failure.
 */
export function releaseConnectionLock(options: {
  appId: string;
  locksFile?: string;
  env?: NodeJS.ProcessEnv;
  pid?: number;
}): boolean {
  const locksFile = options.locksFile ?? locksFilePath(options.env ?? process.env);
  const pid = options.pid ?? process.pid;
  try {
    return withLocksFileMutex(locksFile, () => {
      const locks = readLocksFile(locksFile);
      const existing = locks.locks[options.appId];
      if (!existing || existing.pid !== pid) return false;
      delete locks.locks[options.appId];
      writeLocksFile(locksFile, locks);
      return true;
    });
  } catch {
    return false;
  }
}

/** One-line, human-readable explanation of a busy lock (used by the CLI/logs). */
export function describeConnectionLockBusy(result: ConnectionLockBusy): string {
  const owner = result.owner;
  if (result.reason === "foreign-instance") {
    return (
      `Feishu app ${owner.appId} is already connected by another bridge instance ` +
      `(pid ${owner.pid}, ${owner.instanceDir}, since ${owner.startedAt}). ` +
      `This .env belongs to that checkout: run the bridge there instead of opening a second ` +
      `long connection — Feishu splits events between clients, so both would miss messages. ` +
      `Set FEISHU_APP_ID to a separate Feishu app if you really want two bridges.`
    );
  }
  return (
    `Feishu app ${owner.appId} is already connected by pid ${owner.pid} from this checkout ` +
    `(since ${owner.startedAt}). Stop that process first (Ctrl-C, or ` +
    `launchctl bootout gui/$UID/<label> for the LaunchAgent), or use a different FEISHU_APP_ID.`
  );
}

/** `process.kill(pid, 0)`; EPERM counts as alive (the pid exists, it is just not ours). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function emptyLocks(): LocksFile {
  return { version: LOCKS_FILE_VERSION, locks: {} };
}

/**
 * Parse the lock file. A missing or corrupt file reads as empty: the file is a
 * mutex, not data — an unparseable one protects nobody, so reclaiming is the
 * only useful behaviour (and the next write fixes it).
 */
function readLocksFile(file: string): LocksFile {
  if (!existsSync(file)) return emptyLocks();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return emptyLocks();
  }
  if (!parsed || typeof parsed !== "object") return emptyLocks();
  const raw = parsed as Partial<LocksFile>;
  const locks: Record<string, ConnectionLockOwner> = {};
  for (const [appId, value] of Object.entries(raw.locks ?? {})) {
    const owner = asOwner(value, appId);
    if (owner) locks[appId] = owner;
  }
  return { version: LOCKS_FILE_VERSION, locks };
}

function asOwner(value: unknown, appId: string): ConnectionLockOwner | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<ConnectionLockOwner>;
  if (raw.appId !== appId) return undefined;
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined;
  if (typeof raw.instanceDir !== "string" || !raw.instanceDir.trim()) return undefined;
  if (typeof raw.startedAt !== "string") return undefined;
  return {
    appId,
    pid: raw.pid,
    instanceDir: raw.instanceDir,
    startedAt: raw.startedAt,
  };
}

/** Atomic write (tmp in the same directory + rename), so a reader never sees half a file. */
function writeLocksFile(file: string, locks: LocksFile) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(locks, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

/**
 * Serialise the read-modify-write with a `.lock` directory (`mkdir` is atomic,
 * works on every filesystem, and needs no flock binding). A leftover directory
 * older than MUTEX_STALE_MS is broken open; if the mutex cannot be taken at
 * all, `fn` still runs — a lock file we cannot write must not keep the bridge
 * down, and the pid check above is what actually prevents two connections.
 */
function withLocksFileMutex<T>(file: string, fn: () => T): T {
  const mutex = `${file}.lock`;
  mkdirSync(dirname(mutex), { recursive: true });

  for (let attempt = 0; attempt < MUTEX_ATTEMPTS; attempt += 1) {
    let held = false;
    try {
      mkdirSync(mutex);
      held = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(mutex).mtimeMs > MUTEX_STALE_MS) rmSync(mutex, { recursive: true, force: true });
      } catch {
        // Someone else broke it first; just retry.
      }
    }
    if (held) {
      try {
        return fn();
      } finally {
        try {
          rmSync(mutex, { recursive: true, force: true });
        } catch {
          // A leftover mutex expires on its own after MUTEX_STALE_MS.
        }
      }
    }
    sleepSync(MUTEX_WAIT_MS);
  }
  return fn();
}

/** Synchronous pause without a busy loop (Atomics.wait on a throwaway buffer). */
function sleepSync(ms: number) {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}
