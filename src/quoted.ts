/**
 * Read a quoted (parent) message as plain text.
 *
 * Ported from pi-feishu-bridge `src/feishu/interactive-card.ts`. The bridge
 * forwards `quote` in the webhook payload, so the agent knows what "this" and
 * "上面那个" refer to without asking. Interactive cards need their own walker:
 * their content is a JSON element tree, not text, and agents that receive the
 * raw JSON produce nonsense.
 *
 * CardKit 2.0 cards are read with `card_msg_content_type=user_card_content`
 * (see `FeishuBridge.getQuotedContext`); without that flag the API answers a
 * card id instead of the card the user saw.
 */

const INTERACTIVE_CARD_FALLBACK = "[Interactive Card]";

/** An attachment found inside a quoted message; `fileKey` is downloaded later. */
export type QuotedAttachment = {
  kind: "image" | "file";
  fileKey: string;
  fileName?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readCardTemplateVariables(parsed: Record<string, unknown>): Map<string, string> {
  const variables = new Map<string, string>();
  const candidates = [parsed.variables, parsed.template_variable, parsed.template_variables];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    for (const [key, value] of Object.entries(candidate)) {
      if (typeof value === "string") variables.set(key, value);
      else if (value != null && typeof value !== "object") variables.set(key, String(value));
    }
  }
  return variables;
}

function applyCardTemplateVariables(text: string, variables: Map<string, string>): string {
  if (variables.size === 0) return text;
  return text.replace(/\$\{([A-Za-z0-9_.-]+)\}|\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, a, b) => {
    const variableName = typeof a === "string" ? a : b;
    return variables.get(variableName) ?? match;
  });
}

function pushText(parts: string[], value: unknown, variables: Map<string, string>) {
  if (typeof value !== "string") return;
  const text = applyCardTemplateVariables(value, variables).trim();
  if (text) parts.push(text);
}

function extractFromTextObject(textObj: unknown, variables: Map<string, string>): string | undefined {
  if (!isRecord(textObj)) return undefined;
  if (typeof textObj.content === "string") return applyCardTemplateVariables(textObj.content, variables);
  if (typeof textObj.text === "string") return applyCardTemplateVariables(textObj.text, variables);
  return undefined;
}

/** Walk one card element, collecting readable text and image references. */
export function extractInteractiveElementText(
  element: unknown,
  variables: Map<string, string>,
  attachments: QuotedAttachment[],
  depth = 0,
): string[] {
  if (depth > 12 || !isRecord(element)) return [];
  const parts: string[] = [];
  const tag = typeof element.tag === "string" ? element.tag : "";

  if (tag === "img" || tag === "image") {
    const key =
      typeof element.img_key === "string"
        ? element.img_key
        : typeof element.image_key === "string"
          ? element.image_key
          : undefined;
    if (key) attachments.push({ kind: "image", fileKey: key });
  }

  if (tag === "div" || tag === "markdown" || tag === "lark_md" || tag === "plain_text" || tag === "note") {
    const direct = extractFromTextObject(element.text, variables);
    if (direct) parts.push(direct);
    if (typeof element.content === "string") pushText(parts, element.content, variables);
  }

  if (tag === "button") {
    const label = extractFromTextObject(element.text, variables);
    if (label) parts.push(`[按钮] ${label}`);
  }

  if (tag === "column_set" && Array.isArray(element.columns)) {
    for (const column of element.columns) {
      parts.push(...extractInteractiveElementText(column, variables, attachments, depth + 1));
    }
  }

  if (Array.isArray(element.elements)) {
    for (const child of element.elements) {
      parts.push(...extractInteractiveElementText(child, variables, attachments, depth + 1));
    }
  }
  if (Array.isArray(element.fields)) {
    for (const field of element.fields) {
      if (!isRecord(field)) continue;
      const fieldText = extractFromTextObject(field.text, variables);
      if (fieldText) parts.push(fieldText);
    }
  }

  // schema 2.0 / nested containers
  for (const key of ["body", "header", "card"]) {
    if (isRecord(element[key])) {
      parts.push(...extractInteractiveElementText(element[key], variables, attachments, depth + 1));
    }
  }

  return parts;
}

function readHeaderTitle(parsed: Record<string, unknown>, variables: Map<string, string>): string | undefined {
  const header = isRecord(parsed.header) ? parsed.header : undefined;
  if (!header) return undefined;
  const title = extractFromTextObject(header.title, variables);
  const subtitle = extractFromTextObject(header.subtitle, variables);
  return [title, subtitle].filter(Boolean).join(" — ") || undefined;
}

