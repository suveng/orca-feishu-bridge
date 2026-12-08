/**
 * Local reply endpoint: the Orca run POSTs its answer here and the bridge puts
 * it back in the Feishu thread. Bound to 127.0.0.1, bearer-authenticated.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 1024 * 1024;

export type ReplyServerOptions = {
  port: number;
  secret: string;
  reply: (chatId: string, replyToMessageId: string, text: string) => Promise<string | undefined>;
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
    sendJson(res, 200, { ok: true });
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
    parsed = validate(body);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }

  try {
    const messageId = await options.reply(parsed.chat_id, parsed.reply_to_message_id, parsed.text);
    sendJson(res, 200, { ok: true, message_id: messageId ?? null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.log("reply.failed", { replyTo: parsed.reply_to_message_id, error: message });
    sendJson(res, 502, { ok: false, error: message });
  }
}

function validate(body: unknown): ReplyRequest {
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
