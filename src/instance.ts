/**
 * Where this bridge instance lives.
 *
 * An **instance** is one checkout plus its `.env`: the repo directory the
 * bridge runs from (`npm start` loads `./.env` from it). `BRIDGE_ENV_FILE`
 * moves only the config file, so the instance directory follows the file —
 * two bridges that read the same `.env` are the same instance, even from
 * different working directories, and two bridges with different `.env` files
 * are different instances even when they share a working directory.
 *
 * Paths are compared after `realpath`, never as strings: a checkout reached
 * through a symlink (`/Users/me/link/.env` vs `/Users/me/repo/.env`) is the
 * same instance. pi-feishu-bridge shipped this comparison as a plain string
 * compare and had to fix it in its PR #2 (a symlinked checkout was treated as
 * a foreign workspace and refused to start) — here the comparison is
 * realpath-based from the start.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Expand a leading `~` / `~/`; everything else goes to `path.resolve` as-is. */
export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return resolve(homedir(), input.slice(2));
  return input;
}

/**
 * Normalised directory for identity comparisons: `~` expanded, then `realpath`
 * so symlinks and macOS's `/tmp` → `/private/tmp` alias compare equal. A path
 * that does not exist yet falls back to the literal `resolve`, so the function
 * is total (no throw) and deterministic for tests.
 */
export function normalizeDir(dir: string): string {
  const expanded = resolve(expandHome(dir));
  try {
    return realpathSync(expanded);
  } catch {
    return expanded;
  }
}

/** Same directory after normalisation (symlink-aware), or two paths under each other. */
export function sameDir(a: string, b: string): boolean {
  return normalizeDir(a) === normalizeDir(b);
}

/**
 * The `.env` this process saves the captured notify chat into. `npm start`
 * loads `.env` from the working directory; `BRIDGE_ENV_FILE` overrides it when
 * the config lives somewhere else.
 */
export function envFilePath(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const override = env.BRIDGE_ENV_FILE?.trim();
  return override ? resolve(expandHome(override)) : resolve(cwd, ".env");
}

/** The instance directory: the checkout the `.env` lives in (realpath-normalised). */
export function instanceDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return normalizeDir(dirname(envFilePath(env, cwd)));
}

/** Absolute path of this package's repo root (where `src/` and `.env` live). */
export function repoRoot(): string {
  return normalizeDir(dirname(dirname(fileURLToPath(import.meta.url))));
}
