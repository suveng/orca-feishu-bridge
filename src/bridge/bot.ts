/**
 * One Feishu app: its WebSocket long connection, its API client and the queue of turns.
 *
 * A bot is a plain object in storage plus a secret in Orca's secret store; `BotRuntime` is the
 * live part and is created only for enabled bots that have a secret.
 */
import os from 'node:os'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { FeishuApi, FeishuError, type FeishuTarget } from '../feishu/api.ts'
import { buildHelpCard, buildNoticeCard } from '../feishu/card.ts'
import { describeInboundEvent, extractTextFromContent, parseInboundMessage } from '../feishu/parse.ts'
import type { OrcaCli } from '../orca/cli.ts'
import { buildRunCard, runFooter } from '../feishu/card.ts'
import { CardSession } from '../feishu/card-session.ts'
import { clipMiddleBytes, formatDuration, oneLine, sleep, CARD_BODY_MAX_BYTES } from '../shared/text.ts'
import type { BotConfig, BotStatus, InboundMessage, RunRecord, WorkspaceOption } from '../shared/types.ts'
import {
  answerSinceLastPrompt,
  buildPrompt,
  summarizeWorkers,
  chatAllowed,
  finalAnswer,
  groupTrigger,
  parseCommand,
  senderAllowed,
  sessionKey,
  turnAnswer,
  type AttachmentPath
} from './rules.ts'
import { SessionFollower } from './follow.ts'
import { outboundNote, resolveOutbound, sendOutbound } from './files.ts'
import type { BridgeStore } from './store.ts'
import type { TurnRunner, TurnSettings } from './turn.ts'

const MAX_ATTACHMENTS = 4
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const BACKLOG_GRACE_MS = 5000
const DEDUPE_CAPACITY = 800
const NOTICE_TTL_MS = 10 * 60 * 1000
/** Poll cadence for a chat the agent may still be writing into after its turn ended. */
const WATCH_INTERVAL_MS = 4000
/** A watcher with no new output for this long is dropped. */
const WATCH_IDLE_MS = 4 * 60 * 1000


export type BotSettings = TurnSettings & {
  /** Read by the service's slot limiter; the bot never reads it directly. */
  maxConcurrent: number
  /** How long an out-of-turn follow-up keeps being forwarded to Feishu; 0 turns it off. */
  followUpMinutes: number
  preamble: 'off' | 'compact' | 'full'
  defaultAgent: string
  debugLog: boolean
  notifyNeedsInput: boolean
}

export type BotHost = {
  store: BridgeStore
  cli: OrcaCli
  turn: TurnRunner
  settings: () => BotSettings
  log: (scope: string, message: string, level?: 'info' | 'warn' | 'error') => void
  workspaces: () => Promise<WorkspaceOption[]>
  followChanged: (botId: string, entries: unknown[]) => void
  focusedWorkspace: () => Promise<{ id: string; name: string; path: string; remote: boolean } | null>
  resolveAgent: (bot: BotConfig) => Promise<string>
  changed: () => void
  notify: (title: string, body: string) => Promise<void>
  acquireSlot: () => Promise<() => void>
}

type SdkModule = typeof import('@larksuiteoapi/node-sdk')

/** The SDK's own logger can print a request body that carries the App Secret; keep it silent. */
const quietLogger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined
}

export class BotRuntime {
  /** Replaced in place when a `/agent` or `/workspace` command changes the config. */
  bot: BotConfig
  private readonly host: BotHost
  private readonly api: FeishuApi
  private readonly secret: string
  private sdk: SdkModule | null = null
  private ws: import('@larksuiteoapi/node-sdk').WSClient | null = null
  private status: BotStatus = { state: 'off', since: Date.now() }
  private botName: string | null = null
  private botOpenId: string | null = null
  private stopping = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private readonly seen = new Set<string>()
  private readonly notices = new Map<string, number>()
  private readonly activeRuns = new Map<string, string>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly chatModes = new Map<string, { mode: 'group' | 'topic'; at: number; name: string | null }>()
  private readonly follower: SessionFollower
  private watchTimer: ReturnType<typeof setInterval> | null = null
  private readonly userNames = new Map<string, { name: string | null; at: number }>()
  private starting: Promise<void> | null = null

