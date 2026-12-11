/**
 * Orca side of the bridge: POST the mention payload to the automation's
 * webhook URL. The automation filters on body.bridge_secret and folds
 * same-thread calls with subject-from=body.root_id. Orca excludes
 * credential-like headers from webhook filter paths (and relays may strip
 * them), so the secret must also travel in the JSON body; the
 * X-Bridge-Secret header is kept for compatibility with older rules.
 */
import type { MentionPayload } from "./feishu.ts";

const FORWARD_TIMEOUT_MS = 10_000;

export async function forwardMention(options: {
  webhookUrl: string;
  secret: string;
  payload: MentionPayload;
  log: (event: string, data?: Record<string, unknown>) => void;
}): Promise<void> {
  // The secret rides in the body because Orca's `where=` cannot see
  // credential-like headers such as x-bridge-secret.
  const body = JSON.stringify({ ...options.payload, bridge_secret: options.secret });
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
    throw new Error(`orca webhook responded ${res.status}: ${text.slice(0, 300)}`);
  }
  options.log("orca.forwarded", {
    messageId: options.payload.message_id,
    status: res.status,
    response: text.slice(0, 200),
  });
}
