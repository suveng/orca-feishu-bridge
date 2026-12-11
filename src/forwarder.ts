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
}): Promise<void> {
  const delays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  // The secret rides in the body because Orca's `where=` cannot see
  // credential-like headers such as x-bridge-secret.
  const body = JSON.stringify({ ...options.payload, bridge_secret: options.secret });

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