/**
 * Local HTTP endpoint of the bridge. Bound to 127.0.0.1, bearer-authenticated.
 *
 *   POST /reply        Orca run's answer -> into the Feishu thread it answers
 *   POST /notify       Orca background wake -> a plain Feishu message (no @mention)
 *   POST /card/create  start the "正在回复…" CardKit card in the thread
 *   POST /card/update  stream the growing answer into that card
 *   POST /card/final   finish it: done | failed | stopped
 *   POST /session/bind the automation run binds a fresh Orca chat to a Feishu
 *                      conversation (session routing's 新建一条, README §3.6)
 *   GET  /health       is the long connection up, is a notify chat configured
 *
 * /reply stays the simple path (one POST, one rendered answer); the /card/*
 * trio is what an automation calls while it works, to show progress.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { CardFinalStatus } from "./card.ts";
import { CardNotFoundError } from "./card-kit.ts";
import { isValidSessionId } from "./orca-session.ts";
import { parseBindingKey } from "./session-bindings.ts";

const MAX_BODY_BYTES = 1024 * 1024;

/** Health snapshot the bridge provides; the Feishu parts come from the WS client. */
export type BridgeHealth = {
  feishu_connected: boolean;
  /** SDK lifecycle state: idle | connecting | connected | reconnecting | failed. */
  feishu_connection_state: string;
  /** Consecutive reconnect attempts in the current loop. */
  feishu_reconnect_attempts: number;
};

/** The card operations the endpoint exposes; CardService implements it. */
export type CardApi = {
  create: (input: { chatId: string; replyToMessageId: string }) => Promise<{ cardId: string; messageId?: string }>;
  update: (cardId: string, text: string) => Promise<{ chars: number; pushed: boolean }>;
  /** replyToMessageId lets the endpoint settle the mention's ack reaction. */
  final: (cardId: string, text: string | undefined, status: CardFinalStatus) => Promise<{ status: string; replyToMessageId?: string }>;
};

export type ReplyServerOptions = {
  port: number;
  secret: string;
  /** Reply inside the thread of the message that woke the run. */
  reply: (chatId: string, replyToMessageId: string, text: string) => Promise<string | undefined>;
  /** Send a plain text message into a chat; returns the created message ids. */
  notify: (chatId: string, text: string) => Promise<string[]>;
  /** CardKit endpoints; omitted only in tests that do not exercise them. */
  cards?: CardApi;
  /**
   * POST /session/bind: the automation run reports the fresh chat it created
   * for a Feishu conversation (the bridge cannot create chats itself). Same
   * bearer auth as every mutating endpoint; omitted = 501.
   */
  sessionBind?: (input: { key: string; sessionId: string; title?: string }) => void;
  /**
   * Emoji-reaction lifecycle: the ack is added on the mention itself; here the
   * run's end settles it (DONE on /reply and /card/final done, CRY on failed).
   * Best effort: a settle failure never changes the endpoint's answer.
   */
  reactions?: { settle: (messageId: string, outcome: "done" | "failed") => Promise<void> };
  /**
   * Default chat for /notify bodies without chat_id. Read per request: the
   * bridge captures it from the first DM/@mention and starts using it without a
   * restart, so this is a getter rather than a value.
   */
  notifyChatId?: () => string | undefined;
  /** Snapshot for GET /health. */
  health: () => BridgeHealth;
  log: (event: string, data?: Record<string, unknown>) => void;
};

export type ReplyServer = {
  port: number;
  close: () => Promise<void>;
};

type ReplyRequest = {
  chat_id: string;
  reply_to_message_id: string;
  text: string;
};

type NotifyRequest = {
  chat_id: string;
  text: string;
};

type CardCreateRequest = { chat_id: string; reply_to_message_id: string };
type CardUpdateRequest = { card_id: string; text: string };
type CardFinalRequest = { card_id: string; text?: string; status: CardFinalStatus };

const FINAL_STATUSES: readonly string[] = ["done", "failed", "stopped"];

