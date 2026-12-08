/**
 * Cards for `/sched` (定时任务) and `/model` (回答模型/思考强度): pure JSON, no IO.
 *
 * Ported UX from pi-feishu-bridge `src/feishu/schedule-cards.ts`, with one
 * structural difference: pi owned its task store, this bridge owns nothing and
 * lists what `orca automations list` reports (name prefix `Feishu sched:`).
 * Creating a task is therefore not a form — telling the bot in chat is, and the
 * card says so.
 *
 * Layout is card 1.0 (`config`/`header`/`elements` + `{tag:"action", actions}`),
 * the same shape pi renders on the same tenant today; buttons carry their
 * payload in `value`, which is what `card.action.trigger` hands back.
 */
import type { Automation } from "./orca-cli.ts";
import { SCHED_NAME_PREFIX, isSchedAutomationName, schedTaskName } from "./sched-prompt.ts";

/** Callback ids this bridge answers; the prefix keeps them apart from the stop button. */
export const SCHED_ACTION_PREFIX = "orca_feishu_sched_";
export const MODEL_ACTION_PREFIX = "orca_feishu_model_";

/** Beyond this the card gets long; the header still reports the real count. */
export const MAX_LISTED_TASKS = 10;

export type SchedActionValue =
  | { kind: "toggle"; id: string }
  | { kind: "delete"; id: string; confirm: boolean }
  | { kind: "notify"; id: string; chatId?: string }
  | { kind: "refresh"; card: "sched" | "model" }
  | { kind: "model"; presetId: string };

/** True for every callback value this module renders (stop button stays separate). */
export function isSchedActionValue(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const action = (value as { action?: unknown }).action;
  return typeof action === "string"
    && (action.startsWith(SCHED_ACTION_PREFIX) || action.startsWith(MODEL_ACTION_PREFIX));
}

/** Parse a callback value; unknown shapes return undefined instead of guessing. */
export function parseSchedActionValue(value: unknown): SchedActionValue | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const action = typeof raw.action === "string" ? raw.action : "";
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const chatId = typeof raw.chat_id === "string" ? raw.chat_id.trim() : "";

  if (action === `${SCHED_ACTION_PREFIX}refresh`) {
    return { kind: "refresh", card: raw.card === "model" ? "model" : "sched" };
  }
  if (action === `${MODEL_ACTION_PREFIX}apply`) {
    const presetId = typeof raw.preset === "string" ? raw.preset.trim() : "";
    return presetId ? { kind: "model", presetId } : undefined;
  }
  if (!id) return undefined;
  switch (action) {
    case `${SCHED_ACTION_PREFIX}toggle`:
      return { kind: "toggle", id };
    case `${SCHED_ACTION_PREFIX}delete`:
      return { kind: "delete", id, confirm: raw.confirm === true };
    case `${SCHED_ACTION_PREFIX}notify`:
      // chat_id is baked in at render time; the callback context is the fallback.
      return { kind: "notify", id, ...(chatId ? { chatId } : {}) };
    default:
      return undefined;
  }
}

/** `2026-01-02 09:00` in the automation's zone (sv-SE sorts and reads like ISO). */
export function formatDateTime(ms: number | undefined, timeZone?: string): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    // An invalid IANA zone in Orca must not hide the card.
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

/** `时间：cron \`0 9 * * *\`（Asia/Shanghai）` / `时间：仅事件触发`. */
export function describeSchedule(task: Automation): string {
  if (!task.schedule) return "时间：仅事件触发（没有计划）";
  const kind = task.scheduleKind === "rrule" ? "RRULE" : "cron";
  return `时间：\`${task.schedule}\`（${kind}${task.timezone ? `，${task.timezone}` : ""}）`;
}

/** `🟢 运行中｜下次 2026-01-02 09:00` / `⏸ 已暂停`. */
export function describeStatus(task: Automation): string {
  if (!task.enabled) return "⏸ 已暂停";
  const next = formatDateTime(task.nextRunAt, task.timezone);
  return next ? `🟢 运行中｜下次 ${next}` : "🟢 运行中｜下次触发时间 Orca 还没给出";
}

function button(label: string, value: Record<string, unknown>, type: "primary" | "default" | "danger" = "default") {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type,
    value,
  };
}

function actionRow(buttons: object[]) {
  return { tag: "action", actions: buttons };
}

