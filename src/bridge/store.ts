/**
 * Everything the bridge persists lives in the plugin's own storage (`storage:own`) and secrets
 * (`secrets:own`). Nothing is written to the user's home directory.
 */
import type { OrcaWorkerApi } from 'orca/worker'
import { jsonSafe } from '../shared/json.ts'
import type { Binding, BotConfig, BridgeStats, RunRecord } from '../shared/types.ts'

const KEY_BOTS = 'bots'
const KEY_BINDINGS = 'bindings'
const KEY_RUNS = 'runs'
const KEY_STATS = 'stats'
const KEY_FOLLOW = 'follow'

const MAX_RUNS = 60
const SECRET_PREFIX = 'bot.appSecret.'
const STORAGE_VERSION = 1

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function newBotId(): string {
  return `b_${Math.random().toString(36).slice(2, 10)}`
}

export class BridgeStore {
  private readonly orca: OrcaWorkerApi
  private bots: BotConfig[] = []
  private bindings: Binding[] = []
  private runs: RunRecord[] = []
  private stats: BridgeStats = { turns: 0, errors: 0 }
  private writeChain: Promise<void> = Promise.resolve()

  /** Set by the service so binding changes land in the plugin log. */
  audit?: (message: string) => void

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
  }

  async load(): Promise<void> {
    const version = await this.orca.storage.get('schemaVersion')
    if (version !== STORAGE_VERSION) {
      // Nothing to migrate yet: the first release starts empty either way.
      await this.write('schemaVersion', STORAGE_VERSION)
    }
    this.bots = readArray<BotConfig>(await this.orca.storage.get(KEY_BOTS), normalizeBot)
    this.bindings = readArray<Binding>(await this.orca.storage.get(KEY_BINDINGS), normalizeBinding)
    this.runs = readArray<RunRecord>(await this.orca.storage.get(KEY_RUNS), normalizeRun)
    const stats = await this.orca.storage.get(KEY_STATS)
    this.stats = isRecord(stats)
      ? {
          turns: Number(stats.turns ?? 0) || 0,
          errors: Number(stats.errors ?? 0) || 0,
          lastError: typeof stats.lastError === 'string' ? stats.lastError : undefined,
          lastTurnAt: typeof stats.lastTurnAt === 'number' ? stats.lastTurnAt : undefined
        }
      : { turns: 0, errors: 0 }
  }

  private write(key: string, value: unknown): Promise<void> {
    const next = this.writeChain.then(async () => {
      // Orca refuses a storage value that is not plain JSON (`value: Invalid input`), and run
      // records are full of optional fields that are `undefined` rather than missing.
      await this.orca.storage.set(key, jsonSafe(value) as never)
    })
    this.writeChain = next.catch(() => undefined)
    return next
  }

  listBots(): BotConfig[] {
    return this.bots.map((bot) => ({ ...bot }))
  }

  getBot(id: string): BotConfig | null {
    const found = this.bots.find((bot) => bot.id === id)
    return found ? { ...found } : null
  }

  async saveBot(bot: BotConfig, secret?: string): Promise<void> {
    const index = this.bots.findIndex((item) => item.id === bot.id)
    if (index >= 0) this.bots[index] = bot
    else this.bots.push(bot)
    if (secret !== undefined && secret !== '') {
      await this.orca.secrets.set(`${SECRET_PREFIX}${bot.id}`, secret)
    }
    await this.write(KEY_BOTS, this.bots)
  }

  async removeBot(id: string): Promise<void> {
    this.bots = this.bots.filter((bot) => bot.id !== id)
    this.bindings = this.bindings.filter((binding) => binding.botId !== id)
    await this.write(KEY_BOTS, this.bots)
    await this.write(KEY_BINDINGS, this.bindings)
    await this.orca.secrets.delete(`${SECRET_PREFIX}${id}`).catch(() => undefined)
  }

  async secretFor(botId: string): Promise<string | null> {
    return this.orca.secrets.get(`${SECRET_PREFIX}${botId}`)
  }

  async hasSecret(botId: string): Promise<boolean> {
    return (await this.secretFor(botId)) !== null
  }

  getBinding(key: string): Binding | null {
    const found = this.bindings.find((binding) => binding.key === key)
    return found ? { ...found } : null
  }

  listBindings(): Binding[] {
    return this.bindings.map((binding) => ({ ...binding }))
  }

  async upsertBinding(binding: Binding): Promise<void> {
    const index = this.bindings.findIndex((item) => item.key === binding.key)
    if (index >= 0) this.bindings[index] = binding
    else this.bindings.push(binding)
    this.audit?.(`binding + ${binding.key} → ${binding.orcaSessionId.slice(0, 8)}（共 ${this.bindings.length} 条）`)
    await this.write(KEY_BINDINGS, this.bindings)
  }

  async forgetBinding(key: string): Promise<void> {
    const before = this.bindings.length
    this.bindings = this.bindings.filter((binding) => binding.key !== key)
    if (before !== this.bindings.length) {
      this.audit?.(`binding - ${key}（剩 ${this.bindings.length} 条）`)
    }
    await this.write(KEY_BINDINGS, this.bindings)
  }

  listRuns(): RunRecord[] {
    return this.runs.map((run) => ({ ...run }))
  }

  async recordRun(run: RunRecord): Promise<void> {
    this.runs = [run, ...this.runs.filter((item) => item.id !== run.id)].slice(0, MAX_RUNS)
    await this.write(KEY_RUNS, this.runs)
  }

  async updateRun(id: string, patch: Partial<RunRecord>): Promise<RunRecord | null> {
    const index = this.runs.findIndex((run) => run.id === id)
    if (index < 0) return null
    const next = { ...this.runs[index], ...patch }
    this.runs[index] = next
    await this.write(KEY_RUNS, this.runs)
    return next
  }

  /**
   * A run only lives in the worker that started it. After a restart its record would sit at
   * 「running」 forever and offer a stop button for nothing, so settle them at startup.
   */
  async settleStaleRuns(keep: (run: RunRecord) => boolean = () => false, reason = '插件重启，这一轮没有收尾'): Promise<number> {
    let settled = 0
    const now = Date.now()
    this.runs = this.runs.map((run) => {
      if (run.state !== 'queued' && run.state !== 'launching' && run.state !== 'running') return run
      if (keep(run)) return run
      settled += 1
      return { ...run, state: 'stopped', endedAt: now, error: reason }
    })
    if (settled > 0) await this.write(KEY_RUNS, this.runs)
    return settled
  }

  /** Watch lists, keyed by bot id, survive a worker restart so 续报 is not cut short by one. */
  async loadFollow(): Promise<Record<string, unknown[]>> {
    const value = await this.orca.storage.get(KEY_FOLLOW)
    return isRecord(value) ? (value as Record<string, unknown[]>) : {}
  }

  async saveFollow(value: Record<string, unknown[]>): Promise<void> {
    await this.write(KEY_FOLLOW, value)
  }

  async clearRuns(): Promise<void> {
    this.runs = []
    await this.write(KEY_RUNS, this.runs)
  }

  getStats(): BridgeStats {
    return { ...this.stats }
  }

  async bumpStats(patch: Partial<BridgeStats>): Promise<void> {
    this.stats = {
      turns: this.stats.turns + (patch.turns ?? 0),
      errors: this.stats.errors + (patch.errors ?? 0),
      lastError: patch.lastError ?? this.stats.lastError,
      lastTurnAt: patch.lastTurnAt ?? this.stats.lastTurnAt
    }
    await this.write(KEY_STATS, this.stats)
  }
}

