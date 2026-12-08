/**
 * Local HTTP endpoint of the bridge. Bound to 127.0.0.1, bearer-authenticated.
 *
 *   POST /reply   Orca run's answer  -> into the Feishu thread it answers
 *   POST /notify  Orca background wake -> a plain Feishu message (no @mention)
 *   GET  /health  is the long connection up, is a notify chat configured
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 1024 * 1024;

/** Health snapshot the bridge provides; the Feishu parts come from the WS client. */
export type BridgeHealth = {
  feishu_connected: boolean;
  /** SDK lifecycle state: idle | connecting | connected | reconnecting | failed. */
  feishu_connection_state: string;
  /** Consecutive reconnect attempts in the current loop. */
  feishu_reconnect_attempts: number;
};

export type ReplyServerOptions = {
  port: number;
  secret: string;
  /** Reply inside the thread of the message that woke the run. */
  reply: (chatId: string, replyToMessageId: string, text: string) => Promise<string | undefined>;
  /** Send a plain text message into a chat; returns the created message ids. */
  notify: (chatId: string, text: string) => Promise<string[]>;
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
  if (path === "/notify") {
    await handleNotify(req, res, options);
    return;
  }
  if (path !== "/reply") {
    sendJson(res, 404, { ok: false, error: "not_found" });
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    return;
  }
  if (!isAuthorized(req, options.secret)) {
    options.log("reply.unauthorized", { remote: req.socket.remoteAddress });
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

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
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    return;
  }
  if (!isAuthorized(req, options.secret)) {
    options.log("notify.unauthorized", { remote: req.socket.remoteAddress });
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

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