function promptPreview(prompt: string | undefined): string | undefined {
  const oneLine = (prompt ?? "").replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > 70 ? `${oneLine.slice(0, 70)}…` : oneLine;
}

/** Hint the task card always shows: creation is a chat message, not a form. */
export function schedCreateHint(): string {
  return [
    "**新建任务**：直接在聊天里跟机器人说，例如「每天早上 9 点巡检生产库，有异常发这里」。",
    `Orca 那边会新建一个名为 \`${SCHED_NAME_PREFIX}<名称>\` 的自动化，通知落在发起对话的会话。`,
    "模板见 README §3.3；这里只负责查看和管理已有的任务。",
  ].join("\n");
}

export type SchedCardOptions = {
  /** The chat the card is rendered in: `改通知到这里` posts here. */
  chatId: string;
  /** Result of the last click (`已暂停 …`, `❌ …`). */
  note?: string;
  /** Task whose delete is waiting for the second click. */
  pendingDeleteId?: string;
  now?: number;
};

export function buildSchedCard(tasks: Automation[], options: SchedCardOptions): object {
  const sched = tasks.filter((task) => isSchedAutomationName(task.name));
  const elements: object[] = [];

  if (options.note) elements.push({ tag: "markdown", content: options.note });
  elements.push({
    tag: "markdown",
    content: [
      `共 **${sched.length}** 个由飞书建的任务（Orca 自动化，名字前缀 \`${SCHED_NAME_PREFIX}\`）。`,
      sched.length > MAX_LISTED_TASKS ? `下面只列前 ${MAX_LISTED_TASKS} 个，其余用 \`/sched\` 再刷新查看。` : "",
      "暂停 / 恢复、删除、改通知会话都在任务下方；删除要再点一次确认。",
    ].filter(Boolean).join("\n"),
  });

  if (sched.length === 0) {
    elements.push({ tag: "markdown", content: "还没有任务。\n" + schedCreateHint() });
  }

  sched.slice(0, MAX_LISTED_TASKS).forEach((task, index) => {
    const preview = promptPreview(task.prompt);
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: [
        `**${index + 1}. ${schedTaskName(task.name)}**　\`${task.id}\``,
        describeStatus(task),
        describeSchedule(task),
        ...(preview ? [`内容：${preview}`] : []),
      ].join("\n"),
    });
    if (options.pendingDeleteId === task.id) {
      elements.push(actionRow([
        button("⚠️ 确认删除", { action: `${SCHED_ACTION_PREFIX}delete`, id: task.id, confirm: true }, "danger"),
        button("取消", { action: `${SCHED_ACTION_PREFIX}refresh`, card: "sched" }),
      ]));
      return;
    }
    elements.push(actionRow([
      button(task.enabled ? "暂停" : "恢复", { action: `${SCHED_ACTION_PREFIX}toggle`, id: task.id }),
      button("改通知到这里", { action: `${SCHED_ACTION_PREFIX}notify`, id: task.id, chat_id: options.chatId }),
      button("删除", { action: `${SCHED_ACTION_PREFIX}delete`, id: task.id }, "danger"),
    ]));
  });

  if (sched.length > 0) {
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: schedCreateHint() });
  }
  elements.push(actionRow([button("刷新", { action: `${SCHED_ACTION_PREFIX}refresh`, card: "sched" }, "primary")]));

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "turquoise",
      title: { tag: "plain_text", content: `⏰ 定时任务（${sched.length}）` },
    },
    elements,
  };
}

/** One model/effort choice the card offers; comes from MODEL_PRESETS (README §3.4). */
export type ModelPreset = {
  /** Stable callback id (the label). */
  id: string;
  label: string;
  model?: string;
  effort?: string;
};

/**
 * Without MODEL_PRESETS the card offers three effort levels — the safe subset of
 * the levels Orca's agents share (`low|medium|high`, leaving `xhigh`/`max` to
 * the ones that support them). No model ids by default: they are provider
 * specific, so guessing one would only produce a CLI error.
 */
export const DEFAULT_MODEL_PRESETS: ModelPreset[] = [
  { id: "low", label: "低思考", effort: "low" },
  { id: "medium", label: "中思考", effort: "medium" },
  { id: "high", label: "高思考", effort: "high" },
];