function readArray<T>(value: unknown, normalize: (item: Record<string, unknown>) => T | null): T[] {
  if (!Array.isArray(value)) return []
  const out: T[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const parsed = normalize(item)
    if (parsed) out.push(parsed)
  }
  return out
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

export function normalizeBot(raw: Record<string, unknown>): BotConfig | null {
  const id = str(raw.id)
  const appId = str(raw.appId)
  if (!id || !appId) return null
  return {
    id,
    name: str(raw.name, appId),
    appId,
    domain: raw.domain === 'lark' ? 'lark' : 'feishu',
    enabled: raw.enabled !== false,
    workspaceId: nullableStr(raw.workspaceId),
    agent: nullableStr(raw.agent),
    model: nullableStr(raw.model),
    effort: nullableStr(raw.effort),
    groupTrigger: raw.groupTrigger === 'open' ? 'open' : 'mention',
    keywords: stringArray(raw.keywords),
    allowSenders: stringArray(raw.allowSenders),
    allowChats: stringArray(raw.allowChats),
    sessionScope:
      raw.sessionScope === 'chat' ? 'chat' : raw.sessionScope === 'thread' ? 'thread' : 'auto',
    systemPrompt: str(raw.systemPrompt),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now()
  }
}

function normalizeBinding(raw: Record<string, unknown>): Binding | null {
  const key = str(raw.key)
  const orcaSessionId = str(raw.orcaSessionId)
  if (!key || !orcaSessionId) return null
  return {
    botId: str(raw.botId),
    key,
    // Older bindings stored 「私聊 12382c」; the panel now adds the kind itself.
    title: nullableStr(raw.title)?.replace(/^(私聊|群聊|群|话题)\s+/, '') || undefined,
    chatId: str(raw.chatId),
    threadId: nullableStr(raw.threadId) ?? undefined,
    workspaceId: str(raw.workspaceId),
    workspacePath: str(raw.workspacePath),
    agent: str(raw.agent),
    orcaSessionId,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    lastUsedAt: typeof raw.lastUsedAt === 'number' ? raw.lastUsedAt : Date.now(),
    turns: typeof raw.turns === 'number' ? raw.turns : 0
  }
}

/**
 * Old records kept the whole injected prompt. The ledger should read as the person's question,
 * so the protocol preamble and「用户在飞书说：」marker are cut away.
 */
export function cleanQuestion(text: string): string {
  const marker = '用户在飞书说：'
  const index = text.lastIndexOf(marker)
  const tail = index >= 0 ? text.slice(index + marker.length) : text
  return tail.trim().slice(0, 200)
}

function normalizeRun(raw: Record<string, unknown>): RunRecord | null {
  const id = str(raw.id)
  const sessionKey = str(raw.sessionKey)
  if (!id || !sessionKey) return null
  const state = str(raw.state)
  return {
    id,
    botId: str(raw.botId),
    chatId: str(raw.chatId),
    threadId: nullableStr(raw.threadId) ?? undefined,
    messageId: str(raw.messageId),
    sessionKey,
    question: cleanQuestion(str(raw.question)),
    state: (
      ['queued', 'launching', 'running', 'done', 'error', 'timeout', 'stopped'] as const
    ).includes(state as never)
      ? (state as RunRecord['state'])
      : 'done',
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : Date.now(),
    endedAt: typeof raw.endedAt === 'number' ? raw.endedAt : undefined,
    orcaSessionId: nullableStr(raw.orcaSessionId) ?? undefined,
    workspaceName: nullableStr(raw.workspaceName) ?? undefined,
    agent: nullableStr(raw.agent) ?? undefined,
    via: raw.via === 'send' ? 'send' : raw.via === 'launch' ? 'launch' : undefined,
    answerChars: typeof raw.answerChars === 'number' ? raw.answerChars : undefined,
    error: nullableStr(raw.error) ?? undefined
  }
}
