/**
 * Feishu side: one WebSocket long connection, subscribe im.message.receive_v1
 * (and card.action.trigger for the stop button), turn an @mention into a flat
 * payload, reply through the im.message.reply API.
 */
import * as lark from "@larksuiteoapi/node-sdk";
import { createSdkCardKitApi, type CardKitApi } from "./card-kit.ts";
import type { FeishuDomain } from "./config.ts";
import {
  decideGroupTrigger,
  extractTriggerText,
  mentionTargetsBot,
  mentionsAll,
  type GroupPolicy,
  type GroupTriggerReason,
} from "./group-policy.ts";
import { buildMarkdownCardParts, buildPostMessages, chooseMessageMode } from "./markdown.ts";
import { collectContext, errorMessage, type QuotedContext } from "./message-context.ts";
import type { MentionPayload } from "./payload.ts";
import { extractTextFromMsgType } from "./quoted.ts";
import { createSdkReactionApi, type ReactionApi } from "./reactions.ts";
import { autoSyncSlashCommands, parseSlashCommand, type SlashEvent } from "./slash-commands.ts";
import type { SlashActions } from "./slash-panel.ts";

export type { BridgeAttachment, MentionPayload } from "./payload.ts";

/** What the Orca automation receives; keys match the README prompt template. */
export type CardActionEvent = {
  messageId: string;
  chatId?: string;
  operatorOpenId?: string;
  value: unknown;
  token?: string;
};

type FeishuBridgeOptions = {
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
  onMention: (payload: MentionPayload, meta: { messageId: string }) => Promise<void>;
  /**
   * Card callback (stop button). Returns the card to render back to the client,
   * which is how the button disappears after it was pressed.
   */
  onCardAction?: (event: CardActionEvent) => Promise<object | undefined>;
  /**
   * `/help`, `/status` and any future panel command. Returns true when the
   * command was answered; false/undefined lets the text continue to Orca.
   */
  onSlashCommand?: (event: SlashEvent, actions: SlashActions) => Promise<boolean | void>;
  /** Group/thread trigger policy; a DM always reaches the automation. */
  group?: {
    policy: GroupPolicy;
    keywords?: string[];
    replyTrigger?: boolean;
  };
  /** Persistent memory of the messages this bridge sent (REPLY_TRIGGER). */
  sentMessages?: {
    remember: (messageId: string | undefined) => void;
    has: (messageId: string) => boolean;
  };
  /** Where attachments land: `<dir>/<message_id>/<name>`. */
  inboxDir: string;
  /** Cap for `quote`, same default as the pi bridge. */
  quoteMaxChars?: number;
  log: (event: string, data?: Record<string, unknown>) => void;
};

/** Feishu rejects text messages above this; longer answers are split. */
const REPLY_CHUNK_CHARS = 6000;
const EVENT_DEDUPE_TTL_MS = 10 * 60 * 1000;
/** Outbound ids kept in memory for reply-trigger detection. */
const OUTBOUND_MEMORY = 500;
const NAME_TTL_MS = 6 * 60 * 60 * 1000;
const NAME_MISS_TTL_MS = 10 * 60 * 1000;
const NAME_LOOKUP_TIMEOUT_MS = 2000;
const QUOTE_MAX_CHARS = 8000;
/** One line, plain text: a dropped forward must never leave the user in silence. */
const FORWARD_FAILED_NOTICE = "消息转发到 Orca 失败，请稍后重新 @我 重试。";

export class FeishuBridge {
  private readonly options: FeishuBridgeOptions;
  private readonly client: lark.Client;
  private readonly wsClient: lark.WSClient;
  private botOpenId: string | undefined;
  private running = false;
  private readonly seenEvents = new Map<string, number>();
  private readonly nameCache = new Map<string, { name?: string; expires: number }>();
  /**
   * Messages this bridge sent in this process, newest last. The persistent
   * store holds the same ids across restarts; this set keeps reply-trigger
   * detection working in tests and when no state file is configured.
   * Optional fields: a test may build the class without the constructor.
   */
  private outboundIds?: Set<string>;
  private outboundOrder?: string[];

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