  constructor(bot: BotConfig, host: BotHost, api: FeishuApi, secret: string) {
    this.bot = bot
    this.host = host
    this.api = api
    this.secret = secret
    this.follower = new SessionFollower({
      // Same window as the turn reads, so a shift in the transcript cannot look like new text.
      read: (sessionId) => host.cli.readSession(sessionId, 40),
      deliver: async (entry, text) => {
        // Files the agent points at in a follow-up belong in this chat too (workspace + temp dir only).
        const roots = [this.host.store.getBinding(entry.key)?.workspacePath ?? '', os.tmpdir()]
        const files = await resolveOutbound(text, roots).catch(() => [])
        await this.api
          .sendCard(
            entry.target,
            buildNoticeCard({
              title: 'Orca · 续报',
              body: `${clipMiddleBytes(text, CARD_BODY_MAX_BYTES)}${files.length > 0 ? `\n\n<font color='grey'>${outboundNote(files.length)}</font>` : ''}`,
              tone: 'blue'
            })
          )
          .catch(() => undefined)
        if (files.length > 0) await sendOutbound(this.api, entry.target, files, (message) => host.log('follow', message))
        host.log('follow', `${bot.name}: 续报 ${text.length} 字 → ${entry.key}`)
      },
      idleMs: WATCH_IDLE_MS,
      maxMs: () => Math.max(1, host.settings().followUpMinutes) * 60_000,
      hardMaxMs: () => Math.max(1, host.settings().followUpMinutes) * 3 * 60_000,
      listRuns: () => host.cli.listRuns(),
      log: (message) => host.log('follow', message),
      readWorkers: async (runIds) => {
        const lists = await Promise.all(runIds.slice(-3).map((id) => host.cli.listWorkers(id).catch(() => [])))
        const flat = lists.flat()
        return flat.length > 0 ? summarizeWorkers(flat) : null
      },
      giveUp: async (entry, minutes) => {
        await this.api
          .sendCard(
            entry.target,
            buildNoticeCard({
              title: 'Orca · 停止续报',
              body: `Worker 已经 ${minutes} 分钟没有任何状态变化，先停止跟踪。Orca 里的回合不受影响，结果可以在会话里看。`,
              tone: 'grey'
            })
          )
          .catch(() => undefined)
        host.log('follow', `${bot.name}: Worker 长时间无变化，停止续报 → ${entry.key}`)
      },
      deliverWorkers: async (entry, counts) => {
        await this.api
          .sendCard(
            entry.target,
            buildNoticeCard({
              title: `Orca · Worker ${counts.running > 0 ? '进行中' : '已结束'}`,
              body: `共 ${counts.total} 个：${counts.running} 运行 · ${counts.done} 完成${
                counts.failed ? ` · ${counts.failed} 失败` : ''
              }`,
              tone: counts.failed ? 'orange' : counts.running > 0 ? 'blue' : 'green'
            })
          )
          .catch(() => undefined)
        host.log('follow', `${bot.name}: worker ${counts.running}/${counts.total} 运行 → ${entry.key}`)
      },
      onChange: () => {
        host.followChanged(bot.id, this.follower.snapshot())
        this.stopWatchTimerIfIdle()
        if (this.follower.size > 0) this.ensureWatchTimer()
      }
    })
  }

  getStatus(): BotStatus {
    return { ...this.status }
  }

