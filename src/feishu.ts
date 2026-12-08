/**
 * Feishu side: one WebSocket long connection, subscribe im.message.receive_v1,
 * turn an @mention into a flat payload, reply through the im.message.reply API.
 */
import * as lark from "@larksuiteoapi/node-sdk";
import type { FeishuDomain } from "./config.ts";

/** What the Orca automation receives; keys match the README prompt template. */
export type MentionPayload = {
  chat_id: string;
  /** The message that @mentioned the bot: replies go back to this id. */
  message_id: string;
  /** Thread key: root_id, else parent_id, else the message id; used for folding. */
  root_id: string;
  sender_name: string;
  sender_open_id: string;
  chat_type: "group" | "p2p";
  text: string;
};

type FeishuBridgeOptions = {
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  onMention: (payload: MentionPayload, meta: { messageId: string }) => Promise<void>;
  log: (event: string, data?: Record<string, unknown>) => void;
};

/** Feishu rejects text messages above this; longer answers are split. */
const REPLY_CHUNK_CHARS = 6000;
const EVENT_DEDUPE_TTL_MS = 10 * 60 * 1000;
const NAME_TTL_MS = 6 * 60 * 60 * 1000;
const NAME_MISS_TTL_MS = 10 * 60 * 1000;
const NAME_LOOKUP_TIMEOUT_MS = 2000;

export class FeishuBridge {
  private readonly options: FeishuBridgeOptions;
  private readonly client: lark.Client;
  private readonly wsClient: lark.WSClient;
  private botOpenId: string | undefined;
  private running = false;
  private readonly seenEvents = new Map<string, number>();
  private readonly nameCache = new Map<string, { name?: string; expires: number }>();

  constructor(options: FeishuBridgeOptions) {
    this.options = options;
    const domain = options.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    this.client = new lark.Client({
      appId: options.appId,
      appSecret: options.appSecret,
      appType: lark.AppType.SelfBuild,
      domain,
      loggerLevel: lark.LoggerLevel.error,
    });
    this.wsClient = new lark.WSClient({
      appId: options.appId,
      appSecret: options.appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.error,
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    // Fail fast: without the bot's open_id we cannot tell "@this bot" from
    // "@someone else", and guessing would answer every group message.
    this.botOpenId = await this.probeBotOpenId();

    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({
      "im.message.receive_v1": async (data: unknown) => this.handleEvent(data),
    });

    this.wsClient.start({ eventDispatcher: dispatcher });
    this.running = true;
    this.options.log("feishu.connected", { botOpenId: this.botOpenId });
  }

  async stop(): Promise<void> {
    this.running = false;
    // The published types omit stop(); the SDK implements it at runtime.
    const stoppable = this.wsClient as unknown as { stop?: () => Promise<void> };
    try {
      await stoppable.stop?.();
    } catch {
      // shutting down: a WS close error must not mask the exit
    }
  }

  /** Reply in the same thread as the message that woke the run. */
  async replyText(replyToMessageId: string, text: string): Promise<string | undefined> {
    const chunks = splitText(text, REPLY_CHUNK_CHARS);
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const res = await this.client.im.message.reply({
        path: { message_id: replyToMessageId },
        data: { msg_type: "text", content: JSON.stringify({ text: chunk }) },
      });
      lastId = res?.data?.message_id ?? lastId;
      this.options.log("feishu.replied", { replyToMessageId, messageId: lastId, chars: chunk.length });
    }
    return lastId;
  }

  /**
   * Send a plain message into a chat with no thread and no @mention: the
   * surface for Orca background wakes (PR watches, reminders, worker reports).
   * Long text is chunked exactly like a reply.
   */
  async sendText(chatId: string, text: string): Promise<string[]> {
    const chunks = splitText(text, REPLY_CHUNK_CHARS);
    const messageIds: string[] = [];
    for (const chunk of chunks) {
      const res = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: chunk }) },
      });
      const messageId = res?.data?.message_id;
      if (messageId) messageIds.push(messageId);
      this.options.log("feishu.sent", { chatId, messageId, chars: chunk.length });
    }
    return messageIds;
  }

  /** Snapshot for GET /health: is the long connection actually up? */
  connectionHealth(): { connected: boolean; state: string; reconnect_attempts: number } {
    const status = this.wsClient.getConnectionStatus();
    return {
      connected: this.running && status.state === "connected",
      state: status.state,
      reconnect_attempts: status.reconnectAttempts,
    };
  }

  private async probeBotOpenId(): Promise<string> {
    const res = (await this.client.request({
      method: "GET",
      url: "/open-apis/bot/v3/info",
    })) as { bot?: { open_id?: string } };
    const openId = res?.bot?.open_id;
    if (!openId) {
      throw new Error(`bot/v3/info returned no open_id: ${JSON.stringify(res).slice(0, 200)}`);
    }
    return openId;
  }

  private async handleEvent(raw: unknown): Promise<void> {
    const event = (raw as { event?: unknown })?.event ?? raw;
    const message = (event as any)?.message;
    const sender = (event as any)?.sender;
    if (!message?.message_id || !message?.chat_id) {
      this.options.log("feishu.ignored", { reason: "no_message" });
      return;
    }
    // Our own replies come back as events; never forward them.
    if (sender?.sender_type === "bot" || sender?.sender_type === "app") {
      this.options.log("feishu.ignored", {
        reason: "from_bot",
        messageId: message.message_id,
        chatId: message.chat_id,
      });
      return;
    }
    if (this.isDuplicate(message.message_id)) {
      this.options.log("feishu.ignored", {
        reason: "redelivered",
        messageId: message.message_id,
        chatId: message.chat_id,
      });
      return;
    }

    const chatType = message.chat_type === "p2p" ? "p2p" : "group";
    // A DM is addressed to the bot by definition; a group needs an @mention.
    if (chatType === "group" && !this.isBotMentioned(message.mentions)) {
      // chat_id is logged here on purpose: it is how the owner finds the id for
      // FEISHU_NOTIFY_CHAT_ID without knowing an OpenAPI call.
      this.options.log("feishu.ignored", {
        reason: "not_mentioned",
        messageId: message.message_id,
        chatId: message.chat_id,
      });
      return;
    }

    const text = extractText(message, this.botOpenId);
    if (!text) {
      this.options.log("feishu.ignored", {
        reason: "empty_text",
        messageId: message.message_id,
        chatId: message.chat_id,
        msgType: message.message_type,
      });
      return;
    }

    const senderOpenId = sender?.sender_id?.open_id ?? "unknown";
    const payload: MentionPayload = {
      chat_id: message.chat_id,
      message_id: message.message_id,
      // Fold same-thread messages into one Orca run; a top-level message is its own thread.
      root_id: message.root_id || message.parent_id || message.message_id,
      sender_name: await this.resolveSenderName(senderOpenId),
      sender_open_id: senderOpenId,
      chat_type: chatType,
      text,
    };

    this.options.log("feishu.mention", {
      messageId: payload.message_id,
      chatId: payload.chat_id,
      rootId: payload.root_id,
      sender: payload.sender_name,
    });

    // Ack the event immediately: Feishu retries when the WS response is slow,
    // and a long Orca forward must not hold the ack.
    void this.options.onMention(payload, { messageId: payload.message_id }).catch((error) => {
      this.options.log("feishu.forward_failed", {
        messageId: payload.message_id,
        error: errorMessage(error),
      });
    });
  }

  private isBotMentioned(mentions: unknown): boolean {
    if (!Array.isArray(mentions) || mentions.length === 0) return false;
    return mentions.some((mention) => {
      const id = (mention as any)?.id;
      return id?.open_id === this.botOpenId || id?.union_id === this.botOpenId;
    });
  }

  private isDuplicate(messageId: string): boolean {
    const now = Date.now();
    if (this.seenEvents.size > 500) {
      for (const [key, expires] of this.seenEvents) {
        if (expires <= now) this.seenEvents.delete(key);
      }
    }
    const seen = this.seenEvents.get(messageId);
    this.seenEvents.set(messageId, now + EVENT_DEDUPE_TTL_MS);
    return seen !== undefined && seen > now;
  }

  /**
   * Best effort: the name needs contact:user.base:readonly and the user inside
   * the app's contact scope. Anything else falls back to the open_id.
   */
  private async resolveSenderName(openId: string): Promise<string> {
    const cached = this.nameCache.get(openId);
    if (cached && cached.expires > Date.now()) return cached.name ?? openId;

    const name = await withTimeout(
      this.client
        .request({
          method: "GET",
          url: `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`,
          params: { user_id_type: "open_id" },
        })
        .then((res: any) => {
          const value = res?.data?.user?.name;
          return typeof value === "string" && value.trim() ? value.trim() : undefined;
        })
        .catch(() => undefined),
      NAME_LOOKUP_TIMEOUT_MS,
    ).catch(() => undefined);

    this.nameCache.set(openId, {
      name,
      expires: Date.now() + (name ? NAME_TTL_MS : NAME_MISS_TTL_MS),
    });
    return name ?? openId;
  }
}

