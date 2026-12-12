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
 *
 * buildCard above is the running/streaming card and the TEXT-ONLY final path
 * (HTTP /card/final). The bridge's own reply paths finalize with buildFinalCard
 * (style A): thin status header, collapsed steps panel, one answer markdown
 * element, grey notation footer.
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

/** One rendered tool step (the run mirror's MirrorStep is structurally identical). */
export type CardStep = { name: string; hint: string };

/**
 * The structured FINAL card (style A, "干净应用风", the owner's pick from
 * scripts/preview-cards.mjs): a thin status header, a COLLAPSED steps panel,
 * the answer as ONE markdown element, and a grey notation-size footer.
 * Every field is optional except status — the footer/title only carry what
 * the bridge actually obtained (no placeholders).
 */
export type FinalCardInput = {
  status: CardFinalStatus;
  /** The Orca bot name, e.g. "gh" (header title prefix). */
  botName?: string;
  /** The real turn duration measured in the bridge. */
  elapsedMs?: number;
  /** Tool steps, oldest first; the newest maxSteps are rendered. */
  steps?: CardStep[];
  /** Newest steps rendered (default 12, same as the streaming frames). */
  maxSteps?: number;
  /** The answer markdown — one element; code fences/tables/bold render. */
  answer?: string;
  /** Failure reason: short form in the header, full form kept by the caller in the answer. */
  reason?: string;
  /** Footer: the model id, when the bridge could read it (bare, no prefix). */
  model?: string;
  /** Footer: the session/chat title, when the bridge could read it (bare, no prefix). */
  sessionTitle?: string;
  /** Footer: the CURRENT context size in tokens, when the session file resolved. */
  contextTokens?: number;
};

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

// ---------------------------------------------------------------------------
// The structured final card (style A)
// ---------------------------------------------------------------------------