    // Slash-command panel (the `/` menu): background, idempotent, never fatal.
    // Without application:app_slash_command:write or before the app is
    // published this only logs; `/help` and `/status` still work as messages.
    autoSyncSlashCommands(this.client, { log: this.options.log });

    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({
      "im.message.receive_v1": async (data: unknown) => this.handleEvent(data),
    });
    // Card callbacks always arrive on the long connection when the app is in
    // WS mode; without a handler the platform gets an invalid response (200672).
    dispatcher.register({
      "card.action.trigger": async (data: unknown) => this.handleCardAction(data),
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

  /** Reply in the same thread as the message that woke the run, as plain text. */
  async replyText(replyToMessageId: string, text: string): Promise<string | undefined> {
    const chunks = splitText(text, REPLY_CHUNK_CHARS);
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const res = await this.client.im.message.reply({
        path: { message_id: replyToMessageId },
        data: { msg_type: "text", content: JSON.stringify({ text: chunk }) },
      });
      lastId = res?.data?.message_id ?? lastId;
      this.rememberOutbound(res?.data?.message_id);
      this.options.log("feishu.replied", { replyToMessageId, messageId: lastId, chars: chunk.length, mode: "text" });
    }
    return lastId;
  }

  /** Reply with one interactive card (used by `/help`, `/status`). */
  async replyCard(replyToMessageId: string, card: object): Promise<string | undefined> {
    const res = await this.client.im.message.reply({
      path: { message_id: replyToMessageId },
      data: { msg_type: "interactive", content: JSON.stringify(card) },
    });
    const messageId = res?.data?.message_id;
    this.rememberOutbound(messageId);
    this.options.log("feishu.card_sent", { replyToMessageId, messageId });
    return messageId;
  }

  /**
   * Reply with markdown rendered properly: a short answer stays text, a
   * markdown-ish one goes out as `post` (rich text), a long/table/code answer
   * becomes one or more JSON 2.0 markdown cards. Same choice the pi bridge makes.
   */
  async replyMarkdown(replyToMessageId: string, text: string): Promise<string | undefined> {
    const mode = chooseMessageMode(text);
    if (mode === "text") return this.replyText(replyToMessageId, text);

    let lastId: string | undefined;
    const messages =
      mode === "post"
        ? buildPostMessages(text).map((post) => ({ msg_type: "post", content: JSON.stringify(post) }))
        : buildMarkdownCardParts(text).map((part) => ({ msg_type: "interactive", content: JSON.stringify(part.card) }));

    for (const message of messages) {
      const res = await this.client.im.message.reply({
        path: { message_id: replyToMessageId },
        data: message,
      });
      lastId = res?.data?.message_id ?? lastId;
      this.rememberOutbound(res?.data?.message_id);
      this.options.log("feishu.replied", {
        replyToMessageId,
        messageId: lastId,
        chars: message.content.length,
        mode,
      });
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
      if (messageId) {
        messageIds.push(messageId);
        this.rememberOutbound(messageId);
      }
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

  /** CardKit calls on top of this bridge's SDK client (same token, same domain). */
  cardKitApi(): CardKitApi {
    return createSdkCardKitApi(this.client);
  }

  /** Emoji-reaction calls on the same SDK client (instant ack + outcome mark). */
  reactionApi(): ReactionApi {
    return createSdkReactionApi(this.client);
  }

  /**
   * The message this one quotes, as plain text plus attachment references.
   *
   * `card_msg_content_type=user_card_content` is what makes a quoted CardKit
   * 2.0 card come back as the card the user saw instead of an id (the same
   * fix pi-feishu-bridge shipped in #6).
   */
  async getQuotedContext(ids: { parentId?: string; rootId?: string }): Promise<QuotedContext | null> {
    const targetId = ids.parentId || ids.rootId;
    if (!targetId) return null;
    const parent = await this.getMessage(targetId);
    if (!parent) return null;
    const extracted = extractTextFromMsgType(parent.msgType, parent.content, this.botOpenId);
    const maxChars = this.options.quoteMaxChars ?? QUOTE_MAX_CHARS;
    let text = extracted.text.trim();
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…(truncated)`;
    // A quoted image/file has no text: say so, or the whole quote looks empty.
    if (!text && extracted.attachments.length > 0) {
      text = `（引用了一条 ${parent.msgType} 消息，内容已按附件下载，见下方附件段落）`;
    }
    this.options.log("feishu.quote_resolved", {
      messageId: targetId,
      msgType: parent.msgType,
      chars: text.length,
      attachments: extracted.attachments.length,
    });
    return { msgType: parent.msgType, text, attachments: extracted.attachments, messageId: targetId };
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

  /** One message by id: needed to expand a quote (and its CardKit content). */
  private async getMessage(
    messageId: string,
  ): Promise<{ msgType: string; content: string; chatId?: string } | undefined> {
    try {
      const res = await this.client.im.message.get({
        path: { message_id: messageId },
        params: { card_msg_content_type: "user_card_content" },
      });
      const item = res?.data?.items?.[0];
      if (!item) return undefined;
      return {
        msgType: item.msg_type ?? "unknown",
        content: typeof item.body?.content === "string" ? item.body.content : "{}",
        chatId: item.chat_id,
      };
    } catch (error) {
      this.options.log("feishu.get_message_failed", { messageId, error: errorMessage(error) });
      return undefined;
    }
  }

  /** im v1 messageResource.get: the bytes of an image/file attachment. */
  private async downloadResource(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
  ): Promise<{ bytes: Buffer; mimeType?: string }> {
    const result = await this.client.im.messageResource.get({
      params: { type },
      path: { message_id: messageId, file_key: fileKey },
    });
    const chunks: Buffer[] = [];
    for await (const chunk of result.getReadableStream()) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    const raw = result.headers?.["content-type"] ?? result.headers?.["Content-Type"];
    const mimeType = typeof raw === "string" ? raw.split(";")[0]?.trim() : undefined;
    return { bytes: Buffer.concat(chunks), mimeType: mimeType || undefined };
  }

  private async handleCardAction(raw: unknown): Promise<object | undefined> {
    const data = raw as any;
    // After the dispatcher parses the event the fields are top level.
    const messageId = data?.context?.open_message_id || data?.open_message_id || "";
    const chatId = data?.context?.open_chat_id || data?.open_chat_id;
    const operatorOpenId = data?.operator?.open_id;
    this.options.log("feishu.card_action", {
      messageId,
      chatId,
      operator: operatorOpenId,
      value: data?.action?.value,
    });
    if (!this.options.onCardAction) return undefined;
    const card = await this.options.onCardAction({
      messageId,
      chatId,
      operatorOpenId,
      value: data?.action?.value,
      token: typeof data?.token === "string" ? data.token : undefined,
    });
    // The WS client returns this to Feishu as the card callback response; the
    // wrapped shape is mandatory (`{card: {type: "raw", data}}`).
    return card ? { card: { type: "raw", data: card } } : undefined;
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
    const text = extractText(message, this.botOpenId);

    // Group/thread trigger policy. A DM is addressed to the bot by definition;
    // a group needs @bot, a keyword hit, a reply to a bot message (REPLY_TRIGGER)
    // or GROUP_POLICY=open. Feishu reports threads as chat_type=group too, and
    // the decision is the same there: what folds a thread is `root_id`, below.
    if (chatType === "group") {
      const mentioned = mentionTargetsBot(message.mentions, this.botOpenId);
      const decision = decideGroupTrigger({
        chatType,
        groupPolicy: this.options.group?.policy ?? "mention",
        mentioned,
        mentionAllOnly: !mentioned && mentionsAll(message.mentions, message.content),
        text: text || extractTriggerText(message.message_type, message.content),
        keywords: this.options.group?.keywords ?? [],
        replyTrigger: Boolean(this.options.group?.replyTrigger),
        replyToBot: this.isReplyToBot(message),
      });
      if (!decision.accept) {
        // chat_id is logged here on purpose: it is how the owner finds the id for
        // FEISHU_NOTIFY_CHAT_ID without knowing an OpenAPI call.
        this.logIgnored(decision.reason, message);
        return;
      }
      this.options.log("feishu.group_trigger", {
        messageId: message.message_id,
        chatId: message.chat_id,
        reason: decision.reason,
        policy: this.options.group?.policy ?? "mention",
      });
    }

    // `/help` and `/status` belong to the bridge itself, never to Orca. An
    // unknown `/command` returns false and is forwarded as ordinary text.
    const slash = parseSlashCommand(text);
    if (slash && this.options.onSlashCommand) {
      const event: SlashEvent = {
        name: slash.name,
        args: slash.args,
        messageId: message.message_id,
        chatId: message.chat_id,
        chatType,
        ...(message.root_id ? { rootId: message.root_id } : {}),
        ...(message.parent_id ? { parentId: message.parent_id } : {}),
        // The owner gate on /new compares this against OWNER_OPEN_ID.
        ...(sender?.sender_id?.open_id ? { senderOpenId: sender.sender_id.open_id } : {}),
      };
      const actions: SlashActions = {
        replyText: (messageId, body) => this.replyText(messageId, body),
        replyCard: (messageId, card) => this.replyCard(messageId, card),
        // /new's synthetic rotate payload goes through the SAME onMention
        // path as a real @mention: emoji ack, bridge-created streaming card
        // and webhook forward all happen in index.ts's onMention. The sender
        // name is resolved here (cached, best effort) exactly like the normal
        // path does before building its payload.
        forwardMention: async (payload) => {
          const senderName = await this.resolveSenderName(payload.sender_open_id);
          await this.options.onMention({ ...payload, sender_name: senderName }, { messageId: payload.message_id });
        },
      };
      const handled = await this.options.onSlashCommand(event, actions).catch((error) => {
        this.options.log("feishu.slash_failed", { command: slash.name, error: errorMessage(error) });
        return false;
      });
      if (handled) return;
    }

    const senderOpenId = sender?.sender_id?.open_id ?? "unknown";
    const base = {
      chat_id: message.chat_id,
      message_id: message.message_id,
      // Fold same-thread messages into one Orca run; a top-level message is its own thread.
      root_id: message.root_id || message.parent_id || message.message_id,
      sender_name: await this.resolveSenderName(senderOpenId),
      sender_open_id: senderOpenId,
      chat_type: chatType,
      text,
    } as const;

    // The event is acked now; quotes and downloads can take seconds and must not
    // hold the WS response (Feishu redelivers a slow event and the dedupe unit
    // is per message, so the redelivery would be dropped anyway).
    void (async () => {
      const context = await collectContext(
        { message, botOpenId: this.botOpenId, quoteMaxChars: this.options.quoteMaxChars },
        {
          getQuotedContext: (ids) => this.getQuotedContext(ids),
          download: (messageId, fileKey, type) => this.downloadResource(messageId, fileKey, type),
          inboxDir: this.options.inboxDir,
          log: this.options.log,
        },
      );
      // An image-only or file-only message has no text but is still a request.
      if (!text && context.attachments.length === 0 && !context.quote) {
        this.options.log("feishu.ignored", {
          reason: "empty_text",
          messageId: message.message_id,
          chatId: message.chat_id,
          msgType: message.message_type,
        });
        return;
      }

      const payload: MentionPayload = {
        ...base,
        ...(context.quote ? { quote: context.quote } : {}),
        ...(context.attachments.length > 0 ? { attachments: context.attachments } : {}),
      };

      this.options.log("feishu.mention", {
        messageId: payload.message_id,
        chatId: payload.chat_id,
        rootId: payload.root_id,
        sender: payload.sender_name,
        // The open id is here so the owner can copy it into OWNER_OPEN_ID
        // (README §3.3); it is not a secret, it is the person's app-scoped id.
        senderOpenId: payload.sender_open_id,
        quoteChars: payload.quote?.length ?? 0,
        attachments: payload.attachments?.length ?? 0,
        attachmentErrors: context.errors.length,
      });

      await this.options.onMention(payload, { messageId: payload.message_id });
    })().catch(async (error) => {
      this.options.log("feishu.forward_failed", {
        messageId: message.message_id,
        error: errorMessage(error),
      });
      // Tell the user in the same thread that the forward failed; a silent
      // drop looks like the bot ignored them. Best effort: if even this
      // reply fails there is nothing left to try, only log.
      try {
        await this.replyText(message.message_id, FORWARD_FAILED_NOTICE);
      } catch (replyError) {
        this.options.log("feishu.forward_failed_notice_failed", {
          messageId: message.message_id,
          error: errorMessage(replyError),
        });
      }
    });
  }

  /** Companion to the group trigger: same log shape for every drop reason. */
  private logIgnored(reason: GroupTriggerReason, message: any): void {
    this.options.log("feishu.ignored", {
      reason,
      messageId: message.message_id,
      chatId: message.chat_id,
      rootId: message.root_id,
      parentId: message.parent_id,
      policy: this.options.group?.policy ?? "mention",
    });
  }

  /** parent_id/root_id points at a message this bridge sent (persisted too). */
  private isReplyToBot(message: any): boolean {
    const parentId = typeof message.parent_id === "string" ? message.parent_id : "";
    const rootId = typeof message.root_id === "string" ? message.root_id : "";
    return this.hasOutbound(parentId) || this.hasOutbound(rootId);
  }

  /** Remember a message id the Feishu API just gave us (reply/create/card). */
  rememberOutbound(messageId: string | undefined): void {
    if (!messageId) return;
    this.options.sentMessages?.remember(messageId);
    const ids = (this.outboundIds ??= new Set<string>());
    const order = (this.outboundOrder ??= []);
    if (ids.has(messageId)) return;
    ids.add(messageId);
    order.push(messageId);
    // Same cap as the state file: reply-trigger only matters within a thread
    // that is still alive.
    while (order.length > OUTBOUND_MEMORY) {
      const oldest = order.shift();
      if (oldest) ids.delete(oldest);
    }
  }

  private hasOutbound(messageId: string): boolean {
    if (!messageId) return false;
    return this.outboundIds?.has(messageId) === true || this.options.sentMessages?.has(messageId) === true;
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

export { errorMessage };
