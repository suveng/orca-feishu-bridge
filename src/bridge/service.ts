/**
 * The bridge's control room: bots in, bots out, settings, the log ring, slots and the panel API.
 *
 * The worker's `activate` owns one `BridgeService`; the panel only ever talks to it through
 * `plugin.request`.
 */
import { buildNoticeCard } from '../feishu/card.ts'
import { FeishuApi, FeishuError } from '../feishu/api.ts'
import { OrcaCli } from '../orca/cli.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { boolSetting, clampNumber, parseList } from '../shared/text.ts'
import { jsonSafe } from '../shared/json.ts'
import type {
  AgentOption,
  Binding,
  BotConfig,
  BotDraft,
  BotView,
  BridgeStats,
  FeishuDomain,
  LogLevel,
  LogLine,
  RunRecord,
  Snapshot,
  WorkspaceOption
} from '../shared/types.ts'
import { rm, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BotRuntime, describeError, type BotHost, type BotSettings } from './bot.ts'
import { newBotId, BridgeStore } from './store.ts'
import { TurnRunner } from './turn.ts'

const LOG_CAPACITY = 200
const WORKSPACE_TTL_MS = 15_000
const AGENT_TTL_MS = 60_000
const CHANGE_DEBOUNCE_MS = 250
const MODEL_TTL_MS = 5 * 60_000

type SdkModule = typeof import('@larksuiteoapi/node-sdk')

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Bounds how many turns run at once; the rest wait in their conversation's queue. */
class Slots {
  private active = 0
  private readonly waiting: (() => void)[] = []
  private max: () => number

  constructor(max: () => number) {
    this.max = max
  }

  async acquire(): Promise<() => void> {
    if (this.active < Math.max(1, this.max())) {
      this.active += 1
      return this.release
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active += 1
    return this.release
  }

  private release = (): void => {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiting.shift()
    if (next) next()
  }
}

/**
 * Filled by `npm run build`: the manifest version plus the commit the bundle was built from. A
 * Git install keeps the same version for many commits, so the commit is what tells two builds apart.
 */
const PLUGIN_BUILD = {
  version: typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : 'dev',
  commit: typeof __PLUGIN_COMMIT__ === 'string' ? __PLUGIN_COMMIT__ : 'dev'
}

export class BridgeService implements BotHost {
  readonly store: BridgeStore
  readonly cli: OrcaCli
  readonly turn: TurnRunner
  private readonly orca: OrcaWorkerApi
  private readonly runtimes = new Map<string, BotRuntime>()
  private readonly slots = new Slots(() => this.settings().maxConcurrent)
  private logs: LogLine[] = []
  private cachedSettings: Record<string, string | number | boolean> = {}
  private workspaceCache: { at: number; items: WorkspaceOption[] } | null = null
  private agentCache: { at: number; items: AgentOption[] } | null = null
  private orcaVersion: string | null = null
  private readonly modelCache = new Map<
    string,
    { at: number; value: { agent: string; models: { id: string; name: string }[]; efforts: string[]; error?: string } }
  >()
  private changeTimer: ReturnType<typeof setTimeout> | null = null
  private followState: Record<string, unknown[]> = {}
  private followWriteTimer: ReturnType<typeof setTimeout> | null = null
  private registerController: AbortController | null = null
  private registerUrl: { url: string; domain: FeishuDomain; startedAt: number } | null = null

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.store = new BridgeStore(orca)
    this.store.audit = (message) => this.log('store', message)
    this.cli = new OrcaCli((message) => this.log('cli', message))
    this.turn = new TurnRunner({
      cli: this.cli,
      store: this.store,
      settings: () => this.settings(),
      log: (scope, message) => this.log(scope, message),
      onRunChange: () => this.changed()
    })
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    try {
      await this.store.load()
      this.followState = await this.store.loadFollow().catch(() => ({}))
      // A turn this process never finished can be picked back up when its session is known — but
      // only the newest one per conversation, and only if it still is that conversation's session.
      // Otherwise an old interrupted run would rebind the chat and re-send an answer it already got.
      const resumable = this.resumableRuns()
      const keep = new Set(resumable.map((run) => run.id))
      const settled = await this.store.settleStaleRuns((run) => keep.has(run.id))
      if (settled > 0) this.log('bridge', `已把 ${settled} 条重启前未收尾的回合标记为中断`)
      await this.refreshSettings()
      this.orcaVersion = await this.cli.version()
      await pruneAttachments()
      await this.recoverBindings()
      await this.reconcileBindings()
      this.pruneFollowState()
      // Warm the caches a panel's first snapshot reads, so the panel opens on data, not a spinner.
      await Promise.all([this.agents(), this.workspaces(), this.focusedWorkspace()])
      const bots = this.store.listBots()
      for (const bot of bots) {
        if (!bot.enabled) continue
        await this.startBot(bot)
      }
      this.log('bridge', `已启动，${bots.filter((bot) => bot.enabled).length} 个机器人启用`)
      for (const run of resumable) {
        const runtime = this.runtimes.get(run.botId)
        if (!runtime) continue
        this.log('bridge', `接回重启前的回合 ${run.id}（${run.orcaSessionId?.slice(0, 8)}）`)
        void runtime.resumeRun(run)
      }
      await this.statusBar()
    } finally {
      this.changed()
    }
  }

