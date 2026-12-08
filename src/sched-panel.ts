/**
 * `/sched` and `/model`: the two slash commands that reach into Orca.
 *
 * Division of labour, on purpose:
 *  - **Orca owns the automations.** Every read is `orca automations list|show
 *    --json`, every change is `edit` / `remove`. The bridge keeps no task store
 *    and no second copy of the schedule, so Orca's UI and this card can never
 *    disagree.
 *  - **Creating a task is a chat request.** `/sched` is a management card; a
 *    new task is the owner telling the bot what to schedule, and the agent
 *    creating `Feishu sched: …` with the README §3.3 template. That is why the
 *    card carries a hint instead of a form.
 *  - **Reads are open, writes are the owner's.** Anyone in the chat may list;
 *    every mutating button is gated on OWNER_OPEN_ID, and a refusal is both
 *    logged (`bridge.sched_denied`) and answered in the chat.
 *
 * No Feishu or network code here: the caller passes the CLI runner in and does
 * the replying, which is what makes the whole thing testable with a stub.
 */
import {
  editAutomation,
  listAutomations,
  removeAutomation,
  showAutomation,
  type Automation,
  type OrcaRunner,
} from "./orca-cli.ts";
import {
  buildModelCard,
  buildSchedCard,
  isSchedActionValue,
  parseSchedActionValue,
  type ModelPreset,
  type SchedActionValue,
} from "./sched-card.ts";
import {
  PromptMarkerMissingError,
  applyNotifyChat,
  isValidChatId,
  isSchedAutomationName,
  notifyChatFromPrompt,
  schedTaskName,
} from "./sched-prompt.ts";
import type { SlashEvent } from "./slash-commands.ts";

export const SCHED_COMMAND = "sched";
export const MODEL_COMMAND = "model";

/** Exactly what a refused operator sees; also asserted by the tests. */
export const NOT_OWNER_TEXT = "只有 suveng 能操作";

export type SchedReplyActions = {
  replyText: (messageId: string, text: string) => Promise<string | undefined>;
  replyCard: (messageId: string, card: object) => Promise<string | undefined>;
};

export type SchedPanelDeps = {
  /** `orca` CLI runner (the real spawn one, or a stub in tests). */
  run: OrcaRunner;
  /** OWNER_OPEN_ID: the only person allowed to mutate. Unset = nobody can. */
  ownerOpenId?: string;
  /** ORCA_MENTION_AUTOMATION_ID: the automation `/model` edits. */
  mentionAutomationId?: string;
  presets: ModelPreset[];
  /** Bridge checkout, printed in the task prompt template. */
  bridgeDir: string;
  /** Local port, printed in the task prompt template. */
  port: number;
  log: (event: string, data?: Record<string, unknown>) => void;
  cliTimeoutMs?: number;
};

export type SchedCardEvent = {
  messageId: string;
  chatId?: string;
  operatorOpenId?: string;
  value: unknown;
};