/** Flatten a Feishu message into plain text, dropping the @placeholders. */
export function extractText(message: any, botOpenId?: string): string {
  let text = "";
  try {
    const content = JSON.parse(message.content || "{}");
    if (message.message_type === "text") {
      text = typeof content.text === "string" ? content.text : "";
    } else if (message.message_type === "post") {
      text = extractPostText(content);
    }
  } catch {
    return "";
  }

  const mentions: any[] = Array.isArray(message.mentions) ? message.mentions : [];
  for (const mention of mentions) {
    const key = typeof mention?.key === "string" ? mention.key : "";
    if (!key) continue;
    // Drop the bot's own mention (and its trailing space); keep other people
    // as readable @name so the agent can tell who was addressed.
    const replacement = mention?.id?.open_id === botOpenId ? "" : mention?.name ? `@${mention.name} ` : "";
    text = text.split(key).join(replacement);
  }
  // Placeholders for mentions Feishu did not resolve: noise, drop them.
  text = text.replace(/@_user_\d+/g, "");
  if (botOpenId) text = text.split(botOpenId).join("");

  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

function extractPostText(content: any): string {
  const post = content?.post ?? content;
  const locale = post?.zh_cn ?? post?.en_us ?? post?.ja_jp ?? firstObjectValue(post);
  const lines: string[] = [];
  if (typeof locale?.title === "string" && locale.title.trim()) lines.push(locale.title.trim());
  for (const paragraph of locale?.content ?? []) {
    if (!Array.isArray(paragraph)) continue;
    const line = paragraph
      .map((el: any) => (el?.tag === "text" || el?.tag === "a" ? String(el.text ?? "") : el?.tag === "at" ? "" : ""))
      .join("")
      .trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

function firstObjectValue(value: unknown): any {
  if (!value || typeof value !== "object") return undefined;
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (entry && typeof entry === "object") return entry;
  }
  return undefined;
}

export function splitText(text: string, maxChars: number): string[] {
  const trimmed = text.trim() || "(empty reply)";
  if (trimmed.length <= maxChars) return [trimmed];
  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > maxChars) {
    // Prefer a newline break, then a space, so code blocks survive reasonably.
    const window = rest.slice(0, maxChars);
    const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
    const at = cut > maxChars * 0.6 ? cut : maxChars;
    chunks.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
