/**
 * Attachment landing zone (ported from pi-feishu-bridge `src/feishu/attachments.ts`).
 *
 * Orca runs can read files, so attachments are *not* inlined into the webhook
 * payload: every image / file / zip is downloaded into
 * `<repo>/inbox/<message_id>/` and the payload only carries
 * `{kind, path, name}`. A zip stays zipped — the agent unpacks what it needs —
 * because a diagnostic log bundle is tens of MB and would only be truncated.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/** Zip only: the one archive the pi version handles, and what Feishu sends in practice. */
const ARCHIVE_EXT = new Set([".zip"]);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

/** `<repo>/inbox`, overridable for tests and for a bridge started from elsewhere. */
export function defaultInboxDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BRIDGE_INBOX_DIR?.trim();
  return override ? resolve(override) : resolve(process.cwd(), "inbox");
}

/**
 * Attachment and message names come from users, so `../../x.zip` must not be
 * able to move the write out of the inbox directory.
 */
export function sanitizeAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"|?*]/g, "")
    .replace(/^\.+/, "")
    .trim();
  return cleaned || "attachment";
}

export function isArchiveFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  const index = lower.lastIndexOf(".");
  if (index < 0) return false;
  return ARCHIVE_EXT.has(lower.slice(index));
}

/** `image` | `file` | `zip` — the `kind` the payload carries. */
export function attachmentKind(fileName: string): "file" | "zip" {
  return isArchiveFile(fileName) ? "zip" : "file";
}

/** Feishu's image_key carries no extension; derive one from the bytes/header. */
export function imageFileName(index: number, mimeType?: string): string {
  return `image-${index}${IMAGE_MIME_BY_EXT[mimeType ?? ""] ?? ".img"}`;
}

export function detectImageMime(bytes: Buffer, headerMime?: string): string | undefined {
  const header = headerMime?.split(";")[0]?.trim().toLowerCase();
  if (header && header in IMAGE_MIME_BY_EXT) return header;
  if (bytes.length >= 12) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
  }
  return undefined;
}

/** Write bytes to `<inboxDir>/<messageId>/<name>`; returns the absolute path. */
export function saveToInbox(inboxDir: string, messageId: string, fileName: string, bytes: Buffer): string {
  const dir = join(inboxDir, sanitizeAttachmentName(messageId));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sanitizeAttachmentName(basename(fileName)));
  writeFileSync(path, bytes);
  return path;
}