/** What the caller should do after a card click: repaint and/or answer. */
export type SchedOutcome = {
  card?: object;
  /** Plain-text answer (the owner-gate refusal and nothing else, for now). */
  text?: string;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The owner gate. Both sides must be present and equal: an unset OWNER_OPEN_ID
 * locks every mutation instead of opening it, because "no owner configured" is
 * far more common than "the owner's open id is empty".
 */
export function isOwner(operatorOpenId: string | undefined, ownerOpenId: string | undefined): boolean {
  const operator = operatorOpenId?.trim();
  const owner = ownerOpenId?.trim();
  return Boolean(operator && owner && operator === owner);
}

export function createSchedPanel(deps: SchedPanelDeps) {
  const cliOptions = deps.cliTimeoutMs ? { timeoutMs: deps.cliTimeoutMs } : {};

  /** Read every automation; only the `Feishu sched:` ones are shown. */
  async function schedTasks(): Promise<Automation[]> {
    const all = await listAutomations(deps.run, cliOptions);
    return all.filter((task) => isSchedAutomationName(task.name));
  }

  async function renderSched(chatId: string, options: { note?: string; pendingDeleteId?: string } = {}) {
    const tasks = await schedTasks();
    return buildSchedCard(tasks, { chatId, ...options });
  }

  async function renderModel(note?: string) {
    if (!deps.mentionAutomationId) {
      return buildModelCard({ presets: deps.presets, ...(note ? { note } : {}) });
    }
    let current: Automation | undefined;
    let readError: string | undefined;
    try {
      current = await showAutomation(deps.run, deps.mentionAutomationId, cliOptions);
    } catch (error) {
      readError = errorMessage(error);
      deps.log("bridge.sched_read_failed", { command: MODEL_COMMAND, automationId: deps.mentionAutomationId, error: readError });
    }
    return buildModelCard({
      automationId: deps.mentionAutomationId,
      ...(current?.model ? { currentModel: current.model } : {}),
      ...(current?.effort ? { currentEffort: current.effort } : {}),
      presets: deps.presets,
      ...(readError
        ? { note: `${note ? `${note}\n` : ""}⚠️ 读不到当前设置：${readError}` }
        : note
          ? { note }
          : {}),
    });
  }

  /** `/sched` or `/model` as typed text. Returns false for anything else. */
  async function handleCommand(event: SlashEvent, actions: SchedReplyActions): Promise<boolean> {
    if (event.name !== SCHED_COMMAND && event.name !== MODEL_COMMAND) return false;

    deps.log("bridge.sched_command", {
      command: event.name,
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: event.chatType,
    });

    try {
      const card = event.name === SCHED_COMMAND
        ? await renderSched(event.chatId)
        : await renderModel();
      await actions.replyCard(event.messageId, card);
    } catch (error) {
      // The card is a convenience; a CLI/tenant failure must still say something.
      deps.log("bridge.sched_failed", { command: event.name, error: errorMessage(error) });
      const text = event.name === SCHED_COMMAND
        ? `读不到 Orca 的定时任务：${errorMessage(error)}`
        : `读不到 Orca 的模型设置：${errorMessage(error)}`;
      await actions.replyText(event.messageId, text);
    }
    return true;
  }

  /**
   * One card click. Returns undefined when the value is not ours, so the caller
   * can hand it to the stop button next.
   */
  async function handleCardAction(event: SchedCardEvent): Promise<SchedOutcome | undefined> {
    if (!isSchedActionValue(event.value)) return undefined;
    const action = parseSchedActionValue(event.value);
    if (!action) {
      deps.log("bridge.sched_action_ignored", { value: event.value, operator: event.operatorOpenId });
      return undefined;
    }

    const chatId = event.chatId ?? "";
    const ownerOpenId = deps.ownerOpenId;

    // Listing costs nothing and reveals only what the chat already can ask for.
    if (action.kind === "refresh") {
      try {
        const card = action.card === "model" ? await renderModel() : await renderSched(chatId);
        return { card };
      } catch (error) {
        deps.log("bridge.sched_failed", { action: action.kind, error: errorMessage(error) });
        return { text: `读不到 Orca：${errorMessage(error)}` };
      }
    }

    if (!isOwner(event.operatorOpenId, ownerOpenId)) {
      deps.log("bridge.sched_denied", {
        action: action.kind,
        id: "id" in action ? action.id : undefined,
        operator: event.operatorOpenId ?? null,
        ownerConfigured: Boolean(ownerOpenId),
        note: "only OWNER_OPEN_ID may mutate automations; the click was ignored",
      });
      // Repaint with the refusal so the card does not look like it worked, and
      // answer in the chat because a card update alone is easy to miss.
      let card: object | undefined;
      try {
        card = action.kind === "model"
          ? await renderModel(`❌ ${NOT_OWNER_TEXT}`)
          : await renderSched(chatId, { note: `❌ ${NOT_OWNER_TEXT}` });
      } catch {
        card = undefined;
      }
      return { ...(card ? { card } : {}), text: NOT_OWNER_TEXT };
    }

    try {
      switch (action.kind) {
        case "toggle":
          return { card: await toggleTask(action.id, chatId) };
        case "delete":
          return { card: await deleteTask(action, chatId) };
        case "notify":
          return { card: await retargetNotify(action, chatId) };
        case "model":
          return { card: await applyModelPreset(action.presetId) };
        default:
          return undefined;
      }
    } catch (error) {
      deps.log("bridge.sched_failed", { action: action.kind, error: errorMessage(error) });
      const note = `❌ ${errorMessage(error)}`;
      const card = action.kind === "model"
        ? await renderModel(note).catch(() => undefined)
        : await renderSched(chatId, { note }).catch(() => undefined);
      return { ...(card ? { card } : {}), text: errorMessage(error) };
    }
  }

  async function toggleTask(id: string, chatId: string): Promise<object> {
    const current = await showAutomation(deps.run, id, cliOptions);
    if (!isSchedAutomationName(current.name)) {
      throw new Error(`「${current.name}」不是飞书建的任务（名字不以 Feishu sched: 开头），没有改动`);
    }
    const enabled = !current.enabled;
    await editAutomation(deps.run, { id, enabled }, cliOptions);
    deps.log("bridge.sched_toggle", { id, name: current.name, enabled });
    return await renderSched(chatId, {
      note: `${enabled ? "▶️ 已恢复" : "⏸ 已暂停"}：**${schedTaskName(current.name)}**`,
    });
  }

  async function deleteTask(action: Extract<SchedActionValue, { kind: "delete" }>, chatId: string): Promise<object> {
    if (!action.confirm) {
      // Two-step on purpose: `automations remove` also drops the run history.
      deps.log("bridge.sched_delete_pending", { id: action.id });
      return await renderSched(chatId, { pendingDeleteId: action.id });
    }
    const current = await showAutomation(deps.run, action.id, cliOptions);
    if (!isSchedAutomationName(current.name)) {
      throw new Error(`「${current.name}」不是飞书建的任务（名字不以 Feishu sched: 开头），没有删除`);
    }
    await removeAutomation(deps.run, action.id, cliOptions);
    deps.log("bridge.sched_delete", { id: action.id, name: current.name });
    return await renderSched(chatId, { note: `🗑 已删除：**${schedTaskName(current.name)}**` });
  }

  async function retargetNotify(action: Extract<SchedActionValue, { kind: "notify" }>, eventChatId: string): Promise<object> {
    const targetChat = (action.chatId || eventChatId).trim();
    if (!isValidChatId(targetChat)) {
      throw new Error(`这个会话的 chat_id 不可用（${targetChat || "空"}），没法把通知改到这里`);
    }
    const current = await showAutomation(deps.run, action.id, cliOptions);
    if (!isSchedAutomationName(current.name)) {
      throw new Error(`「${current.name}」不是飞书建的任务（名字不以 Feishu sched: 开头），没有改动`);
    }
    const prompt = current.prompt ?? "";
    let next: string;
    try {
      next = applyNotifyChat(prompt, targetChat);
    } catch (error) {
      if (error instanceof PromptMarkerMissingError) {
        // Do not invent a location for the chat id: say the prompt does not
        // follow the documented template and leave it alone.
        throw new Error(
          `「${schedTaskName(current.name)}」的 prompt 里没有 FEISHU_NOTIFY_CHAT= 行（不是按 README §3.3 模板建的），没有改动`,
        );
      }
      throw error;
    }
    const before = notifyChatFromPrompt(prompt);
    if (next === prompt) {
      deps.log("bridge.sched_notify_unchanged", { id: action.id, chatId: targetChat, previous: before });
      return await renderSched(targetChat, { note: `通知本来就发到这里：**${schedTaskName(current.name)}**` });
    }
    await editAutomation(deps.run, { id: action.id, prompt: next }, cliOptions);
    deps.log("bridge.sched_notify_retarget", {
      id: action.id,
      name: current.name,
      from: before ?? null,
      to: targetChat,
      note: "rewrote the FEISHU_NOTIFY_CHAT= line; the rest of the prompt is untouched",
    });
    return await renderSched(targetChat, {
      note: `📮 通知已改到本会话：**${schedTaskName(current.name)}**`,
    });
  }

  async function applyModelPreset(presetId: string): Promise<object> {
    const automationId = deps.mentionAutomationId;
    if (!automationId) {
      throw new Error("没配 ORCA_MENTION_AUTOMATION_ID，不知道要改哪个自动化（README §3.4）");
    }
    const preset = deps.presets.find((candidate) => candidate.id === presetId);
    if (!preset) throw new Error(`没有这个选项：${presetId}`);
    if (!preset.model && !preset.effort) throw new Error(`选项「${preset.label}」没配 model 也没配 effort`);

    const updated = await editAutomation(
      deps.run,
      { id: automationId, ...(preset.model ? { model: preset.model } : {}), ...(preset.effort ? { effort: preset.effort } : {}) },
      cliOptions,
    );
    deps.log("bridge.sched_model", {
      id: automationId,
      preset: preset.id,
      model: preset.model ?? null,
      effort: preset.effort ?? null,
    });
    const note = `✅ 已切到「${preset.label}」${preset.model ? `（model=${preset.model}）` : ""}${preset.effort ? `（effort=${preset.effort}）` : ""}`;
    if (updated) {
      return buildModelCard({
        automationId,
        ...(updated.model ? { currentModel: updated.model } : preset.model ? { currentModel: preset.model } : {}),
        ...(updated.effort ? { currentEffort: updated.effort } : preset.effort ? { currentEffort: preset.effort } : {}),
        presets: deps.presets,
        note,
      });
    }
    return await renderModel(note);
  }

  return {
    commands: [SCHED_COMMAND, MODEL_COMMAND] as const,
    handleCommand,
    handleCardAction,
  };
}

export type SchedPanel = ReturnType<typeof createSchedPanel>;