export async function startReplyServer(options: ReplyServerOptions): Promise<ReplyServer> {
  const handler = (req: IncomingMessage, res: ServerResponse) => void handle(req, res, options);
  const server: Server = createServer(handler);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function handle(req: IncomingMessage, res: ServerResponse, options: ReplyServerOptions): Promise<void> {
  const path = (req.url ?? "/").split("?")[0];

  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, {
      ok: true,
      ...options.health(),
      notify_chat_configured: Boolean(options.notifyChatId?.()),
    });
    return;
  }
  switch (path) {
    case "/notify":
      await handleNotify(req, res, options);
      return;
    case "/card/create":
      await handleCardCreate(req, res, options);
      return;
    case "/card/update":
      await handleCardUpdate(req, res, options);
      return;
    case "/card/final":
      await handleCardFinal(req, res, options);
      return;
    case "/session/bind":
      await handleSessionBind(req, res, options);
      return;
    case "/reply":
      break;
    default:
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
  }

  if (!requirePost(req, res)) return;
  if (!requireAuth(req, res, options, "reply")) return;

  let parsed: ReplyRequest;
  try {
    const body = JSON.parse(await readBody(req));
    parsed = validateReply(body);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorMessage(error) });
    return;
  }

  try {
    const messageId = await options.reply(parsed.chat_id, parsed.reply_to_message_id, parsed.text);
    settleReaction(options, parsed.reply_to_message_id, "done");
    sendJson(res, 200, { ok: true, message_id: messageId ?? null });
  } catch (error) {
    options.log("reply.failed", { replyTo: parsed.reply_to_message_id, error: errorMessage(error) });
    sendJson(res, 502, { ok: false, error: errorMessage(error) });
  }
}

/**
 * POST /notify: push a result into Feishu without waiting for anybody to
 * @mention the bot. Same bearer auth as /reply, same 6000-char chunking.
 */
async function handleNotify(
  req: IncomingMessage,
  res: ServerResponse,
  options: ReplyServerOptions,
): Promise<void> {
  if (!requirePost(req, res)) return;
  if (!requireAuth(req, res, options, "notify")) return;

  let parsed: NotifyRequest;
  try {
    const body = JSON.parse(await readBody(req));
    parsed = validateNotify(body, options.notifyChatId?.());
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorMessage(error) });
    return;
  }

  try {
    const messageIds = await options.notify(parsed.chat_id, parsed.text);
    options.log("notify.sent", { chatId: parsed.chat_id, chars: parsed.text.length, messages: messageIds.length });
    sendJson(res, 200, { ok: true, chat_id: parsed.chat_id, message_ids: messageIds });
  } catch (error) {
    options.log("notify.failed", { chatId: parsed.chat_id, error: errorMessage(error) });
    sendJson(res, 502, { ok: false, error: errorMessage(error) });
  }
}

/** POST /card/create: card entity + "正在回复…" reply in the thread. */
async function handleCardCreate(
  req: IncomingMessage,
  res: ServerResponse,
  options: ReplyServerOptions,
): Promise<void> {
  if (!requirePost(req, res)) return;
  if (!requireAuth(req, res, options, "card.create")) return;
  if (!options.cards) {
    sendJson(res, 501, { ok: false, error: "cards are not configured on this bridge" });
    return;
  }

  let parsed: CardCreateRequest;
  try {
    const body = JSON.parse(await readBody(req));
    parsed = validateCardCreate(body);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorMessage(error) });
    return;
  }

  try {
    const created = await options.cards.create({
      chatId: parsed.chat_id,
      replyToMessageId: parsed.reply_to_message_id,
    });
    sendJson(res, 200, { ok: true, card_id: created.cardId, message_id: created.messageId ?? null });
  } catch (error) {
    options.log("card.create_failed", { replyTo: parsed.reply_to_message_id, error: errorMessage(error) });
    sendJson(res, 502, { ok: false, error: errorMessage(error) });
  }
}