/** `12.4s` under a minute, `2m05s` above (the footer/header elapsed form). */
export function formatElapsedMs(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/**
 * Compact token count for the footer: <1000 → `812`, <1M → one decimal
 * `253.6k`, else `1.2M`. A k value that rounds up to 1000.0 becomes 1.0M.
 */
export function formatTokenCount(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = (n / 1000).toFixed(1);
    return k === "1000.0" ? "1.0M" : `${k}k`;
  }
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * Step lines, newest last, capped. A run of consecutive steps with the SAME
 * tool name collapses to ONE line `🔧 name ×N` carrying the LAST step's hint
 * (when it has one); a single step stays `🔧 name: hint`. Different tool names
 * never merge. The cap slices REAL steps before merging, and the omission
 * marker counts EVERY real step not rendered — never merged lines. "" when
 * nothing is rendered. Shared by the streaming frames and the final panel so
 * the two always agree on the line format.
 */
export function renderStepLines(steps: CardStep[], cap: number): string {
  const shown = cap > 0 ? steps.slice(-cap) : [];
  const lines: string[] = [];
  for (let start = 0; start < shown.length; ) {
    let end = start + 1;
    while (end < shown.length && shown[end]!.name === shown[start]!.name) end += 1;
    const count = end - start;
    const last = shown[end - 1]!;
    const hint = last.hint ? `: ${last.hint}` : "";
    lines.push(count > 1 ? `🔧 ${last.name} ×${count}${hint}` : `🔧 ${last.name}${hint}`);
    start = end;
  }
  if (steps.length > shown.length) {
    lines.unshift(`…(${steps.length - shown.length} earlier steps omitted)`);
  }
  return lines.join("\n");
}

/** The header's short failure reason: one line, whitespace collapsed, capped. */
function shortReason(reason: string): string {
  const line = reason.replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

function finalTitle(input: FinalCardInput, shownSteps: number): string {
  const parts: string[] = [];
  if (input.botName) parts.push(input.botName);
  if (input.status === "done") {
    parts.push("完成");
    if (input.elapsedMs !== undefined) parts.push(formatElapsedMs(input.elapsedMs));
    if (shownSteps > 0) parts.push(`${shownSteps} 步`);
  } else if (input.status === "failed") {
    parts.push("失败");
    if (input.reason?.trim()) parts.push(shortReason(input.reason));
  } else {
    parts.push("已停止");
  }
  return parts.join(" · ");
}

/**
 * Footer titles/models are capped so one absurdly long chat title can never
 * push the card chrome past CARD_MAX_BYTES (the answer budget assumes the
 * chrome fits). Whitespace is collapsed: the footer stays ONE line.
 */
const FOOTER_FIELD_MAX_CHARS = 80;

function footerField(value: string): string {
  const line = value.trim().replace(/\s+/g, " ");
  return line.length > FOOTER_FIELD_MAX_CHARS ? `${line.slice(0, FOOTER_FIELD_MAX_CHARS)}…` : line;
}

/**
 * Footer fields actually obtained; "" when there is nothing to show. One line:
 * `用时 12.4s · 上下文 253.6k · Home · deepseek-v4-1-flash` — the title and the
 * model are bare (no prefix), every missing item is dropped, never a placeholder.
 */
function finalFooterText(input: FinalCardInput): string {
  const parts: string[] = [];
  if (input.elapsedMs !== undefined) parts.push(`用时 ${formatElapsedMs(input.elapsedMs)}`);
  if (input.contextTokens !== undefined && Number.isFinite(input.contextTokens) && input.contextTokens >= 0) {
    parts.push(`上下文 ${formatTokenCount(input.contextTokens)}`);
  }
  if (input.sessionTitle?.trim()) parts.push(footerField(input.sessionTitle));
  if (input.model?.trim()) parts.push(footerField(input.model));
  return parts.join(" · ");
}

/**
 * The collapsed steps panel, exactly the preview A chrome: grey border,
 * grey-50 header band, the down-small icon on the right. Collapsed by default.
 */
function buildStepsPanel(title: string, markdown: string) {
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: { tag: "plain_text", content: title },
      background_color: "grey-50",
      vertical_align: "center",
      padding: "4px 0px 4px 8px",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    border: { color: "grey-200", corner_radius: "6px" },
    vertical_spacing: "8px",
    padding: "8px 8px 8px 8px",
    elements: [{ tag: "markdown", content: markdown }],
  };
}

/**
 * Build the FINAL style-A card. Byte budget (same rule as the old
 * renderFinalMirrorBody): the answer is fitted FIRST against the bytes the
 * header/footer/wrapper leave; then the OLDEST steps are dropped until the
 * whole card JSON fits — the answer is never cut to make room for steps.
 * The collapsed panel's content counts towards CARD_MAX_BYTES like everything
 * else (Feishu measures the whole JSON, collapsed or not).
 *
 * schema 2.0 rejects the 1.0 `note` tag (err 200861), so the footer is a
 * notation-size grey markdown element — the degradation the A preview shipped.
 */
export function buildFinalCard(input: FinalCardInput) {
  const steps = input.steps ?? [];
  const maxSteps = Math.max(1, input.maxSteps ?? 12);
  const footer = finalFooterText(input);
  const rawAnswer = sanitizeCardMarkdown(input.answer ?? "").trim();

  const assemble = (answer: string, cap: number) => {
    const shownCount = Math.min(cap, steps.length);
    const stepLines = sanitizeCardMarkdown(renderStepLines(steps, cap));
    const elements: object[] = [];
    if (stepLines) elements.push(buildStepsPanel(`执行过程 · ${shownCount} 步`, stepLines));
    if (answer) elements.push({ tag: "markdown", content: answer });
    else if (!stepLines) elements.push({ tag: "markdown", content: " " });
    if (footer) {
      elements.push({ tag: "hr" });
      elements.push({ tag: "markdown", content: `<font color='grey'>${footer}</font>`, text_size: "notation" });
    }
    return {
      schema: "2.0",
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: headerTemplate(input.status),
        title: { tag: "plain_text", content: finalTitle(input, shownCount) },
      },
      body: { vertical_spacing: "12px", elements },
    };
  };

  // fitCardBody measures a running-card wrapper (~700B overhead) on purpose;
  // subtracting the final card's own chrome keeps the answer safely inside.
  const chromeBytes = Buffer.byteLength(JSON.stringify(assemble("", 0)), "utf8");
  const budget = Math.max(CARD_MAX_BYTES - chromeBytes, 1024);
  const answer = fitCardBody(rawAnswer, budget).text.trim();
  for (let cap = Math.min(maxSteps, steps.length); cap > 0; cap -= 1) {
    const card = assemble(answer, cap);
    if (Buffer.byteLength(JSON.stringify(card), "utf8") <= CARD_MAX_BYTES) return card;
  }
  return assemble(answer, 0);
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
