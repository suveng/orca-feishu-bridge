/**
 * One Feishu message → one Orca chat turn, with a live card.
 *
 * The Orca CLI is the only source of truth here: `agent read` is polled for the transcript while
 * the turn runs, `agent wait` (after `agent send`) tells us the turn ended, and `agent launch`
 * starts a session for a conversation that has none yet.
 */
import os from 'node:os'
import { buildRunCard, runFooter, type CardStatus } from '../feishu/card.ts'
import { CardSession } from '../feishu/card-session.ts'
import type { FeishuApi, FeishuTarget } from '../feishu/api.ts'
import { outboundNote, resolveOutbound, sendOutbound } from './files.ts'
import type { OrcaCli, OrcaReadResult } from '../orca/cli.ts'
import {
  byteLength,
  clipMiddleBytes,
  formatDuration,
  sleep,
  ANSWER_FILE_AFTER_BYTES,
  CARD_BODY_MAX_BYTES,
  RUNNING_BODY_MAX_BYTES
} from '../shared/text.ts'
import type { Binding, BotConfig, InboundMessage, RunRecord, WorkspaceOption } from '../shared/types.ts'
import {
  attachmentTitle,
  finalAnswer,
  recentTools,
  slowCalls,
  summarizeWorkers,
  trackTools,
  turnAnswer,
  type AttachmentPath,
  type ToolCall,
  type ToolStep,
  type WorkerCounts
} from './rules.ts'
import type { BridgeStore } from './store.ts'

export type TurnSettings = {
  cardStreaming: boolean
  pollIntervalMs: number
  turnTimeoutSec: number
  /** A tool call slower than this counts as a slow call; the card lists the 6 slowest. */
  slowCallMs: number
}

export type TurnDeps = {
  cli: OrcaCli
  store: BridgeStore
  settings: () => TurnSettings
  log: (scope: string, message: string) => void
  onRunChange?: (run: RunRecord) => void
}

export type TurnRequest = {
  api: FeishuApi
  bot: BotConfig
  message: InboundMessage
  key: string
  binding: Binding | null
  workspace: WorkspaceOption
  agent: string
  prompt: string
  target: FeishuTarget
  quoted: { sender: string | null; text: string } | null
  senderName: string | null
  /** Human label for the conversation: a person's name, a group name, or a topic. */
  title: string
  attachments: AttachmentPath[]
  /** Hears every state change of this run, including the ones before it ends. */
  onRunChange?: (run: RunRecord) => void
  /** The answer this turn produced, so the chat can keep watching for later output. */
  onAnswer?: (text: string, sessionId: string | null, runIds: string[]) => void
}

const MIN_UPDATE_GAP_MS = 1000
/** How often a running card re-renders just to move 已用 / 最近活动, even with no new output. */
const PROGRESS_REFRESH_MS = 5000

