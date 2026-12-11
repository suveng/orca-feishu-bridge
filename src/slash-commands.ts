/**
 * Feishu slash-command panel (飞书斜杠指令).
 *
 * Registering commands makes them show up in the chat box when the user types
 * `/`: Feishu only *inserts the command text* into the input, it does not send
 * anything, so the panel is discovery — the actual command still arrives over
 * the long connection as an ordinary text message (`/status`), which is exactly
 * how pi-feishu-bridge handles it too.
 *
 * API: `/open-apis/application/v7/app_slash_commands` (tenant_access_token).
 * Scope: `application:app_slash_command:write` — the QR flow already asks for
 * it. The app must also be published (a version approved in the console);
 * before that the platform answers a permission/not-found error.
 *
 * Idempotent: list first, POST the missing ones, PATCH only a description that
 * actually changed, skip the rest. Failures are logged, never thrown — the
 * long connection has to come up even when the panel cannot be registered.
 */
/** One recognised slash command, as the WS handler hands it to the panel. */
export type SlashEvent = {
  /** Command name without the slash: `help`, `status`. */
  name: string;
  /** Everything after the command name, trimmed (unused by /help and /status). */
  args: string;
  /** The message to reply into. */
  messageId: string;
  chatId: string;
  chatType: "group" | "p2p";
  /** Thread root of that message, when it has one. */
  rootId?: string;
  /** Reply parent when there is no root_id (normal-group replies); the
   *  session-binding key folds it exactly like the mention payload does. */
  parentId?: string;
  /** Sender's Feishu open id (ou_…), for the owner gate on /new. */
  senderOpenId?: string;
};

/** One panel entry; `command` has no leading slash. */
export type SlashCommandSpec = {
  command: string;
  /** Chinese description (also the default_value, the bridge is zh-first). */
  zh: string;
  en: string;
};

/** Keep in step with `parseSlashCommand` in this file and the README table. */
export const SLASH_COMMANDS: SlashCommandSpec[] = [
  {
    command: "help",
    zh: "查看机器人能做什么（命令、群聊策略、附件）",
    en: "What this bot can do: commands, group policy, attachments",
  },
  {
    command: "status",
    zh: "查看桥接状态：飞书连接、通知会话、收件箱",
    en: "Bridge status: Feishu connection, notify chat, inbox",
  },
  {
    command: "sched",
    zh: "飞书建的定时任务：列表、暂停/恢复、删除、改通知会话",
    en: "Feishu-created scheduled tasks: list, pause/resume, delete, retarget the notify chat",
  },
  {
    command: "model",
    zh: "切换回答用的模型 / 思考强度（改 Orca 里的 @mention 自动化）",
    en: "Switch the answering model / reasoning effort on the Orca @mention automation",
  },
  {
    command: "new",
    zh: "开新会话：@mention 换到新的 Orca 会话，旧上下文不再带入（仅 owner）",
    en: "Start a fresh Orca conversation for @mentions; previous context is dropped (owner only)",
  },
  {
    command: "chats",
    zh: "Orca 会话列表：把本话题接入一条会话（ROUTING=session，绑定仅 owner）",
    en: "List the bot's Orca chats and bind this topic to one (ROUTING=session; binding is owner only)",
  },
  {
    command: "where",
    zh: "本话题绑定的是哪条 Orca 会话（ROUTING=session）",
    en: "Which Orca session this topic is bound to (ROUTING=session)",
  },
];

const API_PATH = "/open-apis/application/v7/app_slash_commands";
/** Stop paging if the platform keeps claiming there is more. */
const MAX_PAGES = 10;
const PAGE_SIZE = 100;

/** Synced once per process: a WS reconnect must not hammer the API. */
let autoSyncDone = false;

export type SyncSlashCommandsResult = {
  ok: boolean;
  created: string[];
  updated: string[];
  skipped: string[];
  /** Readable reason when ok=false (missing scope, app not published, network). */
  reason?: string;
};

type CommandDescription = {
  default_value?: string;
  i18n?: Record<string, string>;
};

type ApiResponse = {
  code?: number;
  msg?: string;
  data?: {
    items?: Array<{ command_id?: string; command?: string; description?: CommandDescription }>;
    page_token?: string;
    has_more?: boolean;
  };
};

/** A non-zero `code` in the body is an error even with HTTP 200. */
function assertOk(response: ApiResponse | undefined, action: string): void {
  if (response && typeof response.code === "number" && response.code !== 0) {
    throw new Error(`${action} failed: code=${response.code} msg=${response.msg || ""}`);
  }
}

function buildDescription(spec: SlashCommandSpec): CommandDescription {
  return {
    default_value: spec.zh,
    i18n: { zh_cn: spec.zh, en_us: spec.en },
  };
}

