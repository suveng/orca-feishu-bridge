/**
 * The "reply in progress" card: CardKit JSON 2.0, pure functions, no IO.
 *
 * Ported from pi-feishu-bridge `src/feishu/card-builder.ts` (+ the local-asset
 * downgrade from image-send/file-send, which matters here because a card only
 * accepts `image_key` — a local path in the markdown makes the whole update
 * fail with 200570).
 *
 * One card per answer:
 *   running  标题「回复中」, body streams into element_id `content`, stop button
 *   done     「回复」 green, body frozen, no button
 *   failed   「出错了」 red
 *   stopped  「已停止」 grey (the stop button was pressed)
 */

export type CardStatus = "running" | "done" | "failed" | "stopped";
export type CardFinalStatus = "done" | "failed" | "stopped";

/** Callback id of the stop button; a card action carrying it is a stop request. */
export const STOP_ACTION = "orca_feishu_stop";
/** CardKit streams into this element; it must exist when the card is created. */
export const CARD_CONTENT_ELEMENT_ID = "content";
export const WAITING_TEXT = "正在回复…";
export const STOP_LABEL = "停止";

/** Feishu rejects card JSON above 30KB. Keep a margin for the platform's own fields. */
export const CARD_MAX_BYTES = 30 * 1024;

/** Truncation marker appended when the answer does not fit in one card. */
export function truncatedMarker(droppedChars: number): string {
  return `\n\n…(truncated: ${droppedChars} more characters)`;
}

export type BuildCardInput = {
  status: CardStatus;
  body?: string;
  /** Streaming only applies while the card is running. */
  streaming?: boolean;
  /** Client-side typewriter speed, ms between printed characters (default 50). */
  printFrequencyMs?: number;
  /** Characters printed per tick (default 1). */
  printStep?: number;
  /** Identity carried into the stop-button callback (the bridge has no run id). */
  replyToMessageId: string;
  rootId?: string;
  chatId?: string;
  /** Override the status title. */
  title?: string;
  /** Truncate the body to fit the 30KB card limit (default true). */
  fit?: boolean;
};

export function buildCard(input: BuildCardInput) {
  const running = input.status === "running";
  const rawBody = sanitizeCardMarkdown(input.body ?? "");
  const fitted = input.fit === false ? { text: rawBody, truncated: false, droppedChars: 0 } : fitCardBody(rawBody);
  const body = fitted.text.trim();

  const elements: object[] = [
    {
      tag: "markdown",
      element_id: CARD_CONTENT_ELEMENT_ID,
      content: body || (running ? WAITING_TEXT : " "),
    },
  ];
  // A running card without a stop button cannot be aborted: always include it.
  if (running) {
    elements.push(buildStopButton(stopActionValue(input)));
  }

  const config: Record<string, unknown> = {
    wide_screen_mode: true,
    update_multi: true,
    streaming_mode: Boolean(input.streaming && running),
  };
  if (input.streaming && running) {
    config.streaming_config = {
      print_frequency_ms: { default: input.printFrequencyMs ?? 50 },
      print_step: { default: input.printStep ?? 1 },
    };
  }

  return {
    schema: "2.0",
    config,
    header: {
      template: headerTemplate(input.status),
      title: { tag: "plain_text", content: input.title || titleForStatus(input.status) },
    },
    body: { elements },
  };
}

/** CardKit 2.0 stop button: a `button` with a callback behaviour, no action module. */
export function buildStopButton(value: { action: string; reply_to_message_id: string; card_id?: string; root_id?: string }) {
  return {
    tag: "button",
    type: "danger",
    text: { tag: "plain_text", content: STOP_LABEL },
    value,
    behaviors: [{ type: "callback", value }],
  };
}

/**
 * What the stop button sends back. The card id is added right before the card
 * is created (it does not exist earlier), the root id comes from the mention
 * that woke the run so the bridge can log the thread it belongs to.
 */
export function stopActionValue(input: { replyToMessageId: string; rootId?: string; chatId?: string }) {
  return {
    action: STOP_ACTION,
    reply_to_message_id: input.replyToMessageId,
    ...(input.rootId ? { root_id: input.rootId } : {}),
    ...(input.chatId ? { chat_id: input.chatId } : {}),
  };
}

/** `{status: "stopped", ...}` when `value` is a stop callback, else undefined. */
export function parseStopActionValue(value: unknown): { replyToMessageId?: string; cardId?: string; rootId?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.action !== STOP_ACTION) return undefined;
  return {
    replyToMessageId: typeof raw.reply_to_message_id === "string" ? raw.reply_to_message_id : undefined,
    cardId: typeof raw.card_id === "string" ? raw.card_id : undefined,
    rootId: typeof raw.root_id === "string" ? raw.root_id : undefined,
  };
}

/**
 * Feishu card markdown cannot reference local files: images need an `image_key`
 * and file links don't resolve for the reader. A local path in the body makes
 * the element update fail, so downgrade it to a caption first.
 */
export function sanitizeCardMarkdown(text: string): string {
  if (!text) return "";
  const withoutImages = text.replace(
    /!\[([^\]]*)\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/g,
    (all: string, alt: string, rawPath: string) => {
      const target = String(rawPath ?? "").trim();
      if (!target || isRemoteUrl(target)) return all;
      const caption = String(alt ?? "").trim();
      return caption ? `（图片见下：${caption}）` : "（图片见下）";
    },
  );
  return withoutImages.replace(
    /\[([^\]]*)\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/g,
    (all: string, label: string, rawPath: string, offset: number, whole: string) => {
      const target = String(rawPath ?? "").trim();
      if (!target || isRemoteUrl(target)) return all;
      // `![](…)` was handled above; don't downgrade it twice.
      if (offset > 0 && whole[offset - 1] === "!") return all;
      const name = String(label ?? "").trim() || target.split("/").pop() || target;
      return `（本地文件：${name}）`;
    },
  );
}

function isRemoteUrl(target: string) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

/**
 * Cut the body so the whole card stays under CARD_MAX_BYTES. Returns the text
 * plus how much was dropped so the caller (and the log line) can say so.
 */
export function fitCardBody(text: string, maxBytes = CARD_MAX_BYTES): { text: string; truncated: boolean; droppedChars: number } {
  const measure = (candidate: string) => cardByteSize(candidate);
  if (measure(text) <= maxBytes) return { text, truncated: false, droppedChars: 0 };

  // Binary search on characters: a CJK char is 3 bytes, so byte/char ratio varies.
  let low = 0;
  let high = text.length;
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = text.slice(0, mid) + truncatedMarker(text.length - mid);
    if (measure(candidate) <= maxBytes) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const droppedChars = text.length - best;
  return { text: text.slice(0, best) + truncatedMarker(droppedChars), truncated: true, droppedChars };
}

/**
 * Size of the card JSON, which is what Feishu measures. Measured on a running
 * card on purpose: it carries the stop button and the streaming config, so a
 * body that fits here also fits the `done` card it becomes at the end.
 */
export function cardByteSize(body: string): number {
  return Buffer.byteLength(
    JSON.stringify(
      buildCard({ status: "running", body, replyToMessageId: "om_probe", rootId: "om_probe", streaming: true, fit: false }),
    ),
    "utf8",
  );
}

export function titleForStatus(status: CardStatus) {
  if (status === "done") return "回复";
  if (status === "failed") return "出错了";
  if (status === "stopped") return "已停止";
  return "回复中";
}

export function headerTemplate(status: CardStatus) {
  if (status === "done") return "green";
  if (status === "failed") return "red";
  if (status === "stopped") return "grey";
  return "blue";
}