/** POST /card/update: stream the full text so far into the card. */
async function handleCardUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  options: ReplyServerOptions,
): Promise<void> {
  if (!requirePost(req, res)) return;
  if (!requireAuth(req, res, options, "card.update")) return;
  if (!options.cards) {
    sendJson(res, 501, { ok: false, error: "cards are not configured on this bridge" });
    return;
  }

  let parsed: CardUpdateRequest;
  try {
    const body = JSON.parse(await readBody(req));
    parsed = validateCardUpdate(body);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorMessage(error) });
    return;
  }

  try {
    const updated = await options.cards.update(parsed.card_id, parsed.text);
    sendJson(res, 200, { ok: true, card_id: parsed.card_id, chars: updated.chars, pushed: updated.pushed });
  } catch (error) {
    await sendCardError(res, error, options, "card.update_failed", parsed.card_id);
  }
}

/** POST /card/final: close streaming, repaint the header, done|failed|stopped. */
async function handleCardFinal(
  req: IncomingMessage,
  res: ServerResponse,
  options: ReplyServerOptions,
): Promise<void> {
  if (!requirePost(req, res)) return;
  if (!requireAuth(req, res, options, "card.final")) return;
  if (!options.cards) {
    sendJson(res, 501, { ok: false, error: "cards are not configured on this bridge" });
    return;
  }

  let parsed: CardFinalRequest;
  try {
    const body = JSON.parse(await readBody(req));
    parsed = validateCardFinal(body);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorMessage(error) });
    return;
  }

  try {
    const finalized = await options.cards.final(parsed.card_id, parsed.text, parsed.status);
    // stopped keeps the ack as it is: only done/failed mark an outcome.
    if (finalized.replyToMessageId && (parsed.status === "done" || parsed.status === "failed")) {
      settleReaction(options, finalized.replyToMessageId, parsed.status);
    }
    sendJson(res, 200, { ok: true, card_id: parsed.card_id, status: finalized.status });
  } catch (error) {
    await sendCardError(res, error, options, "card.final_failed", parsed.card_id);
  }
}

/**
 * POST /session/bind: bind a Feishu conversation key to an Orca session id.
 * The automation run calls this after creating the fresh chat (新建一条);
 * the key was baked into the button and rode along in the webhook body.
 */
async function handleSessionBind(
  req: IncomingMessage,
  res: ServerResponse,
  options: ReplyServerOptions,
): Promise<void> {
  if (!requirePost(req, res)) return;
  if (!requireAuth(req, res, options, "session.bind")) return;
  if (!options.sessionBind) {
    sendJson(res, 501, { ok: false, error: "session binding is not configured on this bridge" });
    return;
  }

  let key: string;
  let sessionId: string;
  let title: string | undefined;
  try {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be a JSON object");
    key = typeof body.key === "string" ? body.key.trim() : "";
    sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
    title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
    if (!parseBindingKey(key)) throw new Error("key must be a conversation key (p2p:<chat_id> or topic:<chat_id>:<root_id>)");
    if (!isValidSessionId(sessionId)) throw new Error("session_id must be an Orca session UUID");
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorMessage(error) });
    return;
  }

  try {
    options.sessionBind({ key, sessionId, ...(title ? { title } : {}) });
    options.log("session.bound", { key, sessionId, ...(title ? { title } : {}) });
    sendJson(res, 200, { ok: true, key, session_id: sessionId });
  } catch (error) {
    options.log("session.bind_failed", { key, sessionId, error: errorMessage(error) });
    sendJson(res, 502, { ok: false, error: errorMessage(error) });
  }
}

/** Fire-and-forget: the reaction mark must never delay or fail the answer. */
function settleReaction(options: ReplyServerOptions, messageId: string, outcome: "done" | "failed"): void {
  if (!options.reactions) return;
  void options.reactions.settle(messageId, outcome).catch((error) => {
    options.log("feishu.reaction_failed", { messageId, phase: "settle", error: errorMessage(error) });
  });
}

async function sendCardError(
  res: ServerResponse,
  error: unknown,
  options: ReplyServerOptions,
  event: string,
  cardId: string,
): Promise<void> {
  const message = errorMessage(error);
  options.log(event, { cardId, error: message });
  // An unknown/expired card is the caller's mistake (or a bridge restart), not a Feishu outage.
  sendJson(res, error instanceof CardNotFoundError ? 404 : 502, { ok: false, error: message });
}

