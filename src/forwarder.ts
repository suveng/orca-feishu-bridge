/**
 * Orca side of the bridge: POST the mention payload to the automation's
 * webhook URL. The automation filters on body.bridge_secret and folds
 * same-thread calls with subject-from=body.root_id. Orca excludes
 * credential-like headers from webhook filter paths (and relays may strip
 * them), so the secret must also travel in the JSON body; the
 * X-Bridge-Secret header is kept for compatibility with older rules.
 *
 * A transient network blip must not drop the mention silently: network
 * errors/timeouts and 5xx are retried with a short bounded backoff (3
 * attempts total). 4xx means the request itself is wrong (bad secret,
 * unknown automation) and is never retried. Each attempt keeps its own
 * 10s timeout.
 *
 * forwardMentionWithCard adds the instant "正在回复…" card: the bridge creates
 * it the moment the mention arrives (the Orca run needs tens of seconds of
 * cold start before it could create one itself) and its id rides in the body
 * as card_id, so the run updates that card instead of creating a second one.
 */
import type { MentionPayload } from "./feishu.ts";

const FORWARD_TIMEOUT_MS = 10_000;
/** Backoff before attempt 2 and attempt 3; 3 attempts total. */
const RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/** An HTTP answer from the webhook, as opposed to a network-level failure. */
class WebhookHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "WebhookHttpError";
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function forwardMention(options: {
  webhookUrl: string;
  secret: string;
  payload: MentionPayload;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Test seam: backoff before each retry. Defaults to 1s, 3s. */
  retryDelaysMs?: readonly number[];
  /** Pre-created streaming card; travels in the body as card_id when present. */
  cardId?: string;
  /**
   * The bridge will mirror the run into the card itself (run-mirror.ts). The
   * flag rides in the body so the automation prompt can tell the run: do NOT
   * POST /card/update or /card/final yourself, just answer normally.
   */
  mirrored?: boolean;
}): Promise<void> {
  const delays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  // The secret rides in the body because Orca's `where=` cannot see
  // credential-like headers such as x-bridge-secret.
  const body = JSON.stringify({
    ...options.payload,
    bridge_secret: options.secret,
    ...(options.cardId ? { card_id: options.cardId } : {}),
    ...(options.mirrored && options.cardId ? { mirrored: true } : {}),
  });

  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(options.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Kept for automations still filtering on the header; new rules match
          // body.bridge_secret instead.
          "x-bridge-secret": options.secret,
        },
        body,
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });

      const text = await res.text().catch(() => "");
      if (!res.ok) {
        throw new WebhookHttpError(res.status, `orca webhook responded ${res.status}: ${text.slice(0, 300)}`);
      }
      options.log("orca.forwarded", {
        messageId: options.payload.message_id,
        status: res.status,
        response: text.slice(0, 200),
        attempt,
        ...(options.cardId ? { cardId: options.cardId } : {}),
      });
      return;
    } catch (error) {
      // Only 5xx answers and network-level failures (fetch rejection,
      // including the per-attempt timeout) are worth another attempt.
      const retryable = error instanceof WebhookHttpError ? error.status >= 500 && error.status <= 599 : true;
      if (!retryable || attempt > delays.length) throw error;
      const delay = delays[attempt - 1] ?? 0;
      options.log("orca.forward_retry", {
        messageId: options.payload.message_id,
        attempt,
        delayMs: delay,
        error: error instanceof Error ? error.message : String(error),
      });
      await sleep(delay);
    }
  }
}

/**
 * Create the streaming card first, then forward the mention with its id. The
 * card lands in the thread immediately; the Orca run (new chat session + agent
 * start + first model turn) only reaches its first tool call ~25s later, and a
 * card created by the run would show up that late.
 *
 * A failed pre-create never blocks or drops the mention: it is logged
 * (bridge.card_precreate_failed) and the forward goes out without card_id —
 * the run then falls back to POST /card/create exactly as before.
 */
export async function forwardMentionWithCard(options: {
  webhookUrl: string;
  secret: string;
  payload: MentionPayload;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Creates the card entity + in-thread reply; CardService.create implements it. */
  createCard: (input: { chatId: string; replyToMessageId: string }) => Promise<{ cardId: string; messageId?: string }>;
  /** Test seam: passed through to forwardMention. */
  retryDelaysMs?: readonly number[];
  /** Send mirrored:true alongside card_id (the bridge mirrors the run itself). */
  mirrored?: boolean;
  /**
   * Resolve whether the mirror can actually attach (the run's session file
   * exists) AFTER the card pre-create, BEFORE the forward. Overrides the
   * static `mirrored` flag; a rejection or false means NO mirrored key, so
   * the run drives the card itself. Never delays or blocks the card itself.
   */
  resolveMirrored?: () => Promise<boolean>;
}): Promise<void> {
  let cardId: string | undefined;
  try {
    const card = await options.createCard({
      chatId: options.payload.chat_id,
      replyToMessageId: options.payload.message_id,
    });
    cardId = card.cardId;
  } catch (error) {
    options.log("bridge.card_precreate_failed", {
      messageId: options.payload.message_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // mirrored:true is a promise that the bridge finalizes the card; only make
  // it when the mirror's session file was actually resolved.
  let mirrored = options.mirrored ?? false;
  if (cardId && options.resolveMirrored) {
    try {
      mirrored = await options.resolveMirrored();
    } catch {
      mirrored = false;
    }
  }
  await forwardMention({
    webhookUrl: options.webhookUrl,
    secret: options.secret,
    payload: options.payload,
    log: options.log,
    ...(cardId ? { cardId } : {}),
    ...(mirrored ? { mirrored: true } : {}),
    ...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}),
  });
}
