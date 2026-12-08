/**
 * Where POST /notify lands when the body has no chat_id.
 *
 * The owner should not have to hunt for a chat id, so the bridge fills
 * FEISHU_NOTIFY_CHAT_ID by itself from the first DM/@mention it sees and writes
 * it into `.env`. `npm run setup -- --notify-chat oc_…` remains the explicit
 * override of the same key.
 */
import { updateEnvFile } from "./env-file.ts";

export type CaptureResult = {
  chatId: string;
  /** True when the id was written into the `.env` file. */
  persisted: boolean;
  envPath: string;
  error?: string;
};

export function captureNotifyChatId(options: {
  envPath: string;
  chatId: string;
  chatType: "group" | "p2p";
  log: (event: string, data?: Record<string, unknown>) => void;
}): CaptureResult {
  const { envPath, chatId, chatType } = options;
  let persisted = false;
  let error: string | undefined;

  try {
    // updateEnvFile reports undefined when there is no file to edit: the env
    // came from the process environment, so there is nothing to remember it in.
    persisted = updateEnvFile(envPath, { FEISHU_NOTIFY_CHAT_ID: chatId }) !== undefined;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    options.log("bridge.notify_chat_persist_failed", { chatId, envPath, error });
  }

  options.log("bridge.notify_chat_captured", {
    chatId,
    chatType,
    persisted,
    ...(error ? { error } : {}),
    note: persisted
      ? "saved to .env; POST /notify without chat_id now lands here"
      : "env came from the process, not from a file; set FEISHU_NOTIFY_CHAT_ID to keep this",
  });

  return { chatId, persisted, envPath, ...(error ? { error } : {}) };
}
