/** Types shared by the plugin worker, the panel and the tests. No runtime imports here. */

export type FeishuDomain = 'feishu' | 'lark'

/** How much group traffic a bot answers. */
export type GroupTrigger = 'mention' | 'open'

/** One Feishu conversation = one Orca session, or one per thread. */
export type SessionScope = 'auto' | 'chat' | 'thread'

/** A Feishu app the bridge runs. The App Secret lives in Orca's encrypted secrets. */
export type BotConfig = {
  id: string
  name: string
  appId: string
  domain: FeishuDomain
  enabled: boolean
  /** Orca workspace id (`folder:…` or `<repoId>::<path>`), see `workspace.list`. */
  workspaceId: string | null
  /** Agent id such as `codex`, `pi`, `claude`; null uses the plugin setting. */
  agent: string | null
  /** Provider model id for a new launch; null keeps the agent's default. */
  model: string | null
  /** Reasoning effort, only sent together with `model`. */
  effort: string | null
  groupTrigger: GroupTrigger
  /** Extra words that trigger a group reply without a mention. */
  keywords: string[]
  /** `open_id`s allowed to start turns; empty means everyone. */
  allowSenders: string[]
  /** `chat_id`s the bot may answer in; empty means every chat it is in. */
  allowChats: string[]
  /** `auto` = per topic in a topic group, per group otherwise. */
  sessionScope: SessionScope
  /** Prepended to the first turn of every session. */
  systemPrompt: string
  createdAt: number
}

export type BotState = 'off' | 'connecting' | 'connected' | 'reconnecting' | 'failed'

export type BotStatus = {
  state: BotState
  detail?: string
  since: number
  /** When the current socket became ready (ms). Earlier messages are backlog. */
  readyAt?: number
}

export type BotView = BotConfig & {
  secretSet: boolean
  status: BotStatus
  botName: string | null
  botOpenId: string | null
}

export type Binding = {
  botId: string
  /** `p2p:<chatId>` · `group:<chatId>` · `thread:<chatId>:<threadId>` */
  key: string
  /** What the panel shows outside: the person's name, the group's name, or the topic. */
  title?: string
  chatId: string
  threadId?: string
  workspaceId: string
  workspacePath: string
  agent: string
  orcaSessionId: string
  createdAt: number
  lastUsedAt: number
  turns: number
}

export type RunState = 'queued' | 'launching' | 'running' | 'done' | 'error' | 'timeout' | 'stopped'

export type RunRecord = {
  id: string
  botId: string
  chatId: string
  threadId?: string
  messageId: string
  sessionKey: string
  question: string
  state: RunState
  startedAt: number
  endedAt?: number
  orcaSessionId?: string
  workspaceName?: string
  agent?: string
  via?: 'launch' | 'send'
  answerChars?: number
  error?: string
}

export type AttachmentKind = 'image' | 'file' | 'audio' | 'media'

export type InboundAttachment = {
  kind: AttachmentKind
  fileKey: string
  name?: string
}

export type InboundMention = { key: string; openId?: string; name?: string }

/** One user message, parsed from `im.message.receive_v1`. */
export type InboundMessage = {
  botId: string
  eventId: string
  messageId: string
  chatId: string
  chatType: 'p2p' | 'group'
  threadId?: string
  rootId?: string
  parentId?: string
  senderOpenId: string
  senderType: string
  mentions: InboundMention[]
  text: string
  attachments: InboundAttachment[]
  createTime: number
  messageType: string
}

export type LogLevel = 'info' | 'warn' | 'error'

export type LogLine = { at: number; level: LogLevel; scope: string; message: string }

export type BridgeStats = {
  turns: number
  errors: number
  lastError?: string
  lastTurnAt?: number
}

export type WorkspaceOption = {
  id: string
  name: string
  path: string
  branch: string | null
  kind: 'worktree' | 'folder'
  /** `local`, `ssh:…`, `runtime:…`, or null. Only local ones can host a turn. */
  hostId: string | null
}

export type AgentOption = { id: string; name: string }

/** What the panel needs to draw everything. */
export type Snapshot = {
  bots: BotView[]
  bindings: Binding[]
  runs: RunRecord[]
  logs: LogLine[]
  stats: BridgeStats
  workspaces: WorkspaceOption[]
  agents: AgentOption[]
  settings: Record<string, number | string | boolean>
  orcaVersion: string | null
  /** Version and commit this bundle was built from — a Git install keeps the version for many commits. */
  pluginVersion: string
  pluginCommit: string
  /**
   * The Orca workspace the person is looking at, so the panel can point at 「this project」.
   * `remote` is true when it lives on another host; a turn can only run in a local one.
   */
  focusedWorkspace: { id: string; name: string; path: string; remote: boolean } | null
  /** The Feishu app-creation link while one is waiting for confirmation. */
  register: { url: string; domain: FeishuDomain; startedAt: number } | null
}

/** What the panel submits to create or update a bot. */
export type BotDraft = {
  id?: string
  name: string
  appId: string
  domain: FeishuDomain
  enabled: boolean
  workspaceId: string | null
  agent: string | null
  model: string | null
  effort: string | null
  groupTrigger: GroupTrigger
  keywords: string
  allowSenders: string
  allowChats: string
  sessionScope: SessionScope
  systemPrompt: string
  /** Omitted keeps the stored secret. */
  appSecret?: string
}
