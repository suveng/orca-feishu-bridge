/**
 * `.env` editing for `npm run setup`.
 *
 * The setup flow only owns the Feishu app credentials; every other line
 * (BRIDGE_SECRET, PORT, ORCA_WEBHOOK_URL, FEISHU_NOTIFY_CHAT_ID, comments,
 * blank lines) must survive untouched. So instead of rewriting the file from a
 * template, replace the lines of the keys we set and append the rest.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** `KEY=value` / `export KEY=value` at the start of a line. */
const KEY_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const VALID_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type EnvUpsertResult = {
  /** New file contents, always ending in a single newline. */
  text: string;
  /** Keys that already had a line and were updated in place. */
  replaced: string[];
  /** Keys that were appended at the end of the file. */
  added: string[];
};

export function upsertEnv(text: string, updates: Record<string, string>): EnvUpsertResult {
  const entries = Object.entries(updates);
  for (const [key, value] of entries) {
    if (!VALID_KEY.test(key)) throw new Error(`invalid env key: ${key}`);
    if (/[\r\n]/.test(value)) throw new Error(`env value for ${key} must not contain a newline`);
  }

  const pending = new Map(entries);
  const replaced: string[] = [];
  const out: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const key = KEY_LINE.exec(line)?.[1];
    const value = key === undefined ? undefined : pending.get(key);
    if (key === undefined || value === undefined) {
      out.push(line);
      continue;
    }
    // Keep an `export ` prefix if the line had one; node's --env-file accepts both.
    const prefix = /^\s*export\s+/.test(line) ? "export " : "";
    out.push(`${prefix}${key}=${formatValue(value)}`);
    if (!replaced.includes(key)) replaced.push(key);
  }

  // A trailing newline leaves one empty last element; drop it so appended keys
  // do not land after a blank line.
  while (out.length > 0 && out[out.length - 1]?.trim() === "") out.pop();

  const added = entries.filter(([key]) => !replaced.includes(key)).map(([key]) => key);
  for (const key of added) out.push(`${key}=${formatValue(pending.get(key)!)}`);

  return { text: `${out.join("\n")}\n`, replaced, added };
}

/** Quote only when the value would otherwise be cut short or misread. */
function formatValue(value: string): string {
  if (value === "" || /[\s#'"\\]/.test(value)) {
    return `"${value.replace(/(["\\])/g, "\\$1")}"`;
  }
  return value;
}

/** Read one value back out of `.env` text (used for the post-setup checklist). */
export function readEnvValue(text: string, key: string): string | undefined {
  let found: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = KEY_LINE.exec(line);
    if (match?.[1] !== key) continue;
    found = line
      .slice(match[0].length)
      .trim()
      .replace(/^"(.*)"$/, "$1");
  }
  return found;
}

/**
 * Read-modify-write one `.env`. Used by the running bridge to persist the chat
 * id it captured, and by setup for the values it owns. Returns `undefined` when
 * the file does not exist (env came from the process, not from a file).
 */
export function updateEnvFile(
  envPath: string,
  updates: Record<string, string>,
): EnvUpsertResult | undefined {
  if (!existsSync(envPath)) return undefined;
  const result = upsertEnv(readFileSync(envPath, "utf8"), updates);
  writeFileSync(envPath, result.text);
  return result;
}