function readElementArrays(parsed: Record<string, unknown>): unknown[][] {
  const arrays: unknown[][] = [];
  const body = isRecord(parsed.body) ? parsed.body : undefined;
  for (const candidate of [parsed.elements, body?.elements]) {
    if (Array.isArray(candidate)) arrays.push(candidate);
  }
  for (const candidate of [parsed.i18n_elements, body?.i18n_elements]) {
    if (!isRecord(candidate)) continue;
    // Prefer Chinese, then English, then whatever locale exists.
    for (const locale of ["zh_cn", "en_us", ...Object.keys(candidate)]) {
      const localeElements = candidate[locale];
      if (Array.isArray(localeElements)) arrays.push(localeElements);
    }
  }
  return arrays;
}

/**
 * Interactive card JSON -> plain text. Falls back to the raw content (capped)
 * instead of throwing: a quoted card the bridge cannot parse still beats
 * dropping the quote silently.
 */
export function extractTextFromInteractiveCard(
  content: string,
  options?: { maxChars?: number },
): { text: string; attachments: QuotedAttachment[] } {
  const attachments: QuotedAttachment[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content || "{}");
  } catch {
    const fallback = content?.trim() ? content.trim().slice(0, options?.maxChars ?? 8000) : INTERACTIVE_CARD_FALLBACK;
    return { text: fallback, attachments };
  }

  // Some events wrap the card: { type, data: { card } } or { card }.
  if (isRecord(parsed)) {
    if (parsed.type === "interactive" && isRecord(parsed.card)) parsed = parsed.card;
    else if (isRecord(parsed.card)) parsed = parsed.card;
    else if (isRecord(parsed.data) && isRecord(parsed.data.card)) parsed = parsed.data.card;
  }

  if (!isRecord(parsed)) {
    return { text: INTERACTIVE_CARD_FALLBACK, attachments };
  }

  const variables = readCardTemplateVariables(parsed);
  const parts: string[] = [];
  const header = readHeaderTitle(parsed, variables);
  if (header) parts.push(header);

  for (const elements of readElementArrays(parsed)) {
    for (const element of elements) {
      parts.push(...extractInteractiveElementText(element, variables, attachments));
    }
  }

  // Second pass over the whole tree, in case the schema variant was not matched.
  if (!parts.length) {
    parts.push(...extractInteractiveElementText(parsed, variables, attachments));
  }

  let text = parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) {
    text = `${INTERACTIVE_CARD_FALLBACK}\n${JSON.stringify(parsed).slice(0, 1500)}`;
  }

  const maxChars = options?.maxChars ?? 12000;
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…(truncated)`;
  return { text, attachments };
}

/** Any message type -> text + attachment references (used for quoted parents). */
export function extractTextFromMsgType(
  msgType: string,
  content: string,
  botOpenId?: string,
): { text: string; attachments: QuotedAttachment[] } {
  const attachments: QuotedAttachment[] = [];
  if (msgType === "interactive") return extractTextFromInteractiveCard(content);
  try {
    const json = JSON.parse(content || "{}") as Record<string, unknown>;
    if (msgType === "text") {
      let text = String(json.text ?? "");
      if (botOpenId) text = text.replace(new RegExp(`@?${botOpenId}`, "g"), "");
      return { text: text.trim(), attachments };
    }
    if (msgType === "post") {
      const post = isRecord(json.post) ? json.post : json;
      const localeCandidate =
        post.zh_cn ?? post.en_us ?? Object.values(post).find((value) => isRecord(value) && Array.isArray(value.content));
      const parts: string[] = [];
      if (isRecord(localeCandidate)) {
        if (typeof localeCandidate.title === "string" && localeCandidate.title.trim()) parts.push(localeCandidate.title.trim());
        for (const paragraph of (localeCandidate.content as unknown[]) || []) {
          if (!Array.isArray(paragraph)) continue;
          for (const element of paragraph) {
            if (!isRecord(element)) continue;
            if ((element.tag === "text" || element.tag === "a") && typeof element.text === "string") parts.push(element.text);
            if (element.tag === "at") parts.push(`@${typeof element.user_name === "string" ? element.user_name : "user"}`);
            if ((element.tag === "img" || element.tag === "image") && typeof element.image_key === "string") {
              attachments.push({ kind: "image", fileKey: element.image_key });
            }
          }
        }
      }
      return { text: parts.join("").trim(), attachments };
    }
    if (msgType === "image" && typeof json.image_key === "string") {
      attachments.push({ kind: "image", fileKey: json.image_key });
      return { text: "", attachments };
    }
    if (msgType === "file" && typeof json.file_key === "string") {
      attachments.push({
        kind: "file",
        fileKey: json.file_key,
        fileName: typeof json.file_name === "string" ? json.file_name : undefined,
      });
      return { text: "", attachments };
    }
    if (msgType === "media" && typeof json.file_key === "string") {
      attachments.push({
        kind: "file",
        fileKey: json.file_key,
        fileName: typeof json.file_name === "string" ? json.file_name : undefined,
      });
      return { text: "", attachments };
    }
  } catch {
    // Not JSON: fall through to the raw-content fallback.
  }
  return { text: content?.trim() ? content.trim().slice(0, 2000) : `[${msgType}]`, attachments };
}