  /**
   * A worker restart in the middle of a turn used to leave the Feishu card at「处理中」forever
   * and the answer only in Orca. Resume instead: keep reading the session, then deliver the
   * final card and write the binding as a normal turn would.
   */
  async resumeRun(run: RunRecord): Promise<void> {
    const sessionId = run.orcaSessionId
    if (!sessionId) return
    const target: FeishuTarget = run.threadId
      ? { replyToMessageId: run.messageId }
      : { chatId: run.chatId }
    const startedAt = run.startedAt
    const settings = this.host.settings()
    const card = new CardSession({
      api: this.api,
      target,
      log: (message) => this.host.log('resume', message)
    })
    let answer = ''
    const runningCard = (body: string, progress: string): Record<string, unknown> =>
      buildRunCard({
        status: 'running',
        body,
        progress,
        runId: run.id,
        streaming: settings.cardStreaming
      })
    try {
      await card.open(runningCard('', '插件重启过，正在接回这一轮…'), '插件重启过，正在接回这一轮…')
      const deadline = Date.now() + settings.turnTimeoutSec * 1000
      while (Date.now() < deadline) {
        try {
          const read = await this.host.cli.readSession(sessionId, 40)
          const fresh = answerSinceLastPrompt(read.entries)
          if (fresh) answer = fresh
          if (read.state === 'done' && answer) break
          if (read.state === 'blocked' || read.state === 'waiting') break
          await card.update(
            runningCard(answer, `已用 ${formatDuration(Date.now() - startedAt)} · 接回中`)
          )
        } catch {
          // keep trying until the deadline; a restart mid-turn is already an odd state
        }
        await sleep(settings.pollIntervalMs)
      }
      const endedAt = Date.now()
      const body = answer.trim() || '（接回时这一轮已经结束，Orca 里没有新的文字）'
      await card.close(
        buildRunCard({
          status: 'done',
          body,
          footer: runFooter({
            workspaceName: run.workspaceName,
            agent: run.agent,
            startedAt,
            endedAt,
            sessionId
          }),
          streaming: false
        }),
        body.slice(0, 400)
      )
      const existing = this.host.store.getBinding(run.sessionKey)
      await this.host.store.upsertBinding({
        botId: run.botId,
        key: run.sessionKey,
        title: existing?.title,
        chatId: run.chatId,
        threadId: run.threadId,
        workspaceId: existing?.workspaceId ?? '',
        workspacePath: existing?.workspacePath ?? '',
        agent: run.agent ?? existing?.agent ?? 'pi',
        orcaSessionId: sessionId,
        createdAt: existing?.createdAt ?? startedAt,
        lastUsedAt: endedAt,
        turns: (existing?.turns ?? 0) + 1
      })
      await this.host.store.updateRun(run.id, {
        state: 'done',
        endedAt,
        answerChars: answer.length,
        error: undefined
      })
      this.host.log('resume', `${this.bot.name}: 接回 ${run.id} 并发出收尾卡片`)
      const finalRead = await this.host.cli.readSession(sessionId, 40).catch(() => null)
      const baseline = finalRead ? finalAnswer(finalRead.entries) : answer
      this.watchSession(run.sessionKey, sessionId, baseline, target)
    } catch (error) {
      this.host.log('resume', `${this.bot.name}: 接回失败 ${describeError(error)}`)
    }
  }

  /** Picks up watches persisted before the last worker restart. */
  resumeFollow(entries: unknown[]): number {
    const list = (entries as Parameters<SessionFollower['restore']>[0]) ?? []
    const restored = this.follower.restore(list)
    if (restored > 0) this.ensureWatchTimer()
    return restored
  }

  getIdentity(): { name: string | null; openId: string | null } {
    return { name: this.botName, openId: this.botOpenId }
  }

  /** Pushes a card into a chat this bot is in (used for Orca-side status changes). */
  async sendNotice(chatId: string, card: Record<string, unknown>): Promise<void> {
    await this.api.sendCard({ chatId }, card)
  }

  isBusy(): boolean {
    return this.activeRuns.size > 0
  }

  private setStatus(state: BotStatus['state'], detail?: string): void {
    this.status = {
      state,
      detail,
      since: Date.now(),
      readyAt: state === 'connected' ? Date.now() : this.status.readyAt
    }
    this.host.changed()
  }

  /** Probes the credentials before the socket starts, so a bad secret fails fast and visibly. */
  async probe(): Promise<{ ok: boolean; detail: string }> {
    try {
      const info = await this.api.botInfo()
      this.botName = info.name
      this.botOpenId = info.openId
      return { ok: true, detail: info.name ? `已连通：${info.name}` : '已连通' }
    } catch (error) {
      return { ok: false, detail: describeError(error) }
    }
  }