  private resumableRuns(): RunRecord[] {
    const byKey = new Map<string, RunRecord>()
    for (const run of this.store.listRuns()) {
      const unfinished = run.state === 'running' || run.state === 'launching' || run.state === 'queued'
      const interrupted = run.state === 'stopped' && (run.error ?? '').includes('插件重启')
      if (!unfinished && !interrupted) continue
      if (!run.orcaSessionId) continue
      if (Date.now() - run.startedAt > 30 * 60_000) continue
      const current = byKey.get(run.sessionKey)
      if (!current || run.startedAt > current.startedAt) byKey.set(run.sessionKey, run)
    }
    return [...byKey.values()].filter((run) => {
      const binding = this.store.getBinding(run.sessionKey)
      return !binding || binding.orcaSessionId === run.orcaSessionId
    })
  }

  /**
   * A binding is the only thing that ties a Feishu chat to its Orca chat, so it is rebuilt from the
   * newest run of each conversation when it goes missing (a wiped store, a bad write).
   */
  private async recoverBindings(): Promise<number> {
    const runs = [...this.store.listRuns()].sort((a, b) => b.startedAt - a.startedAt)
    const bound = new Set(this.store.listBindings().map((binding) => binding.key))
    const workspaces = await this.workspaces()
    let recovered = 0
    for (const run of runs) {
      if (bound.has(run.sessionKey) || !run.orcaSessionId) continue
      if (Date.now() - run.startedAt > 24 * 60 * 60_000) continue
      const bot = this.store.getBot(run.botId)
      if (!bot) continue
      const workspace =
        (bot.workspaceId ? workspaces.find((item) => item.id === bot.workspaceId) : null) ??
        workspaces.find((item) => item.kind === 'folder') ??
        workspaces[0] ??
        null
      const turns = runs.filter(
        (item) => item.sessionKey === run.sessionKey && item.orcaSessionId === run.orcaSessionId
      ).length
      await this.store.upsertBinding({
        botId: run.botId,
        key: run.sessionKey,
        chatId: run.chatId,
        threadId: run.threadId,
        workspaceId: workspace?.id ?? '',
        workspacePath: workspace?.path ?? '',
        agent: run.agent ?? bot.agent ?? 'pi',
        orcaSessionId: run.orcaSessionId,
        createdAt: run.startedAt,
        lastUsedAt: run.endedAt ?? run.startedAt,
        turns: Math.max(1, turns)
      })
      bound.add(run.sessionKey)
      recovered += 1
    }
    if (recovered > 0) this.log('bridge', `恢复了 ${recovered} 条会话绑定`)
    return recovered
  }

