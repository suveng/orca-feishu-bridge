/**
 * Who may wake the automation: the group trigger decision table.
 *
 * Ported from pi-feishu-bridge `src/feishu/group-trigger.ts`. A DM is always a
 * request; a group (or a group thread — Feishu reports both as `chat_type:
 * group`) only wakes Orca when the policy says so:
 *
 *   mention   @bot, or a GROUP_KEYWORDS hit, or (REPLY_TRIGGER) a reply to a
 *             message the bridge itself sent. This is the default.
 *   open      every group/thread message. Feishu only delivers those when the
 *             app has the sensitive `im:message.group_msg` scope (the QR flow
 *             asks for it), otherwise non-@ messages never arrive and `open`
 *             silently behaves like `mention`.
 *
 * `@所有人` alone is not an @bot: accepting it would run the automation on every
 * announcement, so such a message is ignored even under `open`.
 *
 * Pure functions only (no IO, no SDK) so the table is testable offline; the
 * WebSocket handler in `feishu.ts` feeds it one message at a time.
 */
import { extractTextFromInteractiveCard } from "./quoted.ts";

export type GroupPolicy = "mention" | "open";

/** Why a message was accepted or dropped; the same strings land in the logs. */
export type GroupTriggerReason =
  | "p2p"
  | "open"
  | "mentioned"
  | "keyword"
  | "reply_to_bot"
  | "not_mentioned"
  | "mention_all_only";

export type GroupTriggerInput = {
  chatType: "p2p" | "group" | string;
  groupPolicy: GroupPolicy;
  /** The bot's own open_id appears in `mentions`. */
  mentioned: boolean;
  /** Trigger text: the message body, mention placeholders stripped. */
  text: string;
  keywords: string[];
  /** REPLY_TRIGGER: a reply to a bot message continues without @. */
  replyTrigger: boolean;
  /** parent_id / root_id points at a message this bridge sent. */
  replyToBot: boolean;
  /** Only `@所有人` was mentioned, never this bot. */
  mentionAllOnly?: boolean;
};

export type GroupTriggerDecision = { accept: boolean; reason: GroupTriggerReason };

export const GROUP_POLICIES: readonly GroupPolicy[] = ["mention", "open"];

export function isGroupPolicy(value: unknown): value is GroupPolicy {
  return typeof value === "string" && (GROUP_POLICIES as readonly string[]).includes(value);
}

/** `GROUP_KEYWORDS="报警, 告警;build broken"` -> ["报警", "告警", "build broken"]. */
export function parseGroupKeywords(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  return value
    .split(/[,;，；]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Case-insensitive substring match, whitespace collapsed first. Chinese needs
 * no word boundaries, so a substring is the right primitive for both scripts.
 */
export function textMatchesKeywords(text: string, keywords: string[]): boolean {
  if (!keywords.length || typeof text !== "string") return false;
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normalized) return false;
  return keywords.some((keyword) => {
    const key = keyword.replace(/\s+/g, " ").trim().toLowerCase();
    return key.length > 0 && normalized.includes(key);
  });
}

/**
 * Plain text used only for the trigger decision (keywords on an interactive
 * announcement card would otherwise be invisible). The forwarded payload keeps
 * using `extractText` in feishu.ts, so this never changes what Orca receives.
 */
export function extractTriggerText(msgType: string, content: string): string {
  const type = msgType || "text";
  if (type === "interactive") {
    try {
      return extractTextFromInteractiveCard(content, { maxChars: 4000 }).text.trim();
    } catch {
      return "";
    }
  }
  try {
    const json = JSON.parse(content || "{}") as Record<string, unknown>;
    if (type === "text") return String(json.text ?? "").trim();
    if (type === "post") {
      const post = (json.post ?? json) as Record<string, unknown>;
      const parts: string[] = [];
      for (const locale of Object.values(post)) {
        if (!locale || typeof locale !== "object") continue;
        const record = locale as { title?: unknown; content?: unknown };
        if (typeof record.title === "string" && record.title.trim()) parts.push(record.title.trim());
        if (!Array.isArray(record.content)) continue;
        for (const paragraph of record.content) {
          if (!Array.isArray(paragraph)) continue;
          const line = paragraph
            .map((element: any) => {
              if (element?.tag === "text" && typeof element.text === "string") return element.text;
              if (element?.tag === "a" && typeof element.text === "string") return element.text;
              if (element?.tag === "at" && typeof element.user_name === "string") return `@${element.user_name}`;
              return "";
            })
            .join("");
          if (line.trim()) parts.push(line.trim());
        }
      }
      return parts.join("\n").trim();
    }
  } catch {
    // Not JSON: no trigger text to match on.
  }
  return "";
}

/** Does any mention in the event name this bot? */
export function mentionTargetsBot(mentions: unknown, botOpenId: string | undefined): boolean {
  if (!Array.isArray(mentions) || mentions.length === 0) return false;
  return mentions.some((mention: any) => {
    const id = mention?.id;
    if (!id) return false;
    // Without the bot's own id we cannot tell "@this bot" from "@someone else";
    // the caller probes bot/v3/info at start and treats a missing id as no match.
    if (!botOpenId) return false;
    return id.open_id === botOpenId || id.union_id === botOpenId;
  });
}

/** Did the message mention all members (`@_all`) rather than this bot? */
export function mentionsAll(mentions: unknown, content: string): boolean {
  if (Array.isArray(mentions)) {
    const hit = mentions.some(
      (mention: any) =>
        mention?.key === "@_all" || mention?.id?.open_id === "@_all" || mention?.id?.union_id === "@_all",
    );
    if (hit) return true;
  }
  const raw = typeof content === "string" ? content : "";
  return raw.includes('"@_all"') || raw.includes("@_all");
}

/**
 * The decision table. Everything upstream (mentions, keyword text, whether the
 * parent is a bot message) is resolved by the caller, which keeps this a pure
 * function of the event.
 */
export function decideGroupTrigger(input: GroupTriggerInput): GroupTriggerDecision {
  if (input.chatType === "p2p") return { accept: true, reason: "p2p" };

  if (input.groupPolicy === "open") {
    if (input.mentionAllOnly && !input.mentioned) return { accept: false, reason: "mention_all_only" };
    return { accept: true, reason: "open" };
  }

  if (input.mentioned) return { accept: true, reason: "mentioned" };
  if (textMatchesKeywords(input.text, input.keywords)) return { accept: true, reason: "keyword" };
  if (input.replyTrigger && input.replyToBot) return { accept: true, reason: "reply_to_bot" };

  return { accept: false, reason: "not_mentioned" };
}