  async start(): Promise<void> {
    if (this.starting) return this.starting
    this.stopping = false
    this.starting = this.doStart().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async doStart(): Promise<void> {
    this.setStatus('connecting')
    const probe = await this.probe()
    if (!probe.ok) {
      this.setStatus('failed', probe.detail)
      this.host.log('bot', `${this.bot.name}: 连接失败 ${probe.detail}`)
      return
    }
    try {
      this.sdk = (await import('@larksuiteoapi/node-sdk')) as SdkModule
    } catch (error) {
      this.setStatus('failed', `无法加载飞书 SDK：${describeError(error)}`)
      return
    }

    const dispatcher = new this.sdk.EventDispatcher({
      loggerLevel: this.sdk.LoggerLevel.error,
      logger: quietLogger
    }).register({
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleRawMessage(data).catch((error: unknown) => {
          this.host.log('bot', `${this.bot.name}: 处理消息失败 ${describeError(error)}`)
        })
        return undefined
      },
      'card.action.trigger': async (data: unknown) => this.handleCardAction(data)
    })

    const domain = this.bot.domain === 'lark' ? this.sdk.Domain.Lark : this.sdk.Domain.Feishu
    this.ws = new this.sdk.WSClient({
      appId: this.bot.appId,
      appSecret: this.secret,
      domain,
      loggerLevel: this.sdk.LoggerLevel.error,
      logger: quietLogger,
      handshakeTimeoutMs: 30_000,
      wsConfig: { pingTimeout: 120 },
      onReady: () => {
        this.setStatus('connected')
        this.host.log('bot', `${this.bot.name}: 长连接就绪`)
      },
      onReconnecting: () => this.setStatus('reconnecting'),
      onReconnected: () => {
        this.setStatus('connected')
        this.host.log('bot', `${this.bot.name}: 长连接已重连`)
      },
      onError: (error: Error) => {
        this.setStatus('failed', describeError(error))
        this.host.log('bot', `${this.bot.name}: 长连接失败 ${describeError(error)}`)
        this.scheduleRestart()
      }
    })

    try {
      this.ws.start({ eventDispatcher: dispatcher })
    } catch (error) {
      this.setStatus('failed', describeError(error))
      this.host.log('bot', `${this.bot.name}: 无法建立长连接 ${describeError(error)}`, 'error')
      this.scheduleRestart()
    }
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopping) return
      this.host.log('bot', `${this.bot.name}: 重新建连`)
      void this.restart()
    }, 30_000)
    this.restartTimer.unref?.()
  }

  /** `keepFollow` leaves the persisted watches alone: a worker reload is not the end of them. */
  async stop(keepFollow = false): Promise<void> {
    this.stopping = true
    this.closeAllWatchers(!keepFollow)
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    try {
      this.ws?.close({ force: true })
    } catch {
      /* already closed */
    }
    this.ws = null
    this.setStatus('off')
  }

  async restart(): Promise<void> {
    await this.stop()
    this.stopping = false
    await this.start()
  }

  // ---------------------------------------------------------------- messages

  private shouldDropBacklog(message: InboundMessage): boolean {
    const readyAt = this.status.readyAt
    if (!readyAt) return false
    return message.createTime > 0 && message.createTime < readyAt - BACKLOG_GRACE_MS
  }

  private dedupe(id: string): boolean {
    if (this.seen.has(id)) return true
    this.seen.add(id)
    if (this.seen.size > DEDUPE_CAPACITY) {
      const oldest = this.seen.values().next()
      if (!oldest.done) this.seen.delete(oldest.value)
    }
    return false
  }

  private targetFor(message: InboundMessage): FeishuTarget {
    if (message.chatType === 'group' && message.threadId) return { replyToMessageId: message.messageId }
    return { chatId: message.chatId }
  }

  /**
   * Which Orca session this message belongs to. Only `auto` needs the chat's own mode, so a plain
   * group is not split per reply chain; a topic group answers each topic separately.
   */
  private async keyFor(message: InboundMessage): Promise<string> {
    let chatMode: 'group' | 'topic' | undefined
    if (message.chatType === 'group' && this.bot.sessionScope === 'auto') {
      chatMode = (await this.chatMode(message.chatId)) ?? undefined
    }
    return sessionKey(this.bot, message, chatMode)
  }

  private async chatMode(chatId: string): Promise<'group' | 'topic' | null> {
    const cached = this.chatModes.get(chatId)
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.mode
    try {
      const info = await this.api.chatInfo(chatId)
      const mode: 'group' | 'topic' =
        info.chatMode === 'topic' || info.groupMessageType === 'thread' ? 'topic' : 'group'
      this.chatModes.set(chatId, { mode, at: Date.now(), name: info.name })
      return mode
    } catch (error) {
      this.host.log('bot', `${this.bot.name}: 读取群类型失败，按普通群处理 ${describeError(error)}`)
      return null
    }
  }

  /** What the panel calls this conversation: a person for a DM, the group's name for a group. */
  private async conversationTitle(message: InboundMessage): Promise<string> {
    const tail = message.chatId.slice(-6)
    if (message.chatType === 'p2p') {
      const cached = this.userNames.get(message.senderOpenId)
      if (cached && Date.now() - cached.at < 60 * 60 * 1000) {
        return cached.name ?? `用户 ${tail}`
      }
      const name = await this.api.userName(message.senderOpenId).catch(() => null)
      this.userNames.set(message.senderOpenId, { name, at: Date.now() })
      return name ?? `用户 ${tail}`
    }
    await this.chatMode(message.chatId)
    const name = this.chatModes.get(message.chatId)?.name?.trim()
    if (!name) return `群 ${tail}`
    return message.threadId ? `${name} · ${message.threadId.slice(-6)}` : name
  }

  private async handleRawMessage(raw: unknown): Promise<void> {
    const message = parseInboundMessage(raw, this.bot.id)
    if (this.host.settings().debugLog) {
      // Without this an attachment that never arrived leaves no trace: the turn simply has none.
      const parsed = message
        ? `${message.messageType} 文字 ${message.text.length} 字 附件 ${message.attachments.length} 个`
        : '未解析'
      this.host.log('bot', `${this.bot.name}: 入站 ${describeInboundEvent(raw)} → ${parsed}`)
    }
    if (!message) return
    if (this.dedupe(message.messageId)) return
    if (this.shouldDropBacklog(message)) {
      this.host.log('bot', `${this.bot.name}: 忽略重连前的旧消息 ${message.messageId}`)
      return
    }
    if (!chatAllowed(this.bot, message.chatId)) {
      this.host.log('bot', `${this.bot.name}: 忽略未允许的会话 ${message.chatId}`)
      return
    }
    if (!senderAllowed(this.bot, message.senderOpenId)) {
      await this.noticeOnce(
        `${message.chatId}:${message.senderOpenId}`,
        message,
        '没有权限',
        '你不在这个机器人的允许名单里。让机器人的主人把你加进「允许的发送者」。'
      )
      return
    }

    const command = parseCommand(message.text)
    if (!command && message.chatType === 'group') {
      const trigger = groupTrigger(this.bot, message, {
        botOpenId: this.botOpenId,
        botName: this.botName
      })
      if (!trigger.handle) return
      if (this.host.settings().debugLog) {
        this.host.log('bot', `${this.bot.name}: 群消息命中 ${trigger.reason}`)
      }
    }

    const key = await this.keyFor(message)
    if (command) {
      await this.handleCommand(command, message, key)
      return
    }
    if (!message.text.trim() && message.attachments.length === 0) return
    // Never hold the event acknowledgement for the length of a turn: Feishu retries an event the
    // app does not answer promptly, and a retry would look like a second question.
    void this.enqueue(message, key)
  }

  private async noticeOnce(key: string, message: InboundMessage, title: string, body: string): Promise<void> {
    const now = Date.now()
    if (now - (this.notices.get(key) ?? 0) < NOTICE_TTL_MS) return
    this.notices.set(key, now)
    if (this.notices.size > 200) {
      const oldest = this.notices.keys().next()
      if (!oldest.done) this.notices.delete(oldest.value)
    }
    await this.api
      .sendCard(this.targetFor(message), buildNoticeCard({ title, body, tone: 'orange' }))
      .catch(() => undefined)
  }

  private async handleCommand(
    command: NonNullable<ReturnType<typeof parseCommand>>,
    message: InboundMessage,
    key: string
  ): Promise<void> {
    const target = this.targetFor(message)
    const binding = this.host.store.getBinding(key)

    switch (command.name) {
      case 'help':
        await this.api.sendCard(target, buildHelpCard('')).catch(() => '')
        return
      case 'stop': {
        const active = this.activeRuns.get(key)
        const stopped = active ? this.host.turn.stop(active) : false
        await this.api
          .sendCard(
            target,
            buildNoticeCard({
              title: stopped ? '已停止跟踪' : '没有在跑的回合',
              body: stopped
                ? '这一轮不再往卡片里写内容。Orca 里的会话还在跑，需要的话去 Orca 停止。'
                : '这个会话当前没有进行中的飞书回合。'
            })
          )
          .catch(() => '')
        return
      }
      case 'new': {
        await this.host.store.forgetBinding(key)
        this.activeRuns.delete(key)
        await this.api
          .sendCard(
            target,
            buildNoticeCard({
              title: '已新开会话',
              body: '下一条消息会在同一个工作区里启动新的 Orca 会话，之前的上下文不再带入。'
            })
          )
          .catch(() => '')
        this.host.changed()
        return
      }
      case 'status': {
        const lines = [
          `机器人：**${this.bot.name}**（${this.bot.domain === 'lark' ? 'Lark' : '飞书'}）`,
          `长连接：${statusLabel(this.status)}`,
          `会话键：\`${key}\``,
          binding
            ? `Orca 会话：\`${binding.orcaSessionId}\`（${binding.turns} 轮）\n工作区：**${workspaceTail(
                binding.workspacePath
              )}**\nAgent：${binding.agent}`
            : '当前还没有绑定 Orca 会话，下一条消息会新建。',
          this.activeRuns.has(key) ? '状态：正在跑一轮' : '状态：空闲'
        ]
        await this.api.sendCard(target, buildNoticeCard({ title: 'Orca · 状态', body: lines.join('\n') })).catch(() => '')
        return
      }
      case 'agent': {
        const agents = await this.host.cli.listInstalledAgents().catch(() => [])
        const wanted = command.arg.toLowerCase()
        const found = agents.find((agent) => agent.id.toLowerCase() === wanted)
        if (!found) {
          await this.api
            .sendCard(
              target,
              buildNoticeCard({
                title: '没有这个 Agent',
                body: agents.length
                  ? `本机可用：${agents.map((agent) => `\`${agent.id}\``).join('、')}`
                  : '读不到本机已安装的 Agent 列表。',
                tone: 'orange'
              })
            )
            .catch(() => '')
          return
        }
        await this.host.store.saveBot({ ...this.bot, agent: found.id })
        this.bot = { ...this.bot, agent: found.id }
        await this.host.store.forgetBinding(key)
        await this.api
          .sendCard(
            target,
            buildNoticeCard({
              title: `已切到 ${found.name || found.id}`,
              body: '下一条消息会新开一个会话。'
            })
          )
          .catch(() => '')
        this.host.changed()
        return
      }
      case 'workspace': {
        const workspaces = await this.host.workspaces()
        const needle = command.arg.toLowerCase()
        const found = workspaces.find(
          (workspace) =>
            workspace.name.toLowerCase() === needle ||
            workspace.path.toLowerCase() === needle ||
            workspace.name.toLowerCase().includes(needle)
        )
        if (!found) {
          const sample = workspaces
            .slice(0, 12)
            .map((workspace) => `- ${workspace.name}`)
            .join('\n')
          await this.api
            .sendCard(
              target,
              buildNoticeCard({
                title: '没有这个工作区',
                body: sample ? `可用（部分）：\n${sample}` : 'Orca 里还没有工作区。',
                tone: 'orange'
              })
            )
            .catch(() => '')
          return
        }
        await this.host.store.saveBot({ ...this.bot, workspaceId: found.id })
        this.bot = { ...this.bot, workspaceId: found.id }
        await this.host.store.forgetBinding(key)
        await this.api
          .sendCard(
            target,
            buildNoticeCard({
              title: `已切到 ${found.name}`,
              body: `\`${found.path}\`\n下一条消息会新开会话。`
            })
          )
          .catch(() => '')
        this.host.changed()
        return
      }
    }
  }

  // ---------------------------------------------------------------- turns

  private enqueue(message: InboundMessage, key: string): Promise<void> {
    this.closeWatcher(key)
    const busy = this.activeRuns.has(key)
    if (busy) {
      void this.api
        .sendCard(
          this.targetFor(message),
          buildNoticeCard({
            title: '排队中',
            body: '这个会话上一轮还没结束，这条消息排在它后面。发 `/stop` 可以只放弃当前这一轮的跟踪。',
            tone: 'grey'
          })
        )
        .catch(() => undefined)
    }
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next: Promise<void> = previous
      .catch(() => undefined)
      .then(() => this.handleMessage(message, key))
      .catch((error: unknown) => {
        this.host.log('bot', `${this.bot.name}: 回合失败 ${describeError(error)}`)
      })
      .finally(() => {
        if (this.queues.get(key) === next) this.queues.delete(key)
      })
    this.queues.set(key, next)
    return next
  }

  private async handleMessage(message: InboundMessage, key: string): Promise<void> {
    const target = this.targetFor(message)
    // A turn runs `orca agent launch` on this machine, so only local workspaces can host one.
    const settings = this.host.settings()
    const workspaces = (await this.host.workspaces()).filter(
      (item) => item.hostId === null || item.hostId === 'local'
    )
    let binding = this.host.store.getBinding(key)

    const boundPath = binding?.workspacePath
    let workspace: WorkspaceOption | null = boundPath
      ? workspaces.find((item) => item.path === boundPath) ?? null
      : null
    if (binding && !workspace) {
      // The bound workspace is gone: start fresh instead of talking to a session in another one.
      this.host.log('bot', `${this.bot.name}: 绑定的工作区不在了，重开会话`)
      await this.host.store.forgetBinding(key)
      binding = null
    }
    if (!workspace) {
      const preferred = this.bot.workspaceId
        ? workspaces.find((item) => item.id === this.bot.workspaceId)
        : null
      // No explicit choice: the project the person is looking at beats「whatever is first」.
      const focused = preferred ? null : await this.host.focusedWorkspace()
      const focusedWorkspace =
        focused && !focused.remote ? workspaces.find((item) => item.id === focused.id) ?? null : null
      workspace =
        preferred ??
        focusedWorkspace ??
        workspaces.find((item) => item.kind === 'folder') ??
        workspaces[0] ??
        null
    }
    if (!workspace) {
      await this.api
        .sendCard(
          target,
          buildNoticeCard({
            title: '没有可用的工作区',
            body: '先在 Orca 里打开一个项目或目录，再到插件面板里给它选个工作区。',
            tone: 'orange'
          })
        )
        .catch(() => '')
      return
    }

    if (!binding && !this.bot.workspaceId) {
      // Say where this first turn runs, because the fallback may not be the project they meant.
      await this.api
        .sendCard(
          target,
          buildNoticeCard({
            title: `这次在「${workspace.name}」里跑`,
            body: `这个机器人还没绑定工作区，先用本机工作区 \`${workspace.path}\`。\n发 \`/workspace <名称>\` 可以换。`,
            tone: 'grey'
          })
        )
        .catch(() => undefined)
    }

    const title = await this.conversationTitle(message)
    const attachments = await this.saveAttachments(message)
    const quoted = await this.readQuoted(message)
    const agent = binding?.agent || (await this.host.resolveAgent(this.bot))
    const prompt = buildPrompt({
      bot: this.bot,
      isNewSession: !binding,
      workspacePath: workspace.path,
      branch: workspace.branch,
      question: message.text,
      senderName: this.senderNameFor(message),
      attachments,
      quoted,
      inGroup: message.chatType === 'group',
      preamble: settings.preamble
    })

    this.host.log(
      'turn',
      `${this.bot.name}: 用工作区 ${workspace.path} · Agent ${agent}${binding ? ' · 续接会话' : ' · 新会话'}`
    )
    const reactionId = await this.api.addReaction(message.messageId, 'OnIt').catch(() => null)
    let finished: RunRecord | null = null
    const release = await this.host.acquireSlot()
    try {
      finished = await this.host.turn.run({
        api: this.api,
        bot: this.bot,
        message,
        key,
        binding,
        workspace,
        agent,
        prompt,
        target,
        quoted,
        senderName: this.senderNameFor(message),
        title,
        attachments,
        onRunChange: (run) => this.trackRun(key, run),
        onAnswer: (text, sessionId, runIds) => this.watchSession(key, sessionId, text, target, runIds)
      })
    } finally {
      release()
      if (reactionId) {
        await this.api.removeReaction(message.messageId, reactionId).catch(() => undefined)
      }
      // A finished turn leaves a face on the question, so a glance at the chat says how it went.
      const emoji = finished?.state === 'done' ? 'DONE' : 'ERROR'
      if (finished) await this.api.addReaction(message.messageId, emoji).catch(() => undefined)
    }
  }

  private trackRun(key: string, run: RunRecord): void {
    const terminal =
      run.state === 'done' || run.state === 'error' || run.state === 'timeout' || run.state === 'stopped'
    if (terminal) this.activeRuns.delete(key)
    else this.activeRuns.set(key, run.id)
    if (run.state === 'running') this.host.changed()
  }

  /**
   * A turn ends when `agent wait` says so, but the agent can keep writing afterwards (a dispatched
   * worker reports back, a reminder fires). Those later messages belong in the same Feishu chat, so
   * the session stays followed for a while and anything new is forwarded as「续报」.
   */
  private watchSession(
    key: string,
    sessionId: string | null,
    baseline: string,
    target: FeishuTarget,
    runIds: string[] = []
  ): void {
    const minutes = this.host.settings().followUpMinutes
    if (!sessionId || minutes <= 0) return
    this.follower.watch({ key, sessionId, baseline, target, runIds, lastSent: baseline })
    this.ensureWatchTimer()
  }

  private closeWatcher(key: string): void {
    this.follower.stop(key)
    this.stopWatchTimerIfIdle()
  }

  private closeAllWatchers(persist = true): void {
    this.follower.stopAll(persist)
    this.stopWatchTimerIfIdle()
  }

  private stopWatchTimerIfIdle(): void {
    if (this.follower.size === 0 && this.watchTimer) {
      clearInterval(this.watchTimer)
      this.watchTimer = null
    }
  }

  private ensureWatchTimer(): void {
    if (this.watchTimer) return
    this.watchTimer = setInterval(() => {
      void this.follower.tick().then(() => this.stopWatchTimerIfIdle())
    }, WATCH_INTERVAL_MS)
    this.watchTimer.unref?.()
  }

  private async saveAttachments(message: InboundMessage): Promise<AttachmentPath[]> {
    if (message.attachments.length === 0) return []
    const dir = path.join(os.tmpdir(), 'orca-feishu-bridge', this.bot.id, message.messageId)
    const saved: AttachmentPath[] = []
    let total = 0
    for (const [index, attachment] of message.attachments.slice(0, MAX_ATTACHMENTS).entries()) {
      try {
        const type = attachment.kind === 'image' ? 'image' : 'file'
        const buffer = await this.api.downloadResource(message.messageId, attachment.fileKey, type)
        if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
          this.host.log('bot', `${this.bot.name}: 附件过大，已跳过 ${attachment.fileKey}`)
          continue
        }
        total += buffer.byteLength
        if (total > MAX_ATTACHMENT_BYTES * 2) {
          this.host.log('bot', `${this.bot.name}: 附件总量超限，剩余跳过`)
          break
        }
        await mkdir(dir, { recursive: true })
        const name = safeFileName(attachment.name, attachment.kind, index)
        const filePath = path.join(dir, name)
        await writeFile(filePath, Buffer.from(buffer))
        saved.push({ path: filePath, name, kind: attachment.kind })
      } catch (error) {
        this.host.log('bot', `${this.bot.name}: 下载附件失败 ${attachment.fileKey} ${describeError(error)}`)
      }
    }
    return saved
  }

  private async readQuoted(message: InboundMessage): Promise<{ sender: string | null; text: string } | null> {
    if (!message.parentId) return null
    try {
      const quoted = await this.api.getMessage(message.parentId)
      if (!quoted) return null
      const text = extractTextFromContent(quoted.msgType, quoted.content)
      if (!text.trim()) return null
      return { sender: null, text: oneLine(text, 800) }
    } catch (error) {
      this.host.log('bot', `${this.bot.name}: 读取引用消息失败 ${describeError(error)}`)
      return null
    }
  }

  // ---------------------------------------------------------------- card actions

  private async handleCardAction(raw: unknown): Promise<Record<string, unknown>> {
    const data = raw as {
      operator?: { open_id?: string }
      context?: { open_message_id?: string; open_chat_id?: string }
      action?: { value?: { action?: string; runId?: string } }
    }
    const value = data?.action?.value
    const operator = data?.operator?.open_id ?? ''
    if (!value?.action) return {}
    if (this.bot.allowSenders.length > 0 && !this.bot.allowSenders.includes(operator)) {
      return { toast: { type: 'error', content: '你没有权限操作这个机器人。' } }
    }
    if (value.action === 'stop' && value.runId) {
      const stopped = this.host.turn.stop(value.runId)
      return {
        toast: { type: stopped ? 'info' : 'warning', content: stopped ? '已停止跟踪这一轮' : '这一轮已经结束了' }
      }
    }
    return {}
  }

  /** Sender names are not in the event; a mention of the sender is the only free source. */
  private senderNameFor(message: InboundMessage): string | null {
    const mention = message.mentions.find((item) => item.openId === message.senderOpenId)
    return mention?.name ?? null
  }
}

/** `parseInboundMessage`, imported lazily to keep the module graph flat for tests. */
function workspaceTail(workspacePath: string): string {
  return workspacePath.split('/').filter(Boolean).pop() || workspacePath
}

function statusLabel(status: BotStatus): string {
  switch (status.state) {
    case 'connected':
      return '已连接'
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'failed':
      return `失败${status.detail ? `（${status.detail}）` : ''}`
    default:
      return '未启动'
  }
}

export function safeFileName(name: string | undefined, kind: string, index: number): string {
  const fallback =
    kind === 'image'
      ? `image-${index + 1}.png`
      : kind === 'audio'
        ? `audio-${index + 1}.opus`
        : `file-${index + 1}.bin`
  if (!name) return fallback
  const base = path
    .basename(name)
    .replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_')
    .slice(0, 80)
  return base || fallback
}

export function describeError(error: unknown): string {
  if (error instanceof FeishuError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