function descriptionMatches(existing: CommandDescription | undefined, target: CommandDescription): boolean {
  if (!existing) return false;
  if ((existing.default_value || "") !== (target.default_value || "")) return false;
  const existingI18n = existing.i18n || {};
  const targetI18n = target.i18n || {};
  return (existingI18n.zh_cn || "") === (targetI18n.zh_cn || "")
    && (existingI18n.en_us || "") === (targetI18n.en_us || "");
}

async function listExistingCommands(
  client: LooseClient,
): Promise<Map<string, { commandId: string; description?: CommandDescription }>> {
  const found = new Map<string, { commandId: string; description?: CommandDescription }>();
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params: Record<string, string> = { page_size: String(PAGE_SIZE) };
    if (pageToken) params.page_token = pageToken;
    const response: ApiResponse | undefined = await client.request({ url: API_PATH, method: "GET", params });
    assertOk(response, "list slash commands");

    for (const item of response?.data?.items || []) {
      if (!item?.command) continue;
      found.set(String(item.command), { commandId: String(item.command_id || ""), description: item.description });
    }

    pageToken = response?.data?.page_token;
    if (!response?.data?.has_more || !pageToken) break;
  }

  return found;
}

/** Only `request` is used; the SDK client plus a fake in tests both satisfy it. */
export type LooseClient = {
  request: (args: { url: string; method: string; params?: unknown; data?: unknown }) => Promise<any>;
};

export type SyncSlashCommandsOptions = {
  commands?: SlashCommandSpec[];
  log?: (event: string, data?: Record<string, unknown>) => void;
};

/** Register/refresh the panel; never throws. */
export async function syncSlashCommands(
  client: LooseClient | undefined,
  options: SyncSlashCommandsOptions = {},
): Promise<SyncSlashCommandsResult> {
  const specs = options.commands ?? SLASH_COMMANDS;
  const result: SyncSlashCommandsResult = { ok: false, created: [], updated: [], skipped: [] };
  const log = options.log ?? (() => {});

  if (!client || typeof client.request !== "function") {
    result.reason = "lark client unavailable";
    log("feishu.slash_skipped", { reason: result.reason });
    return result;
  }

  try {
    const existing = await listExistingCommands(client);
    log("feishu.slash_listed", { count: existing.size, commands: [...existing.keys()] });

    for (const spec of specs) {
      const target = buildDescription(spec);
      const current = existing.get(spec.command);

      if (!current) {
        const response: ApiResponse | undefined = await client.request({
          url: API_PATH,
          method: "POST",
          data: { command: spec.command, description: target },
        });
        assertOk(response, `create ${spec.command}`);
        result.created.push(spec.command);
        continue;
      }

      if (!current.commandId) {
        result.skipped.push(spec.command);
        continue;
      }

      if (descriptionMatches(current.description, target)) {
        result.skipped.push(spec.command);
        continue;
      }

      const response: ApiResponse | undefined = await client.request({
        url: `${API_PATH}/${current.commandId}`,
        method: "PATCH",
        data: { description: target },
      });
      assertOk(response, `update ${spec.command}`);
      result.updated.push(spec.command);
    }

    result.ok = true;
    log("feishu.slash_registered", {
      created: result.created,
      updated: result.updated,
      skipped: result.skipped,
    });
    return result;
  } catch (error) {
    result.ok = false;
    result.reason = error instanceof Error ? error.message : String(error);
    log("feishu.slash_register_failed", {
      error: result.reason,
      hint: "the app needs application:app_slash_command:write and a published version; /help and /status still work as plain messages",
    });
    return result;
  }
}

/**
 * Bridge start hook: one background sync, never blocking the WS connect.
 * The client caches the panel for a few minutes, so a failed attempt needs no
 * retry loop; `/status` still works as a plain message meanwhile.
 */
export function autoSyncSlashCommands(
  client: LooseClient | undefined,
  options: SyncSlashCommandsOptions = {},
): void {
  if (autoSyncDone) return;
  autoSyncDone = true;
  void syncSlashCommands(client, options).catch(() => {
    // syncSlashCommands already swallows; this only guards a log callback throw.
  });
}

/** Tests / hot reload: allow the next start to sync again. */
export function resetSlashAutoSyncFlag(): void {
  autoSyncDone = false;
}

/**
 * `/status`, `/help extra` -> { name, args }. Only the low-case ASCII form the
 * platform accepts for panel entries (^[a-z][a-z0-9_-]{0,31}$).
 *
 * A group message that @mentions the bot arrives as `@_user_1 /status`; the
 * caller strips mentions before asking, so this only sees the command itself.
 */
export function parseSlashCommand(text: string): { name: string; args: string } | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const match = /^\/([a-z][a-z0-9_-]{0,31})(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return undefined;
  return { name: match[1]!, args: (match[2] ?? "").trim() };
}
