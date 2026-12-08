/**
 * Markdown -> Feishu message rendering (pure, no IO).
 *
 * Ported from pi-feishu-bridge `src/feishu/rich-text.ts`. A plain `text`
 * message shows `**bold**` and `## titles` literally, so an answer that looks
 * like markdown is sent as:
 *
 *   post        `msg_type: post` — Feishu's rich text; inline styles, links,
 *               lists and headings render, old clients still show plain text
 *   interactive a JSON 2.0 markdown card — tables, code blocks, long answers;
 *               split into several cards when one would exceed 30KB
 *   text        everything else; cheapest and the current default
 *
 * The mode choice, the post chunking (3500 chars) and the card splitting are
 * kept byte-for-byte with the pi version except for the copy-markdown button,
 * which would need a card callback in Orca that does not exist.
 */

type LocaleKey = "zh_cn" | "en_us";

type PostTextElement = { tag: "text"; text: string; style?: string[] };
type PostLinkElement = { tag: "a"; text: string; href: string };
type PostElement = PostTextElement | PostLinkElement;

export type FeishuMessageMode = "text" | "post" | "interactive";
export type Language = "zh" | "en";
export type MarkdownCardPart = { card: object; markdown: string };

/** Below this, a plain text message is less noisy than a post. */
const POST_LENGTH_THRESHOLD = 250;
/** Long answers go straight to cards: posts get cramped past a few screens. */
const INTERACTIVE_LENGTH_THRESHOLD = 1200;
/** Feishu truncates post bodies well before this; split with room to spare. */
export const MAX_POST_CHARS = 3500;
/** Feishu rejects a card JSON larger than 30KB; stay under it with margin. */
export const MAX_CARD_BYTES = 29 * 1024;

export function chooseMessageMode(text: string): FeishuMessageMode {
  const trimmed = text.trim();
  if (!trimmed) return "text";
  const metrics = analyzeText(trimmed);
  if (
    trimmed.length >= INTERACTIVE_LENGTH_THRESHOLD ||
    metrics.hasTable ||
    metrics.codeBlockCount > 0 ||
    metrics.headingCount >= 3 ||
    metrics.listItemCount >= 8 ||
    metrics.linkCount >= 5
  ) {
    return "interactive";
  }
  if (metrics.lineCount >= 2 && (metrics.looksLikeMarkdown || trimmed.length >= POST_LENGTH_THRESHOLD)) {
    return "post";
  }
  return "text";
}

/**
 * Guess the answer language from its first characters: CJK anywhere in the
 * opening lines means the card/post fallbacks should be Chinese. The bridge
 * has no per-chat language setting, unlike the pi extension's config.
 */
export function detectLanguage(text: string): Language {
  return /[\u4e00-\u9fff]/.test(text.slice(0, 400)) ? "zh" : "en";
}

export function buildMarkdownCardParts(text: string, language: Language = detectLanguage(text)): MarkdownCardPart[] {
  const trimmed = text.trim() || emptyResponse(language);
  const { title, body } = extractMarkdownTitle(trimmed, language);
  const fullCard = createMarkdownCard(title, body || trimmed);
  if (byteSize(fullCard) < MAX_CARD_BYTES) {
    const markdown = body || trimmed;
    return [{ card: createMarkdownCard(title, markdown), markdown }];
  }

  const parts = splitMarkdownToFit(body || trimmed, title);
  if (parts.length === 1) return [{ card: createMarkdownCard(title, parts[0] ?? ""), markdown: parts[0] ?? "" }];
  return parts.map((part, index) => ({
    card: createMarkdownCard(`${title} (${index + 1}/${parts.length})`, part),
    markdown: part,
  }));
}

export function createMarkdownCard(title: string, content: string) {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
      template: "blue",
    },
    body: {
      elements: [{ tag: "markdown", content }],
    },
  };
}

