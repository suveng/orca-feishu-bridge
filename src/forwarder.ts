/**
 * Orca side of the bridge: POST the mention payload to the automation's
 * webhook URL. The automation filters on the X-Bridge-Secret header and folds
 * same-thread calls with subject-from=body.root_id.
 */
import type { MentionPayload } from "./feishu.ts";

const FORWARD_TIMEOUT_MS = 10_000;

export async function forwardMention(options: {
  webhookUrl: string;
  secret: string;
  payload: MentionPayload;
  log: (event: string, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const body = JSON.stringify(options.payload);
  const res = await fetch(options.webhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Orca's webhook rule matches on this header, so a stray caller cannot
      // start the automation.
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