  /** A watch only makes sense while its session is the one the conversation is bound to. */
  private pruneFollowState(): void {
    let dropped = 0
    for (const [botId, entries] of Object.entries(this.followState)) {
      const kept = (entries as { key?: string; sessionId?: string }[]).filter((entry) => {
        if (!entry?.key || !entry.sessionId) return false
        const binding = this.store.getBinding(entry.key)
        return binding?.orcaSessionId === entry.sessionId
      })
      dropped += (entries as unknown[]).length - kept.length
      this.followState[botId] = kept as unknown[]
    }
    if (dropped > 0) {
      this.log('follow', `丢弃 ${dropped} 条已过期的续报关注`)
      void this.store.saveFollow(this.followState).catch(() => undefined)
    }
  }

  /**
   * The binding follows the newest turn of a conversation. A resumed or interrupted run can be
   * older than what the person is using now, so this runs once at startup to put it right.
   */
  private async reconcileBindings(): Promise<void> {
    const runs = this.store.listRuns()
    for (const binding of this.store.listBindings()) {
      if (!binding.orcaSessionId) continue
      const candidates = runs
        .filter((run) => run.sessionKey === binding.key && run.orcaSessionId)
        .sort((a, b) => b.startedAt - a.startedAt)
      const newest = candidates[0]
      if (!newest?.orcaSessionId || newest.orcaSessionId === binding.orcaSessionId) continue
      const turns = candidates.filter((run) => run.orcaSessionId === newest.orcaSessionId).length
      await this.store.upsertBinding({
        ...binding,
        orcaSessionId: newest.orcaSessionId,
        turns: Math.max(1, turns),
        lastUsedAt: newest.endedAt ?? newest.startedAt
      })
      this.log('bridge', `会话绑定跟到最新一轮：${newest.orcaSessionId.slice(0, 8)}`)
    }
  }

  async shutdown(): Promise<void> {
    this.registerController?.abort()
    this.registerController = null
    this.registerUrl = null
    this.turn.stopAll()
    for (const runtime of this.runtimes.values()) {
      // A reload must not forget which chats are still being followed.
      await runtime.stop(true).catch(() => undefined)
    }
    this.runtimes.clear()
  }

  private async startBot(bot: BotConfig): Promise<void> {
    await this.stopBot(bot.id)
    if (!bot.enabled) return
    const secret = await this.store.secretFor(bot.id)
    if (!secret) {
      this.log('bot', `${bot.name}: 缺少 App Secret，未连接`, 'warn')
      return
    }
    const api = new FeishuApi({ appId: bot.appId, appSecret: secret, domain: bot.domain })
    const runtime = new BotRuntime(bot, this, api, secret)
    this.runtimes.set(bot.id, runtime)
    const restored = runtime.resumeFollow(this.followState[bot.id] ?? [])
    if (restored > 0) this.log('follow', `${bot.name}: 恢复 ${restored} 条续报关注`)
    try {
      await runtime.start()
    } catch (error) {
      this.log('bot', `${bot.name}: 启动失败 ${errText(error)}`, 'error')
    }
    this.changed()
  }