/** `msg_type: post` payloads, split at MAX_POST_CHARS with the title numbered. */
export function buildPostMessages(text: string, language: Language = detectLanguage(text)) {
  const chunks = splitText(text.trim() || emptyResponse(language), MAX_POST_CHARS);
  return chunks.map((chunk, index) => {
    const parsed = markdownToPost(chunk, language);
    const title = chunks.length > 1 ? `${parsed.title} (${index + 1}/${chunks.length})` : parsed.title;
    const locale = language === "en" ? "en_us" : "zh_cn";
    const post = {
      title,
      content: parsed.content.length ? parsed.content : [[{ tag: "text", text: chunk }]],
    };
    // Feishu needs both locales or it renders an empty post on the other one.
    return { [locale]: post, [fallbackLocale(locale)]: post };
  });
}

function analyzeText(text: string) {
  const lines = text.split(/\r?\n/);
  const lineCount = lines.filter((line) => line.trim()).length;
  const tableLineCount = lines.filter((line) => /^\s*\|.+\|\s*$/.test(line)).length;
  const hasTableSeparator = lines.some((line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line));
  const fences = (text.match(/```/g) || []).length;
  return {
    lineCount,
    looksLikeMarkdown: looksLikeMarkdown(text),
    hasTable: tableLineCount >= 2 && hasTableSeparator,
    codeBlockCount: fences >= 2 ? Math.floor(fences / 2) : 0,
    headingCount: lines.filter((line) => /^#{1,6}\s+\S/.test(line.trim())).length,
    listItemCount: lines.filter((line) => /^\s*([-*+]|\d+\.)\s+\S/.test(line)).length,
    linkCount: (text.match(/\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/g) || []).length,
  };
}

function looksLikeMarkdown(text: string) {
  return [
    /^#{1,6}\s+\S/m,
    /^\s*[-*+]\s+\S/m,
    /^\s*\d+\.\s+\S/m,
    /^>\s+\S/m,
    /```[\s\S]*?```/,
    /\*\*[^*\n][\s\S]*?\*\*/,
    /`[^`\n]+`/,
    /\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/,
    /^\s*\|.+\|\s*$/m,
  ].some((pattern) => pattern.test(text));
}

function markdownToPost(text: string, language: Language) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const titleIndex = lines.findIndex((line) => line.trim());
  const firstLine = titleIndex >= 0 ? (lines[titleIndex] ?? "").trim() : "";
  const heading = firstLine.match(/^#{1,6}\s+(.+)$/);
  const title = cleanInlineMarkdown(heading?.[1] || firstLine || replyTitle(language)).slice(0, 120);
  const content: PostElement[][] = [];
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (i === titleIndex) continue;
    if (/^```/.test(trimmed)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }

    if (inCodeBlock) {
      content.push([{ tag: "text", text: raw }]);
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      content.push([{ tag: "text", text: cleanInlineMarkdown(headingMatch[1] ?? ""), style: ["bold"] }]);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s+(.+)$/);
    if (quoteMatch) {
      content.push([{ tag: "text", text: `> ${cleanInlineMarkdown(quoteMatch[1] ?? "")}` }]);
      continue;
    }

    const listMatch = trimmed.match(/^([-*+]|\d+\.)\s+(.+)$/);
    if (listMatch) {
      const marker = listMatch[1] ?? "-";
      content.push([{ tag: "text", text: `${/\d+\./.test(marker) ? marker : "•"} ${cleanInlineMarkdown(listMatch[2] ?? "")}` }]);
      continue;
    }

    if (/^\s*\|.+\|\s*$/.test(raw)) {
      content.push([{ tag: "text", text: formatTableLine(raw) }]);
      continue;
    }

    content.push(parseInlineElements(trimmed));
  }

  return { title, content };
}

function extractMarkdownTitle(text: string, language: Language) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const titleIndex = lines.findIndex((line) => line.trim());
  if (titleIndex < 0) return { title: replyTitle(language), body: text };
  const firstLine = (lines[titleIndex] ?? "").trim();
  const heading = firstLine.match(/^#{1,6}\s+(.+)$/);
  const title = cleanInlineMarkdown(heading?.[1] || firstLine || replyTitle(language)).slice(0, 120);
  const body = lines
    .filter((_, index) => index !== titleIndex)
    .join("\n")
    .trim();
  return { title, body };
}

function splitMarkdownToFit(markdown: string, title: string) {
  const queue = splitMarkdownBlocks(markdown);
  const parts: string[] = [];
  let current = "";

  for (const block of queue) {
    if (!block.trim()) continue;
    const candidate = current ? `${current}\n\n${block}` : block;
    if (fitsMarkdownCard(title, candidate)) {
      current = candidate;
      continue;
    }
    if (current) {
      parts.push(current);
      current = "";
    }
    if (fitsMarkdownCard(title, block)) {
      current = block;
      continue;
    }
    parts.push(...splitOversizedBlock(block, title));
  }

  if (current) parts.push(current);
  return parts.length ? parts : [markdown];
}

/** Split on `##`, then `###`, then blank lines: keeps fences/tables inside a part. */
function splitMarkdownBlocks(markdown: string) {
  return splitByHeading(markdown, /^##\s+/m)
    .flatMap((block) => splitByHeading(block, /^###\s+/m))
    .flatMap((block) => block.split(/\n{2,}/))
    .map((block) => block.trim())
    .filter(Boolean);
}

function splitByHeading(markdown: string, pattern: RegExp) {
  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (pattern.test(line) && current.length) {
      blocks.push(current.join("\n").trim());
      current = [];
    }
    current.push(line);
  }
  if (current.length) blocks.push(current.join("\n").trim());
  return blocks.filter(Boolean);
}

function splitOversizedBlock(block: string, title: string) {
  const parts: string[] = [];
  let current = "";
  for (const line of block.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (fitsMarkdownCard(title, candidate)) {
      current = candidate;
      continue;
    }
    if (current) {
      parts.push(current);
      current = "";
    }
    if (fitsMarkdownCard(title, line)) {
      current = line;
      continue;
    }
    parts.push(...splitLongText(line, title));
  }
  if (current) parts.push(current);
  return parts;
}

function splitLongText(text: string, title: string) {
  const parts: string[] = [];
  let rest = text;
  while (rest) {
    let low = 1;
    let high = rest.length;
    let best = 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (fitsMarkdownCard(title, rest.slice(0, mid))) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    parts.push(rest.slice(0, best));
    rest = rest.slice(best);
  }
  return parts;
}

function fitsMarkdownCard(title: string, content: string) {
  // Measure with the longest `(i/n)` suffix the splitter can append: the part
  // cards carry a numbered title, and a title a few characters longer must not
  // push an otherwise fitting part over the 30KB limit.
  return byteSize(createMarkdownCard(`${title} (88/88)`, content)) < MAX_CARD_BYTES;
}

export function byteSize(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function parseInlineElements(text: string): PostElement[] {
  const out: PostElement[] = [];
  const linkPattern = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let lastIndex = 0;
  for (const match of text.matchAll(linkPattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      out.push({ tag: "text", text: cleanInlineMarkdown(text.slice(lastIndex, index)) });
    }
    out.push({ tag: "a", text: cleanInlineMarkdown(match[1] ?? ""), href: match[2] ?? "" });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    out.push({ tag: "text", text: cleanInlineMarkdown(text.slice(lastIndex)) });
  }
  return out.length ? out : [{ tag: "text", text }];
}

function cleanInlineMarkdown(text: string) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .trim();
}

/** Post messages have no table element, so flatten rows to cells and drop the separator row. */
function formatTableLine(line: string) {
  const cells = line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
  if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return "----------------";
  return cells.join("  |  ");
}

function splitText(text: string, max: number) {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}

function fallbackLocale(locale: LocaleKey): LocaleKey {
  return locale === "zh_cn" ? "en_us" : "zh_cn";
}

function replyTitle(language: Language) {
  return language === "en" ? "Reply" : "回复";
}

function emptyResponse(language: Language) {
  return language === "en" ? "(empty response)" : "（空回复）";
}
