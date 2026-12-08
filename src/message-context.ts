/**
 * Everything the payload needs besides text: the quoted message and the
 * attachments on disk. Split out of `feishu.ts` so both halves stay testable
 * without a Feishu app (downloads and the quote lookup are injected).
 */
import { attachmentKind, detectImageMime, imageFileName, saveToInbox } from "./inbox.ts";
import type { BridgeAttachment } from "./payload.ts";
import type { QuotedAttachment } from "./quoted.ts";

export type QuotedContext = {
  msgType: string;
  /** Plain text, already capped by the caller. */
  text: string;
  attachments: QuotedAttachment[];
  /** Message id the attachments must be downloaded with (the parent, not this one). */
  messageId: string;
};

export type ContextDeps = {
  getQuotedContext: (ids: { parentId?: string; rootId?: string }) => Promise<QuotedContext | null>;
  /** im v1 messageResource.get: (messageId, fileKey, type) -> bytes. */
  download: (messageId: string, fileKey: string, type: "image" | "file") => Promise<{ bytes: Buffer; mimeType?: string }>;
  inboxDir: string;
  log: (event: string, data?: Record<string, unknown>) => void;
};

export type CollectedContext = {
  quote?: string;
  attachments: BridgeAttachment[];
  /** Per-attachment failures, logged and echoed in the payload-free call log. */
  errors: string[];
};

const DOWNLOAD_TIMEOUT_MS = 30_000;

/** Pull the attachment references out of a raw Feishu message. */
export function extractMessageAttachments(message: any): QuotedAttachment[] {
  const attachments: QuotedAttachment[] = [];
  const msgType = typeof message?.message_type === "string" ? message.message_type : "";
  let content: any;
  try {
    content = JSON.parse(message?.content || "{}");
  } catch {
    return attachments;
  }
  if (msgType === "image" && typeof content?.image_key === "string") {
    attachments.push({ kind: "image", fileKey: content.image_key });
  } else if ((msgType === "file" || msgType === "media") && typeof content?.file_key === "string") {
    attachments.push({
      kind: "file",
      fileKey: content.file_key,
      fileName: typeof content.file_name === "string" ? content.file_name : undefined,
    });
  } else if (msgType === "post") {
    const post = content?.post ?? content;
    for (const locale of Object.values(post ?? {})) {
      const paragraphs = (locale as any)?.content;
      if (!Array.isArray(paragraphs)) continue;
      for (const paragraph of paragraphs) {
        if (!Array.isArray(paragraph)) continue;
        for (const element of paragraph) {
          if ((element?.tag === "img" || element?.tag === "image") && typeof element.image_key === "string") {
            attachments.push({ kind: "image", fileKey: element.image_key });
          }
        }
      }
    }
  }
  return attachments;
}

/**
 * Quote + attachments for one incoming mention. Never throws: a failed
 * download or a quote the API refuses must not cost the user their message.
 */
export async function collectContext(
  input: {
    message: any;
    botOpenId?: string;
    quoteMaxChars?: number;
  },
  deps: ContextDeps,
): Promise<CollectedContext> {
  const errors: string[] = [];
  const currentAttachments: BridgeAttachment[] = [];
  let quotedAttachments: BridgeAttachment[] = [];
  let quote: string | undefined;

  const parentId = typeof input.message?.parent_id === "string" ? input.message.parent_id : "";
  const rootId = typeof input.message?.root_id === "string" ? input.message.root_id : "";
  const selfId = typeof input.message?.message_id === "string" ? input.message.message_id : "";
  // A message that is its own thread root quotes nothing; fetching it would
  // echo the user's own text back as `quote`.
  const quotedId = parentId && parentId !== selfId ? parentId : rootId && rootId !== selfId ? rootId : "";
  if (quotedId) {
    try {
      const quoted = await deps.getQuotedContext({ parentId, rootId });
      if (quoted) {
        const maxChars = input.quoteMaxChars ?? 8000;
        quote = quoted.text.length > maxChars ? `${quoted.text.slice(0, maxChars)}\n…(truncated)` : quoted.text;
        if (!quote.trim() && quoted.attachments.length === 0) quote = undefined;
        quotedAttachments = await saveAttachments(quoted.attachments, quoted.messageId, deps, errors);
      }
    } catch (error) {
      const message = errorMessage(error);
      errors.push(`quote: ${message}`);
      deps.log("bridge.quote_failed", { parentId, rootId, error: message });
    }
  }

  const current = extractMessageAttachments(input.message);
  currentAttachments.push(...(await saveAttachments(current, input.message?.message_id ?? "", deps, errors)));

  return {
    ...(quote ? { quote } : {}),
    // The message's own files first: the agent reads those before chasing the quote.
    attachments: [...currentAttachments, ...quotedAttachments],
    errors,
  };
}

async function saveAttachments(
  references: QuotedAttachment[],
  messageId: string,
  deps: ContextDeps,
  errors: string[],
): Promise<BridgeAttachment[]> {
  const saved: BridgeAttachment[] = [];
  let imageIndex = 0;
  for (const reference of references) {
    try {
      if (reference.kind === "image") {
        const resource = await withTimeout(deps.download(messageId, reference.fileKey, "image"), DOWNLOAD_TIMEOUT_MS);
        imageIndex += 1;
        const name = imageFileName(imageIndex, detectImageMime(resource.bytes, resource.mimeType));
        const path = saveToInbox(deps.inboxDir, messageId, name, resource.bytes);
        saved.push({ kind: "image", path, name, bytes: resource.bytes.length });
        deps.log("bridge.attachment_saved", { messageId, kind: "image", path, bytes: resource.bytes.length });
        continue;
      }
      const name = reference.fileName || `${reference.fileKey}.bin`;
      const resource = await withTimeout(deps.download(messageId, reference.fileKey, "file"), DOWNLOAD_TIMEOUT_MS);
      const path = saveToInbox(deps.inboxDir, messageId, name, resource.bytes);
      const kind = attachmentKind(name);
      saved.push({ kind, path, name, bytes: resource.bytes.length });
      deps.log("bridge.attachment_saved", { messageId, kind, path, bytes: resource.bytes.length });
    } catch (error) {
      const message = errorMessage(error);
      errors.push(`${reference.fileName ?? reference.fileKey}: ${message}`);
      deps.log("bridge.attachment_failed", {
        messageId,
        kind: reference.kind,
        fileKey: reference.fileKey,
        fileName: reference.fileName,
        error: message,
      });
    }
  }
  return saved;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