  private async stopBot(id: string): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    this.runtimes.delete(id)
    await runtime.stop().catch(() => undefined)
    this.changed()
  }

  runtimeFor(id: string): BotRuntime | null {
    return this.runtimes.get(id) ?? null
  }

  // ---------------------------------------------------------------- BotHost

  settings(): BotSettings {
    const raw = this.cachedSettings
    return {
      defaultAgent: typeof raw.defaultAgent === 'string' && raw.defaultAgent ? raw.defaultAgent : 'codex',
      cardStreaming: boolSetting(raw.cardStreaming, true),
      pollIntervalMs: clampNumber(raw.pollIntervalMs, 1500, 800, 6000),
      turnTimeoutSec: clampNumber(raw.turnTimeoutSec, 1800, 60, 7200),
      slowCallMs: clampNumber(raw.slowCallMs, 3000, 500, 60_000),
      maxConcurrent: clampNumber(raw.maxConcurrent, 3, 1, 12),
      debugLog: boolSetting(raw.debugLog, false),
      notifyNeedsInput: boolSetting(raw.notifyNeedsInput, true),
      followUpMinutes: clampNumber(raw.followUpMinutes, 10, 0, 120),
      preamble: raw.preamble === 'compact' || raw.preamble === 'full' ? raw.preamble : 'off'
    }
  }

  async refreshSettings(): Promise<void> {
    try {
      const values = await this.orca.settings.get()
      const next: Record<string, string | number | boolean> = {}
      for (const [key, value] of Object.entries(values)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          next[key] = value
        }
      }
      this.cachedSettings = next
    } catch (error) {
      this.log('bridge', `读取设置失败 ${errText(error)}`, 'warn')
    }
  }

  log(scope: string, message: string, level: LogLevel = 'info'): void {
    const line: LogLine = { at: Date.now(), level, scope, message }
    this.logs = [line, ...this.logs].slice(0, LOG_CAPACITY)
    try {
      this.orca.log(`[${scope}] ${message}`)
    } catch {
      /* logging must never throw */
    }
    this.changed()
  }

  changed(): void {
    if (this.changeTimer) return
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null
      this.orca.panels.post('bridge.changed', { at: Date.now() })
      void this.statusBar()
    }, CHANGE_DEBOUNCE_MS)
    this.changeTimer.unref?.()
  }

  private async statusBar(): Promise<void> {
    const bots = this.store.listBots().filter((bot) => bot.enabled)
    const connected = bots.filter((bot) => this.runtimes.get(bot.id)?.getStatus().state === 'connected')
    const busy = [...this.runtimes.values()].filter((runtime) => runtime.isBusy()).length
    const text = bots.length === 0 ? 'Feishu' : `Feishu ${connected.length}/${bots.length}${busy ? ` · ${busy}` : ''}`
    const tone = bots.length === 0 ? 'neutral' : connected.length === bots.length ? 'success' : 'warning'
    try {
      await this.orca.host.call('statusBar.update', { id: 'feishu-status', text, tone, tooltip: tooltipFor(bots.length, connected.length, busy) })
    } catch {
      /* older Orca without the item, or the item is not there yet */
    }
  }

  async workspaces(): Promise<WorkspaceOption[]> {
    const now = Date.now()
    if (this.workspaceCache && now - this.workspaceCache.at < WORKSPACE_TTL_MS) return this.workspaceCache.items
    try {
      const answer = await this.orca.host.call('workspace.list', {})
      const items: WorkspaceOption[] = answer.workspaces
        .filter((workspace) => !workspace.path.includes('/.orca/bots/'))
        .map((workspace) => ({
          id: workspace.id,
          name: workspace.name || workspace.path.split('/').filter(Boolean).pop() || workspace.id,
          path: workspace.path,
          branch: workspace.branch,
          kind: workspace.kind,
          hostId: workspace.hostId ?? null
        }))
      this.workspaceCache = { at: now, items }
      return items
    } catch (error) {
      this.log('bridge', `读取工作区失败 ${errText(error)}`, 'warn')
      return this.workspaceCache?.items ?? []
    }
  }

  /** What Orca calls the focused workspace; the panel points at 「this project」. */
  async focusedWorkspace(): Promise<{ id: string; name: string; path: string; remote: boolean } | null> {
    try {
      const context = await this.orca.host.call('workspace.readContext', {})
      if (!context?.workspaceId) return null
      const known = (await this.workspaces()).find((item) => item.id === context.workspaceId)
      const remote = known ? known.hostId !== null && known.hostId !== 'local' : false
      return {
        id: context.workspaceId,
        name: known?.name ?? context.displayName,
        path: known?.path ?? '',
        remote
      }
    } catch {
      return null
    }
  }

  async agents(): Promise<AgentOption[]> {
    const now = Date.now()
    if (this.agentCache && now - this.agentCache.at < AGENT_TTL_MS) return this.agentCache.items
    const listed = await this.cli.listInstalledAgents().catch(() => [])
    const items = listed.map((agent) => ({ id: agent.id, name: agent.name || agent.id }))
    this.agentCache = { at: now, items }
    return items
  }

  async notify(title: string, body: string): Promise<void> {
    try {
      await this.orca.host.call('notifications.show', { title, body })
    } catch {
      /* notifications are best effort */
    }
  }

  /**
   * What `orca agent models` lists for the agent a bot would launch, using the workspace it would
   * launch in. Cached briefly: the panel asks on every form open and on each picker change.
   */
  async listModels(input: { agent?: string; workspaceId?: string }): Promise<{
    agent: string
    models: { id: string; name: string }[]
    efforts: string[]
    error?: string
  }> {
    const probe: BotConfig = {
      id: 'probe',
      name: 'probe',
      appId: 'probe',
      domain: 'feishu',
      enabled: false,
      workspaceId: input.workspaceId ?? null,
      agent: input.agent ?? null,
      model: null,
      effort: null,
      groupTrigger: 'mention',
      keywords: [],
      allowSenders: [],
      allowChats: [],
      sessionScope: 'auto',
      systemPrompt: '',
      createdAt: 0
    }
    const agent = await this.resolveAgent(probe)
    const workspace = await this.pickWorkspace(input.workspaceId)
    const key = `${agent}|${workspace?.path ?? ''}`
    const cached = this.modelCache.get(key)
    if (cached && Date.now() - cached.at < MODEL_TTL_MS) return cached.value
    let models: { id: string; name: string }[] = []
    let error: string | undefined
    try {
      models = (await this.cli.listModels(agent, workspace?.path ?? null)).map((model) => ({
        id: model.id,
        name: model.name ?? model.id
      }))
    } catch (caught) {
      error = errText(caught)
    }
    const value = { agent, models, efforts: effortsFor(agent), ...(error ? { error } : {}) }
    this.modelCache.set(key, { at: Date.now(), value })
    return value
  }

  private async pickWorkspace(workspaceId?: string): Promise<WorkspaceOption | null> {
    const workspaces = (await this.workspaces()).filter(
      (item) => item.hostId === null || item.hostId === 'local'
    )
    if (workspaceId) {
      const chosen = workspaces.find((item) => item.id === workspaceId)
      if (chosen) return chosen
    }
    const focused = await this.focusedWorkspace()
    const focusedWorkspace =
      focused && !focused.remote ? workspaces.find((item) => item.id === focused.id) ?? null : null
    return focusedWorkspace ?? workspaces.find((item) => item.kind === 'folder') ?? workspaces[0] ?? null
  }

  acquireSlot(): Promise<() => void> {
    return this.slots.acquire()
  }

  /** A bot's watch list changed; keep it in storage so a worker restart resumes it. */
  followChanged(botId: string, entries: unknown[]): void {
    this.followState = { ...this.followState, [botId]: jsonSafe(entries) }
    if (this.followWriteTimer) return
    this.followWriteTimer = setTimeout(() => {
      this.followWriteTimer = null
      void this.store.saveFollow(this.followState).catch(() => undefined)
    }, 500)
    this.followWriteTimer.unref?.()
  }

  /**
   * Which agent a bot without its own choice should launch: the plugin setting when filled in,
   * otherwise whichever agent Orca itself starts by default on this machine.
   */
  async resolveAgent(bot: BotConfig): Promise<string> {
    if (bot.agent) return bot.agent
    const configured = this.settings().defaultAgent
    if (configured) return configured
    const installed = await this.cli.listInstalledAgents().catch(() => [])
    return installed.find((agent) => agent.isDefault)?.id ?? installed[0]?.id ?? 'codex'
  }

  // ---------------------------------------------------------------- panel API

  async snapshot(): Promise<Snapshot> {
    const [workspaces, agents, focusedWorkspace] = await Promise.all([
      this.workspaces(),
      this.agents(),
      this.focusedWorkspace()
    ])
    const bots: BotView[] = []
    for (const bot of this.store.listBots()) {
      const runtime = this.runtimes.get(bot.id)
      const identity = runtime?.getIdentity()
      bots.push({
        ...bot,
        secretSet: await this.store.hasSecret(bot.id),
        status: runtime?.getStatus() ?? { state: 'off', since: 0 },
        botName: identity?.name ?? null,
        botOpenId: identity?.openId ?? null
      })
    }
    return {
      bots,
      bindings: this.store.listBindings(),
      runs: this.store.listRuns(),
      logs: this.logs.slice(0, LOG_CAPACITY),
      stats: this.store.getStats(),
      workspaces,
      agents,
      settings: { ...this.settings() },
      orcaVersion: this.orcaVersion,
      pluginVersion: PLUGIN_BUILD.version,
      pluginCommit: PLUGIN_BUILD.commit,
      focusedWorkspace,
      register: this.registerUrl
    }
  }

  async saveBotDraft(draft: BotDraft): Promise<{ ok: boolean; id?: string; error?: string }> {
    try {
      const existing = draft.id ? this.store.getBot(draft.id) : null
      const secret = draft.appSecret?.trim()
      if (!existing && !secret) return { ok: false, error: '新建机器人需要 App Secret' }
      const id = existing?.id ?? newBotId()
      const bot: BotConfig = {
        id,
        name: draft.name.trim() || draft.appId.trim(),
        appId: draft.appId.trim(),
        domain: draft.domain,
        enabled: draft.enabled,
        workspaceId: draft.workspaceId,
        agent: draft.agent?.trim() || null,
        model: draft.model?.trim() || null,
        effort: draft.effort?.trim() || null,
        groupTrigger: draft.groupTrigger,
        keywords: parseList(draft.keywords),
        allowSenders: parseList(draft.allowSenders),
        allowChats: parseList(draft.allowChats),
        sessionScope: draft.sessionScope,
        systemPrompt: draft.systemPrompt,
        createdAt: existing?.createdAt ?? Date.now()
      }
      if (!bot.appId) return { ok: false, error: 'App ID 不能为空' }
      await this.store.saveBot(bot, secret || undefined)
      if (bot.enabled) await this.startBot(bot)
      else await this.stopBot(bot.id)
      this.log('bridge', `${existing ? '更新' : '新增'}机器人 ${bot.name}（${bot.appId}）`)
      return { ok: true, id }
    } catch (error) {
      return { ok: false, error: errText(error) }
    }
  }

  async removeBot(id: string): Promise<{ ok: boolean; error?: string }> {
    await this.stopBot(id)
    await this.store.removeBot(id)
    this.log('bridge', `已删除机器人 ${id}`)
    return { ok: true }
  }

  async setBotEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    const bot = this.store.getBot(id)
    if (!bot) return { ok: false, error: '机器人不存在' }
    const next = { ...bot, enabled }
    await this.store.saveBot(next)
    if (enabled) await this.startBot(next)
    else await this.stopBot(id)
    this.changed()
    return { ok: true }
  }

  async testBot(id: string): Promise<{ ok: boolean; detail: string }> {
    const bot = this.store.getBot(id)
    if (!bot) return { ok: false, detail: '机器人不存在' }
    const secret = await this.store.secretFor(id)
    if (!secret) return { ok: false, detail: '还没有保存 App Secret' }
    const api = new FeishuApi({ appId: bot.appId, appSecret: secret, domain: bot.domain })
    try {
      const info = await api.botInfo()
      return { ok: true, detail: info.name ? `已连通：${info.name}` : '已连通' }
    } catch (error) {
      return { ok: false, detail: error instanceof FeishuError ? error.message : errText(error) }
    }
  }

  async reconnectAll(): Promise<{ ok: boolean; restarted: number }> {
    let restarted = 0
    for (const bot of this.store.listBots()) {
      if (!bot.enabled) continue
      await this.startBot(bot)
      restarted += 1
    }
    return { ok: true, restarted }
  }

  stopAllTurns(): number {
    return this.turn.stopAll()
  }

  async forgetBinding(key: string): Promise<{ ok: boolean }> {
    await this.store.forgetBinding(key)
    this.changed()
    return { ok: true }
  }

  stopRun(runId: string): { ok: boolean; error?: string } {
    return this.turn.stop(runId) ? { ok: true } : { ok: false, error: '这一轮已经结束' }
  }

  async clearRuns(): Promise<{ ok: boolean }> {
    await this.store.clearRuns()
    this.changed()
    return { ok: true }
  }

  clearLogs(): { ok: boolean } {
    this.logs = []
    this.changed()
    return { ok: true }
  }

  // ---------------------------------------------------------------- Feishu app registration

  /**
   * Feishu's app-creation flow: the URL is opened in a browser (or scanned), the person confirms,
   * and the SDK returns the new app's credentials. The bot is added and started automatically.
   */
  async startRegister(input: { name?: string; domain: FeishuDomain }): Promise<{ ok: boolean; url?: string; error?: string }> {
    if (this.registerController) this.registerController.abort()
    const controller = new AbortController()
    this.registerController = controller
    let sdk: SdkModule
    try {
      sdk = (await import('@larksuiteoapi/node-sdk')) as SdkModule
    } catch (error) {
      return { ok: false, error: `无法加载飞书 SDK：${errText(error)}` }
    }

    const urlPromise = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('等待授权链接超时')), 30_000)
      timeout.unref?.()
      const accountDomain = input.domain === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn'
      void sdk
        .registerApp({
          domain: accountDomain,
          larkDomain: 'accounts.larksuite.com',
          source: 'orca-feishu-bridge',
          signal: controller.signal,
          appPreset: {
            name: input.name?.trim() || 'Orca Bridge ({user})',
            desc: '把飞书消息接进 Orca 的 Coding Agent'
          },
          addons: {
            scopes: {
              tenant: [
                'im:message',
                'im:chat:read',
                'im:message.p2p_msg:readonly',
                'im:message.group_at_msg:readonly',
                'im:message:send_as_bot',
                'im:resource',
                'cardkit:card:write',
                'contact:user.base:readonly',
                'im:message.reactions:write_only'
              ]
            },
            events: { items: { tenant: ['im.message.receive_v1'] } },
            callbacks: { items: ['card.action.trigger'] }
          },
          onQRCodeReady: ({ url }) => {
            clearTimeout(timeout)
            this.registerUrl = { url, domain: input.domain, startedAt: Date.now() }
            this.orca.panels.post('bot.register.update', jsonSafe({ status: 'waiting', url }))
            this.changed()
            resolve(url)
          }
        })
        .then(async (result) => {
          clearTimeout(timeout)
          const domain: FeishuDomain = result.user_info?.tenant_brand === 'lark' ? 'lark' : input.domain
          const focused = await this.focusedWorkspace().catch(() => null)
          const bot: BotConfig = {
            id: newBotId(),
            name: input.name?.trim() || `Feishu ${result.client_id.slice(-4)}`,
            appId: result.client_id,
            domain,
            enabled: true,
            workspaceId: focused?.id ?? null,
            agent: null,
            model: null,
            effort: null,
            groupTrigger: 'mention',
            keywords: [],
            allowSenders: result.user_info?.open_id ? [result.user_info.open_id] : [],
            allowChats: [],
            sessionScope: 'auto',
            systemPrompt: '',
            createdAt: Date.now()
          }
          await this.store.saveBot(bot, result.client_secret)
          this.registerUrl = null
          this.registerController = null
          this.orca.panels.post(
            'bot.register.update',
            jsonSafe({ status: 'success', message: `已添加 ${bot.name}（${bot.appId}）` })
          )
          this.log('bridge', `扫码创建成功：${bot.name}（${bot.appId}）`)
          await this.startBot(bot)
        })
        .catch((error: unknown) => {
          clearTimeout(timeout)
          this.registerUrl = null
          this.registerController = null
          const message = controller.signal.aborted ? '已取消' : errText(error)
          this.orca.panels.post('bot.register.update', jsonSafe({ status: 'error', message }))
          this.log('bridge', `扫码创建失败：${message}`, 'warn')
          reject(error)
        })
    })

    try {
      const url = await urlPromise
      return { ok: true, url }
    } catch (error) {
      return { ok: false, error: errText(error) }
    }
  }

  cancelRegister(): { ok: boolean } {
    this.registerController?.abort()
    this.registerController = null
    this.registerUrl = null
    this.changed()
    return { ok: true }
  }

  // ---------------------------------------------------------------- Orca events

  /**
   * An agent that needs a person is worth a Feishu message: the card names the workspace and says
   * to answer in Orca. A plugin cannot press an agent's approval prompt for it.
   */
  async handleAgentStatus(payload: {
    sessionId?: string
    state?: string
    workspaceId?: string | null
    title?: string
  }): Promise<void> {
    const state = payload.state
    if (state !== 'blocked' && state !== 'waiting') return
    if (!this.settings().notifyNeedsInput) return
    const sessionId = payload.sessionId
    if (!sessionId) return
    const binding = this.store.listBindings().find((item) => item.orcaSessionId === sessionId)
    if (!binding) return
    const runtime = this.runtimes.get(binding.botId)
    if (!runtime) return
    const card = buildNoticeCard({
      title: 'Orca · 需要你确认',
      body: `会话 \`${sessionId}\` 在等你处理（${state === 'blocked' ? 'blocked' : 'waiting'}）。\n工作区：**${binding.workspacePath}**\n请到 Orca 里回答它的确认提示；飞书这边无法替你点。`,
      tone: 'orange'
    })
    await runtime.sendNotice(binding.chatId, card).catch((error: unknown) => {
      this.log('bridge', `发送确认提醒失败 ${errText(error)}`, 'warn')
    })
    await this.notify('Orca 需要你确认', `会话 ${sessionId} 在等你处理`)
  }

  /** Quick look for the command palette: one line per bot. */
  describe(): string {
    const bots = this.store.listBots()
    if (bots.length === 0) return 'Feishu Bridge：还没有机器人。打开 Feishu 面板添加。'
    const lines = bots.map((bot) => {
      const runtime = this.runtimes.get(bot.id)
      const status = runtime?.getStatus()
      const state = status ? status.state : bot.enabled ? 'off' : 'disabled'
      return `${bot.name}（${bot.appId}）：${state}`
    })
    return [`Feishu Bridge：${this.turn.runningIds().length} 个回合进行中`, ...lines].join('\n')
  }

}

