/**
 * The prompt a Feishu-created scheduled task carries (定时任务), and the one
 * stable line the `/sched` card rewrites to move the notification elsewhere.
 *
 * Orca owns the automation: the bridge never stores a task, it only shells out
 * to `orca automations …`. So everything that has to survive between runs lives
 * in the automation's prompt, and one line of it is the contract:
 *
 *   FEISHU_NOTIFY_CHAT=oc_xxx
 *
 * The prompt template ends with that line and the /notify step reads the value
 * from it, so the chat id appears **exactly once**. `改通知到这里` then replaces
 * that one line (`applyNotifyChat`) instead of pattern-matching a curl command,
 * which is what makes the rewrite exact and re-runnable.
 *
 * README §3.3 documents the template verbatim; `buildSchedPrompt` is the same
 * text, so the panel hint, the README and the tests cannot drift apart.
 */

/** Name prefix that marks an automation as owned by this bridge. */
export const SCHED_NAME_PREFIX = "Feishu sched:";

/** The line `改通知到这里` rewrites. Keep it on a line of its own. */
export const NOTIFY_MARKER = "FEISHU_NOTIFY_CHAT=";

/** A Feishu chat id (`oc_…`); loose on purpose, strict enough to catch a pasted name. */
export function isValidChatId(value: string | undefined): boolean {
  const chatId = value?.trim();
  if (!chatId) return false;
  return /^oc_[A-Za-z0-9_-]+$/.test(chatId);
}

/** A Feishu user open id (`ou_…`) — what OWNER_OPEN_ID holds. */
export function isValidOpenId(value: string | undefined): boolean {
  const openId = value?.trim();
  if (!openId) return false;
  return /^ou_[A-Za-z0-9_-]+$/.test(openId);
}

/** An Orca automation id (a UUID; the CLI rejects shortened prefixes). */
export function isValidAutomationId(value: string | undefined): boolean {
  const id = value?.trim();
  if (!id) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export type SchedPromptInput = {
  /** Task name without the prefix (the automation is named `<prefix><name>`). */
  name: string;
  /** What the run should do, in the owner's words. */
  task: string;
  /** The chat that created it: where the result is posted back. */
  chatId: string;
  /** Repo checkout the bridge runs from; `.env` is read from here. */
  bridgeDir: string;
  /** Local bridge port, only used for the comment in step 3. */
  port?: number;
};

/**
 * The prompt template. Ends with the marker line — the notify step is the last
 * thing a run does, and the chat id lives only in that line.
 */
export function buildSchedPrompt(input: SchedPromptInput): string {
  const task = input.task.trim();
  const port = input.port ?? 19800;
  return [
    `你是飞书机器人建的 Orca 定时任务「${SCHED_NAME_PREFIX}${input.name.trim()}」。`,
    "每次运行做这件事：" + (task || "（还没写内容，请在 Orca 里补上）"),
    "",
    "结束后必须把结果发回飞书，步骤固定，只发一次：",
    `1. 读 ${input.bridgeDir}/.env 里的 BRIDGE_SECRET 和 PORT（不要打印、也不要写进回答）。`,
    '2. 用 python3 或 jq 生成请求体临时文件（不要用 heredoc）：{"chat_id":"<最后一行 FEISHU_NOTIFY_CHAT= 的值>","text":"<结果 markdown>"}',
    `3. curl -sS -X POST "http://127.0.0.1:$PORT/notify" -H "Authorization: Bearer $BRIDGE_SECRET" -H "Content-Type: application/json" --data-binary @<临时文件>（本地端口默认 ${port}）`,
    "4. curl 失败就把返回内容写进你的最终回答，不要静默丢弃；答案用对方使用的语言。",
    "",
    `${NOTIFY_MARKER}${input.chatId.trim()}`,
  ].join("\n");
}

/** The chat id the notify step posts to, or undefined when the marker is absent. */
export function notifyChatFromPrompt(prompt: string): string | undefined {
  const match = /^[ \t]*FEISHU_NOTIFY_CHAT=(.*)$/m.exec(prompt ?? "");
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}

/** The prompt has no marker line, so there is nothing to rewrite exactly. */
export class PromptMarkerMissingError extends Error {
  constructor() {
    super(`prompt has no ${NOTIFY_MARKER} line, so the notify chat cannot be rewritten in place`);
    this.name = "PromptMarkerMissingError";
  }
}

/**
 * Replace the marker line with a new chat id. Every other character of the
 * prompt is preserved: the task text, the curl step and any owner edits stay.
 * Throws PromptMarkerMissingError rather than guessing where the id belongs.
 */
export function applyNotifyChat(prompt: string, chatId: string): string {
  const target = chatId.trim();
  if (!isValidChatId(target)) {
    throw new Error(`not a Feishu chat id (oc_…): "${chatId}"`);
  }
  if (!new RegExp(`^[ \\t]*${NOTIFY_MARKER}`, "m").test(prompt ?? "")) {
    throw new PromptMarkerMissingError();
  }
  return (prompt ?? "").replace(
    new RegExp(`^[ \\t]*${NOTIFY_MARKER}.*$`, "gm"),
    `${NOTIFY_MARKER}${target}`,
  );
}

/** `Feishu sched: 每日巡检` -> `每日巡检`; a name without the prefix is returned as is. */
export function schedTaskName(automationName: string): string {
  const name = (automationName ?? "").trim();
  return name.startsWith(SCHED_NAME_PREFIX) ? name.slice(SCHED_NAME_PREFIX.length).trim() : name;
}

/** True when this automation was created by the bridge's schedule flow. */
export function isSchedAutomationName(name: string | undefined): boolean {
  return typeof name === "string" && name.trim().startsWith(SCHED_NAME_PREFIX);
}