/**
 * MODEL_PRESETS syntax (README §3.4):
 *   "低思考|effort=low, 高思考|effort=high, Opus|model=claude-opus-4-6+effort=high"
 * Entries split on `,` or `;`; `+` joins flags; `model` and `effort` are the
 * only keys, because those are the two `automations edit` flags this card owns.
 * An empty value means "use DEFAULT_MODEL_PRESETS"; a bad entry is a config
 * error, never a silent fallback (a card that lies about what it will set is
 * worse than a bridge that refuses to start).
 */
export function parseModelPresets(raw: string | undefined): ModelPreset[] {
  const text = (raw ?? "").trim();
  if (!text) return DEFAULT_MODEL_PRESETS;

  const presets: ModelPreset[] = [];
  for (const entry of text.split(/[,;]/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf("|");
    if (separator <= 0) {
      throw new Error(`MODEL_PRESETS entry "${trimmed}" must look like "标签|effort=high"`);
    }
    const label = trimmed.slice(0, separator).trim();
    const spec = trimmed.slice(separator + 1).trim();
    if (!label) throw new Error(`MODEL_PRESETS entry "${trimmed}" has an empty label`);
    if (presets.some((preset) => preset.id === label)) {
      throw new Error(`MODEL_PRESETS has two entries labelled "${label}"`);
    }

    const preset: ModelPreset = { id: label, label };
    for (const part of spec.split("+")) {
      const piece = part.trim();
      if (!piece) continue;
      const eq = piece.indexOf("=");
      const key = eq > 0 ? piece.slice(0, eq).trim().toLowerCase() : "";
      const value = eq > 0 ? piece.slice(eq + 1).trim() : "";
      if (!value) throw new Error(`MODEL_PRESETS entry "${trimmed}" has an empty ${key || "value"}`);
      if (key === "model") preset.model = value;
      else if (key === "effort") preset.effort = value;
      else throw new Error(`MODEL_PRESETS entry "${trimmed}": unknown key "${key}" (model or effort)`);
    }
    if (!preset.model && !preset.effort) {
      throw new Error(`MODEL_PRESETS entry "${trimmed}" sets neither model nor effort`);
    }
    presets.push(preset);
  }

  if (presets.length === 0) return DEFAULT_MODEL_PRESETS;
  return presets;
}

export type ModelCardOptions = {
  /** The automation the switch applies to, when it is configured. */
  automationId?: string;
  /** Current model/effort as `orca automations show` reports them. */
  currentModel?: string;
  currentEffort?: string;
  presets: ModelPreset[];
  note?: string;
};

/**
 * `/model`: a small fixed list of presets, each one `automations edit --model`
 * and/or `--effort` on the @mention automation. The card shows what Orca
 * reports today; nothing is invented when the fields are empty.
 */
export function buildModelCard(options: ModelCardOptions): object {
  const current = options.currentModel
    ? `**${options.currentModel}**${options.currentEffort ? ` / ${options.currentEffort}` : ""}`
    : options.currentEffort
      ? `（模型未设置）/ **${options.currentEffort}**`
      : "未设置（用 agent 自己的默认）";
  const elements: object[] = [];

  if (options.note) elements.push({ tag: "markdown", content: options.note });
  elements.push({
    tag: "markdown",
    content: [
      `当前：${current}`,
      options.automationId
        ? `作用对象：\`Feishu: answer @mention\`（\`${options.automationId}\`），改完从下一次 @ 起生效。`
        : "⚠️ 没配 `ORCA_MENTION_AUTOMATION_ID`，只能看不能改（README §3.4）。",
      options.presets.length > 0
        ? "点下面的按钮切换，走 `orca automations edit`，由 Orca 保存。"
        : "没有可选项：在 `.env` 里配置 `MODEL_PRESETS` 后重启。",
    ].join("\n"),
  });

  if (options.presets.length > 0 && options.automationId) {
    for (let index = 0; index < options.presets.length; index += 3) {
      const row = options.presets.slice(index, index + 3);
      const isCurrent = (preset: ModelPreset) =>
        Boolean((preset.model && preset.model === options.currentModel)
          || (preset.effort && preset.effort === options.currentEffort));
      elements.push(actionRow(row.map((preset) => button(
        `${isCurrent(preset) ? "当前 " : ""}${preset.label}`,
        { action: `${MODEL_ACTION_PREFIX}apply`, preset: preset.id },
        isCurrent(preset) ? "primary" : "default",
      ))));
    }
  }
  elements.push(actionRow([button("刷新", { action: `${SCHED_ACTION_PREFIX}refresh`, card: "model" }, "default")]));

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "回答模型 / 思考强度" },
    },
    elements,
  };
}