function newRunId(): string {
  return `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

export class TurnRunner {
  private readonly deps: TurnDeps
  private readonly controllers = new Map<string, AbortController>()

  constructor(deps: TurnDeps) {
    this.deps = deps
  }

  isRunning(id: string): boolean {
    return this.controllers.has(id)
  }

  runningIds(): string[] {
    return [...this.controllers.keys()]
  }

  /** Stops following a run. The Orca chat itself keeps going: a plugin cannot interrupt it. */
  stop(id: string): boolean {
    const controller = this.controllers.get(id)
    if (!controller) return false
    controller.abort()
    return true
  }

  stopAll(): number {
    let count = 0
    for (const controller of this.controllers.values()) {
      controller.abort()
      count += 1
    }
    return count
  }

  async run(request: TurnRequest): Promise<RunRecord> {
    const settings = this.deps.settings()
    const id = newRunId()
    const startedAt = Date.now()
    const controller = new AbortController()
    this.controllers.set(id, controller)
    const log = (message: string) => this.deps.log('turn', `[${id}] ${message}`)

    let run: RunRecord = {
      id,
      botId: request.bot.id,
      chatId: request.message.chatId,
      threadId: request.message.threadId,
      messageId: request.message.messageId,
      sessionKey: request.key,
      question: request.message.text.trim().slice(0, 200) || attachmentTitle(request.attachments),
      state: 'launching',
      startedAt,
      workspaceName: request.workspace.name,
      agent: request.agent
    }
    const card = new CardSession({
      api: request.api,
      target: request.target,
      log: (message) => log(message)
    })

    const streaming = settings.cardStreaming
    const runningCard = (
      body: string,
      progress: string,
      steps: ToolStep[],
      workerCounts: WorkerCounts | null = workers
    ): Record<string, unknown> =>
      buildRunCard({
        status: 'running',
        body: clipMiddleBytes(body, RUNNING_BODY_MAX_BYTES),
        progress,
        steps,
        tools: {
          count: steps.length,
          failed: steps.filter((step) => !step.ok).length,
          slow: slowCalls(calls, settings.slowCallMs),
          minMs: settings.slowCallMs
        },
        workers: workerCounts ?? undefined,
        runId: id,
        streaming,
        printFrequencyMs: 70
      })

    let answer = ''
    let steps: ToolStep[] = []
    // Durations come from our own polls: `agent read` carries no timing.
    let calls: ToolCall[] = []
    let lastActivityAt = startedAt
    let workers: WorkerCounts | null = null
    const dispatchedRuns = new Set<string>()
    // Runs that already existed before this message are somebody else's work.
    const runsBefore = new Set((await this.deps.cli.listRuns().catch(() => [])).map((run) => run.id))
    let sessionId = request.binding?.orcaSessionId ?? null
    let status: CardStatus = 'done'
    let error: string | null = null
    let needsInput = false
    let cardOpened = false

    try {
      await this.persist(run)
      await card.open(runningCard('', '已交给 Orca，等待第一条输出…', []), '已交给 Orca，正在处理…')
      cardOpened = true

      const rememberSession = async (): Promise<void> => {
        if (!sessionId) return
        // Before the turn ends: the panel's 会话 list should show the chat it is talking to.
        await this.deps.store
          .upsertBinding(this.bindingFor(request, sessionId, startedAt, Date.now(), false))
          .catch(() => undefined)
      }

      let waiter: Promise<{ ok: boolean; status: string }> | null = null
      let waiterResult: { ok: boolean; status: string } | null = null
      // Everything the session already said: `agent read` returns a window of the whole chat.
      let baseline = ''
      if (sessionId) {
        try {
          baseline = finalAnswer((await this.deps.cli.readSession(sessionId, 100)).entries)
        } catch (caught) {
          log(`baseline read failed: ${errorText(caught)}`)
        }
      }

      const launchInto = async (): Promise<string> => {
        const launch = await this.deps.cli.launchChat({
          workspacePath: request.workspace.path,
          agent: request.agent,
          prompt: request.prompt,
          model: request.bot.model,
          effort: request.bot.effort,
          signal: controller.signal
        })
        if (!launch.sessionId) {
          throw new Error(
            launch.kind === 'terminal'
              ? 'Orca 这次把 agent 开在了终端里，插件读不到终端会话。请把该 Agent 的界面切成 Chat 后重试。'
              : 'Orca 没有返回会话 id。'
          )
        }
        return launch.sessionId
      }

      if (sessionId) {
        const existing = sessionId
        run = { ...run, state: 'running', via: 'send', orcaSessionId: existing }
        await this.persist(run)
        this.report(run, request)
        await rememberSession()
        try {
          const requestId = await this.deps.cli.sendMessage(existing, request.prompt, controller.signal)
          log(`sent to ${existing} (request ${requestId})`)
          waiter = this.deps.cli
            .waitTurn(requestId, { timeoutSec: settings.turnTimeoutSec, signal: controller.signal })
            .then((result) => {
              waiterResult = result
              return result
            })
            .catch((caught: unknown) => {
              const failed = { ok: false, status: errorText(caught) }
              waiterResult = failed
              return failed
            })
        } catch (caught) {
          // The chat cannot be written to any more (closed for good, or its record is gone):
          // start a new session instead of failing the person's message.
          log(`send to ${existing} failed: ${errorText(caught)}`)
          await this.deps.store.forgetBinding(request.key).catch(() => undefined)
          sessionId = null
        }
      }

      if (!sessionId) {
        sessionId = await launchInto()
        baseline = ''
        run = { ...run, state: 'running', via: 'launch', orcaSessionId: sessionId }
        await rememberSession()
        await this.persist(run)
        this.report(run, request)
        log(`launched ${request.agent} in ${request.workspace.path} → ${sessionId}`)
      }

      let seenWorking = false
      let doneReads = 0
      let lastCardBody = ''
      let lastCardSteps = ''
      let lastUpdateAt = 0
      let readError: string | null = null
      let readErrorStreak = 0
      const deadline = startedAt + settings.turnTimeoutSec * 1000

      const applyRead = (read: OrcaReadResult, now: number): void => {
        const body = turnAnswer(read.entries, baseline)
        if (body) answer = body
        const fresh = recentTools(read.entries, request.prompt)
        const grew = fresh.length !== steps.length || fresh.some((step, index) => step.running !== steps[index]?.running)
        if (grew || body) lastActivityAt = now
        steps = fresh
        calls = trackTools(calls, steps, now)
        if (read.state === 'working') seenWorking = true
        if (read.state === 'done' && answer) doneReads += 1
        else doneReads = 0
      }

      let pollCount = 0
      while (true) {
        pollCount += 1
        if (pollCount % 3 === 1) {
          void this.deps.cli
            .listRuns()
            .then(async (runs) => {
              const fresh = runs.filter((run) => !runsBefore.has(run.id)).slice(0, 3)
              if (fresh.length === 0) return
              log(`new runs: ${fresh.map((run) => run.id).join(',')}`)
              for (const run of fresh) dispatchedRuns.add(run.id)
              const all = await Promise.all(fresh.map((run) => this.deps.cli.listWorkers(run.id).catch(() => [])))
              const flat = all.flat()
              if (flat.length > 0) {
                workers = summarizeWorkers(flat)
                log(`workers ${workers.running}/${workers.total} running, ${workers.done} done`)
              }
            })
            .catch(() => undefined)
        }
        if (controller.signal.aborted) {
          status = 'stopped'
          break
        }
        const now = Date.now()
        if (now > deadline) {
          status = 'timeout'
          break
        }

        try {
          const read = await this.deps.cli.readSession(sessionId, 40)
          readError = null
          applyRead(read, Date.now())
          if (read.state === 'blocked' || read.state === 'waiting') {
            needsInput = true
            break
          }
        } catch (caught) {
          readError = errorText(caught)
          readErrorStreak += 1
          log(`read failed: ${readError}`)
          // A chat that died while starting never produces an answer; waiting out the whole
          // turn timeout would just leave the person staring at a card.
          if (!answer && (readErrorStreak >= 3 || isFatalReadError(readError))) {
            status = 'error'
            error = readError
            break
          }
        }
        readErrorStreak = 0

        if (waiterResult) {
          const settled = waiterResult as { ok: boolean; status: string }
          if (settled.ok) {
            status = 'done'
            break
          }
          if (settled.status === 'timed_out') {
            // `agent wait` gives up after 600 s; the turn itself may still be running.
            if (Date.now() < deadline) {
              waiter = null
              waiterResult = null
            } else {
              status = 'timeout'
              break
            }
          } else {
            status = 'error'
            error = settled.status || '这一轮没有正常结束'
            break
          }
        }

        if (!waiter && (seenWorking || doneReads > 0) && doneReads >= (seenWorking ? 1 : 3)) {
          status = 'done'
          break
        }

        const elapsed = Date.now() - now
        const idle = Date.now() - lastActivityAt
        const progress = `⏳ 已用 ${formatDuration(Date.now() - startedAt)} · 最近活动 ${formatDuration(idle)}前${
          steps.length > 0 ? ` · 本回合 ${steps.length} 步` : ''
        }${readError ? ` · 读取失败：${readError}` : ''}`
        const counts = workers as WorkerCounts | null
        const stepsKey = `${steps.map((step) => `${step.tool}:${step.ok}:${step.running ? 1 : 0}`).join(',')}|${counts?.running ?? -1}/${counts?.done ?? -1}/${counts?.failed ?? -1}`
        // While a turn is running the card also re-renders on a timer: 已用/最近活动 has to move
        // even when nothing new was said, which is exactly what「还在跑」looks like.
        const changed = answer !== lastCardBody || stepsKey !== lastCardSteps
        const due = changed ? Date.now() - lastUpdateAt >= MIN_UPDATE_GAP_MS : Date.now() - lastUpdateAt >= PROGRESS_REFRESH_MS
        if (due) {
          lastCardBody = answer
          lastCardSteps = stepsKey
          lastUpdateAt = Date.now()
          await card.update(runningCard(answer, progress, steps))
        }
        await sleep(Math.max(250, settings.pollIntervalMs - elapsed), controller.signal)
      }

      if (controller.signal.aborted) status = 'stopped'

      // One last read for the complete answer: the polled window may have been truncated.
      try {
        const read = await this.deps.cli.readSession(sessionId, 100)
        const complete = turnAnswer(read.entries, baseline)
        if (complete.length >= answer.length) answer = complete
        steps = recentTools(read.entries, request.prompt)
        calls = trackTools(calls, steps, Date.now())
      } catch (caught) {
        log(`final read failed: ${errorText(caught)}`)
      }

      // A dispatch that landed just before the turn ended still belongs to it.
      try {
        const runs = await this.deps.cli.listRuns()
        const fresh = runs.filter((run) => !runsBefore.has(run.id)).slice(0, 3)
        for (const run of fresh) dispatchedRuns.add(run.id)
        if (fresh.length > 0) {
          const flat = (await Promise.all(fresh.map((run) => this.deps.cli.listWorkers(run.id).catch(() => [])))).flat()
          if (flat.length > 0) {
            workers = summarizeWorkers(flat)
            log(`workers at end ${workers.running}/${workers.total} running, ${workers.done} done`)
          }
        }
      } catch (caught) {
        log(`final run discovery failed: ${errorText(caught)}`)
      }

      const endedAt = Date.now()
      let body = answer.trim() || '（Orca 没有返回文字内容）'
      let note = ''
      if (needsInput) note = 'Agent 正在等待你的确认，请到 Orca 里处理。'
      if (status === 'timeout') {
        note = `等了 ${formatDuration(endedAt - startedAt)} 还没结束。会话还在 Orca 里跑，之后可在 Orca 里看结果。`
      }
      if (status === 'stopped') {
        note = '已停止跟踪这一轮（Orca 里的会话还在跑，需要的话去 Orca 停止）。'
      }
      if (error) body = `${body}\n\n**出错**：${error}`

      // Files the answer points at, fenced to the workspace and the OS temp dir.
      const files = await resolveOutbound(answer, [request.workspace.path, os.tmpdir()]).catch((caught: unknown) => {
        log(`outbound paths failed: ${errorText(caught)}`)
        return []
      })
      if (files.length > 0) note = `${note} ${outboundNote(files.length)}`.trim()

      let fileSent = false
      if (byteLength(answer) > ANSWER_FILE_AFTER_BYTES) {
        body = `${clipMiddleBytes(answer, CARD_BODY_MAX_BYTES)}\n\n> 正文较长，完整内容见下面的 \`reply.md\`。`
        fileSent = await this.sendAnswerFile(request, answer).catch((caught: unknown) => {
          log(`reply.md failed: ${errorText(caught)}`)
          return false
        })
      }

      // Hand the answer and the Runs this turn dispatched to the watcher that follows the chat.
      request.onAnswer?.(answer, sessionId, [...dispatchedRuns])

      const finalCard = buildRunCard({
        status,
        body: byteLength(body) > CARD_BODY_MAX_BYTES ? clipMiddleBytes(body, CARD_BODY_MAX_BYTES) : body,
        steps,
        tools: {
          count: steps.length,
          failed: steps.filter((step) => !step.ok).length,
          slow: slowCalls(calls, settings.slowCallMs),
          minMs: settings.slowCallMs
        },
        workers: workers ?? undefined,
        footer: runFooter({
          workspaceName: request.workspace.name,
          agent: request.agent,
          startedAt,
          endedAt,
          sessionId: sessionId ?? undefined
        }),
        streaming: false
      })
      await card.close(
        withNote(finalCard, note),
        `${body.slice(0, 400)}${fileSent ? '（完整内容见 reply.md）' : ''}`
      )

      if (files.length > 0) {
        await sendOutbound(request.api, request.target, files, (message) => log(message))
      }

      if (sessionId) {
        await this.deps.store.upsertBinding({
          botId: request.bot.id,
          key: request.key,
          chatId: request.message.chatId,
          threadId: request.message.threadId,
          workspaceId: request.workspace.id,
          workspacePath: request.workspace.path,
          agent: request.agent,
          orcaSessionId: sessionId,
          createdAt: request.binding?.createdAt ?? startedAt,
          lastUsedAt: endedAt,
          turns: (request.binding?.turns ?? 0) + 1
        })
      }

      const finished: RunRecord = {
        ...run,
        state:
          status === 'done'
            ? 'done'
            : status === 'timeout'
              ? 'timeout'
              : status === 'stopped'
                ? 'stopped'
                : 'error',
        endedAt,
        answerChars: answer.length,
        error: error ?? undefined
      }
      await this.persist(finished)
      this.report(finished, request)
      await this.deps.store.bumpStats({
        turns: 1,
        lastTurnAt: endedAt,
        ...(status === 'error' ? { errors: 1, lastError: error ?? 'error' } : {})
      })
      return finished
    } catch (caught) {
      const endedAt = Date.now()
      const message = errorText(caught)
      log(`turn failed: ${message}`)
      const failedCard = buildRunCard({
        status: 'error',
        body: `**这一轮没有跑起来**\n\n${message}`,
        footer: runFooter({ workspaceName: request.workspace.name, agent: request.agent, startedAt, endedAt }),
        streaming: false
      })
      if (cardOpened) {
        await card.close(failedCard, `这一轮没有跑起来：${message}`).catch(() => undefined)
      } else {
        // No card exists yet: say it in the chat, otherwise the person sees nothing at all.
        await request.api
          .send(request.target, 'text', { text: `这一轮没有跑起来：${message}` })
          .catch(() => undefined)
      }
      const failed: RunRecord = { ...run, state: 'error', endedAt, error: message }
      await this.persist(failed)
      this.report(failed, request)
      await this.deps.store.bumpStats({ turns: 1, errors: 1, lastError: message, lastTurnAt: endedAt })
      return failed
    } finally {
      this.controllers.delete(id)
    }
  }

  private bindingFor(
    request: TurnRequest,
    sessionId: string,
    startedAt: number,
    at: number,
    finished: boolean
  ): Binding {
    return {
      botId: request.bot.id,
      key: request.key,
      title: request.title,
      chatId: request.message.chatId,
      threadId: request.message.threadId,
      workspaceId: request.workspace.id,
      workspacePath: request.workspace.path,
      agent: request.agent,
      orcaSessionId: sessionId,
      createdAt: request.binding?.createdAt ?? startedAt,
      lastUsedAt: at,
      turns: finished ? (request.binding?.turns ?? 0) + 1 : (request.binding?.turns ?? 0)
    }
  }

  private async sendAnswerFile(request: TurnRequest, text: string): Promise<boolean> {
    const bytes = new TextEncoder().encode(text)
    const fileKey = await request.api.uploadFile(bytes.buffer as ArrayBuffer, 'reply.md')
    await request.api.sendFile(request.target, fileKey)
    return true
  }

  private async persist(run: RunRecord): Promise<void> {
    await this.deps.store.recordRun(run)
    this.deps.onRunChange?.(run)
  }

  private report(run: RunRecord, request: TurnRequest): void {
    request.onRunChange?.(run)
  }
}

/** Cards have no free-text note field; append it as a quiet line instead. */
function withNote(card: Record<string, unknown>, note: string): Record<string, unknown> {
  if (!note) return card
  const body = card.body as { elements?: Record<string, unknown>[] } | undefined
  if (!body?.elements) return card
  body.elements.push({ tag: 'markdown', element_id: 'note', content: `<font color='grey'>${note}</font>` })
  return card
}

function isFatalReadError(message: string): boolean {
  return /stopped before it finished starting|unknown (agent )?session|no such session|session not found/i.test(
    message
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