function requirePost(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === "POST") return true;
  res.setHeader("allow", "POST");
  sendJson(res, 405, { ok: false, error: "method_not_allowed" });
  return false;
}

function requireAuth(req: IncomingMessage, res: ServerResponse, options: ReplyServerOptions, event: string): boolean {
  if (isAuthorized(req, options.secret)) return true;
  options.log(`${event}.unauthorized`, { remote: req.socket.remoteAddress });
  sendJson(res, 401, { ok: false, error: "unauthorized" });
  return false;
}

function validateReply(body: unknown): ReplyRequest {
  if (!body || typeof body !== "object") throw new Error("body must be a JSON object");
  const { chat_id, reply_to_message_id, text } = body as Record<string, unknown>;
  if (typeof chat_id !== "string" || !chat_id.trim()) throw new Error("chat_id is required");
  if (typeof reply_to_message_id !== "string" || !reply_to_message_id.trim()) {
    throw new Error("reply_to_message_id is required");
  }
  if (typeof text !== "string" || !text.trim()) throw new Error("text is required");
  return {
    chat_id: chat_id.trim(),
    reply_to_message_id: reply_to_message_id.trim(),
    text,
  };
}

function validateNotify(body: unknown, defaultChatId: string | undefined): NotifyRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("body must be a JSON object");
  }
  const { chat_id, text } = body as Record<string, unknown>;
  if (typeof text !== "string" || !text.trim()) throw new Error("text is required");
  if (chat_id !== undefined && chat_id !== null && typeof chat_id !== "string") {
    throw new Error("chat_id must be a string");
  }
  const chatId =
    typeof chat_id === "string" && chat_id.trim() ? chat_id.trim() : defaultChatId?.trim() || undefined;
  if (!chatId) {
    throw new Error("chat_id is required: no chat_id in the body and FEISHU_NOTIFY_CHAT_ID is not set");
  }
  return { chat_id: chatId, text };
}

function validateCardCreate(body: unknown): CardCreateRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("body must be a JSON object");
  }
  const { chat_id, reply_to_message_id } = body as Record<string, unknown>;
  if (typeof chat_id !== "string" || !chat_id.trim()) throw new Error("chat_id is required");
  if (typeof reply_to_message_id !== "string" || !reply_to_message_id.trim()) {
    throw new Error("reply_to_message_id is required");
  }
  return { chat_id: chat_id.trim(), reply_to_message_id: reply_to_message_id.trim() };
}

function validateCardUpdate(body: unknown): CardUpdateRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("body must be a JSON object");
  }
  const { card_id, text } = body as Record<string, unknown>;
  if (typeof card_id !== "string" || !card_id.trim()) throw new Error("card_id is required");
  if (typeof text !== "string") throw new Error("text is required");
  return { card_id: card_id.trim(), text };
}

function validateCardFinal(body: unknown): CardFinalRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("body must be a JSON object");
  }
  const { card_id, text, status } = body as Record<string, unknown>;
  if (typeof card_id !== "string" || !card_id.trim()) throw new Error("card_id is required");
  if (text !== undefined && text !== null && typeof text !== "string") throw new Error("text must be a string");
  if (typeof status !== "string" || !FINAL_STATUSES.includes(status)) {
    throw new Error(`status must be one of ${FINAL_STATUSES.join(", ")}`);
  }
  return {
    card_id: card_id.trim(),
    ...(typeof text === "string" ? { text } : {}),
    status: status as CardFinalStatus,
  };
}

function isAuthorized(req: IncomingMessage, secret: string): boolean {
  const header = req.headers["authorization"];
  const bearer = typeof header === "string" && /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : "";
  const direct = req.headers["x-bridge-secret"];
  const candidate = bearer || (typeof direct === "string" ? direct.trim() : "");
  if (!candidate) return false;

  const expected = Buffer.from(secret);
  const received = Buffer.from(candidate);
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