/** Reasoning efforts `orca agent launch --effort` accepts, per agent family. */
function effortsFor(agent: string): string[] {
  if (agent === 'pi' || agent === 'dsh' || agent === 'codex') {
    return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  }
  return []
}

function tooltipFor(total: number, connected: number, busy: number): string {
  if (total === 0) return 'Feishu Agent Bridge：还没有机器人'
  const parts = [`${connected}/${total} 个机器人已连接`]
  if (busy) parts.push(`${busy} 个回合进行中`)
  return parts.join(' · ')
}

/** Downloaded Feishu attachments live under the temp dir; keep a few days, then drop them. */
async function pruneAttachments(maxAgeMs = 3 * 24 * 60 * 60 * 1000): Promise<void> {
  const root = path.join(os.tmpdir(), 'orca-feishu-bridge')
  let bots: string[]
  try {
    bots = await readdir(root)
  } catch {
    return
  }
  const cutoff = Date.now() - maxAgeMs
  for (const botId of bots) {
    const botDir = path.join(root, botId)
    let conversations: string[]
    try {
      conversations = await readdir(botDir)
    } catch {
      continue
    }
    for (const conversation of conversations) {
      const dir = path.join(botDir, conversation)
      const info = await stat(dir).catch(() => null)
      if (info && info.mtimeMs < cutoff) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
}
