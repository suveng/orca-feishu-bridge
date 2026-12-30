/** Bridge rules that do not need a network: routing, access, triggers, commands and prompts. */
import { oneLine } from '../shared/text.ts'
import type { BotConfig, InboundAttachment, InboundMessage } from '../shared/types.ts'

export type SessionKeyInput = {
  chatType: 'p2p' | 'group'
  chatId: string
  threadId?: string
}

/**
 * One Feishu conversation maps to one Orca chat:
 * `p2p:<chat>` · `group:<chat>` · `thread:<chat>:<thread>`.
 *
 * `chatMode` is what `im.chat.get` reports: a topic group answers per topic, a normal group
 * shares one session. `auto` follows that; `chat`/`thread` force one of the two.
 */
export function sessionKey(
  bot: Pick<BotConfig, 'sessionScope'>,
  message: SessionKeyInput & { messageId?: string },
  chatMode?: 'group' | 'topic'
): string {
  if (message.chatType === 'p2p') return `p2p:${message.chatId}`
  const topic = chatMode === 'topic'
  const threadId =
    message.threadId ?? (bot.sessionScope !== 'chat' && topic ? message.messageId : undefined)
  if (bot.sessionScope === 'thread') {
    return threadId ? `thread:${message.chatId}:${threadId}` : `group:${message.chatId}`
  }
  if (bot.sessionScope === 'auto' && topic && threadId) {
    return `thread:${message.chatId}:${threadId}`
  }
  return `group:${message.chatId}`
}

export function senderAllowed(bot: BotConfig, openId: string): boolean {
  if (bot.allowSenders.length === 0) return true
  return bot.allowSenders.includes(openId)
}

export function chatAllowed(bot: BotConfig, chatId: string): boolean {
  if (bot.allowChats.length === 0) return true
  return bot.allowChats.includes(chatId)
}

export function keywordHit(bot: BotConfig, text: string): string | null {
  const haystack = text.toLowerCase()
  for (const keyword of bot.keywords) {
    const needle = keyword.trim().toLowerCase()
    if (needle && haystack.includes(needle)) return keyword
  }
  return null
}

/**
 * Whether a group message starts a turn. Mentions are matched against the bot's own open_id,
 * because Feishu only pushes group traffic the app is allowed to see.
 */
export function groupTrigger(
  bot: BotConfig,
  message: InboundMessage,
  context: { botOpenId: string | null; botName: string | null }
): { handle: boolean; reason: string } {
  if (bot.groupTrigger === 'open') return { handle: true, reason: 'open' }
  const mentioned = message.mentions.some((mention) => {
    if (context.botOpenId) return mention.openId === context.botOpenId
    return true
  })
  if (mentioned) return { handle: true, reason: 'mention' }
  const keyword = keywordHit(bot, message.text)
  if (keyword) return { handle: true, reason: `keyword:${keyword}` }
  if (message.parentId && message.text) {
    // A reply inside a thread the bot already answers in: Feishu only delivers it when the app
    // may read group messages, so treat it as a continuation rather than dropping it.
    return { handle: true, reason: 'thread-reply' }
  }
  return { handle: false, reason: 'not-triggered' }
}

export type ParsedCommand =
  | { name: 'new' }
  | { name: 'stop' }
  | { name: 'status' }
  | { name: 'help' }
  | { name: 'agent'; arg: string }
  | { name: 'workspace'; arg: string }
  | null

export function parseCommand(text: string): ParsedCommand {
  const trimmed = text.trim()
  const match = /^\/([a-zA-Z\u4e00-\u9fa5]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return null
  const name = (match[1] ?? '').toLowerCase()
  const arg = (match[2] ?? '').trim()
  switch (name) {
    case 'new':
    case 'reset':
      return { name: 'new' }
    case 'stop':
    case 'cancel':
      return { name: 'stop' }
    case 'status':
      return { name: 'status' }
    case 'help':
      return { name: 'help' }
    case 'agent':
      return arg ? { name: 'agent', arg } : { name: 'help' }
    case 'workspace':
    case 'ws':
      return arg ? { name: 'workspace', arg } : { name: 'help' }
    default:
      return null
  }
}

export type AttachmentPath = { path: string; name: string; kind: InboundAttachment['kind'] }

export type PreambleMode = 'off' | 'compact' | 'full'

const COMPACT_HINT =
  '[飞书] 回复会发进飞书卡片：简洁 Markdown，不要用表格，代码用围栏代码块。想让用户拿到图片或文件时，把本机绝对路径单独写一行（每条回复最多 3 个，会自动作为附件发到飞书）。'

/**
 * What the Orca chat receives. By default it is just the person's words: anything prepended shows
 * up in Orca as if the person had typed it, so it is opt-in (`preamble`) rather than boilerplate.
 */
export function buildPrompt(input: {
  bot: BotConfig
  isNewSession: boolean
  workspacePath: string
  branch?: string | null
  question: string
  senderName?: string | null
  attachments: AttachmentPath[]
  quoted?: { sender?: string | null; text: string } | null
  inGroup: boolean
  historyNote?: string | null
  preamble?: PreambleMode
}): string {
  const parts: string[] = []
  const mode = input.preamble ?? 'off'

  if (mode === 'full' && input.isNewSession) {
    const lines = [
      '[飞书 · Orca 桥接]',
      '你在和飞书里的用户对话，回答会原样发进飞书卡片。要求：',
      '- 用简洁的 Markdown；卡片窄，不要用表格，长清单用短项目符号。',
      '- 代码放进围栏代码块，标明语言。',
      '- 需要用户看图片或文件时，把本机绝对路径单独写一行（最多 3 个，会自动作为附件发到飞书；图片直接显示，其它作为文件）。',
      `- 当前工作区：${input.workspacePath}${input.branch ? `（分支 ${input.branch}）` : ''}`,
      '- 用户看不到工具调用细节，只说结论和必要依据。'
    ]
    parts.push(lines.join('\n'))
  } else if (mode === 'compact') {
    parts.push(COMPACT_HINT)
  }

  if (input.bot.systemPrompt.trim()) parts.push(input.bot.systemPrompt.trim())
  if (input.historyNote) parts.push(input.historyNote)
  if (input.quoted?.text) {
    const who = input.quoted.sender ? `${input.quoted.sender}：` : ''
    parts.push(`> 引用 ${who}${oneLine(input.quoted.text, 600)}`)
  }

  parts.push(input.question.trim() || '（只发了附件）')

  if (input.attachments.length > 0) {
    const lines = input.attachments.map((item) => `- ${item.path}${labelForKind(item.kind, item.name)}`)
    parts.push(`附件（已下载到本机）：\n${lines.join('\n')}`)
  }
  return parts.join('\n\n')
}

function labelForKind(kind: InboundAttachment['kind'], name: string): string {
  if (kind === 'image') return `（图片 ${name}）`
  if (kind === 'audio') return '（语音）'
  if (kind === 'media') return `（视频 ${name}）`
  return `（文件 ${name}）`
}

/** Body shown on the card while a turn runs, from the newest conversation entries. */
export function runningBody(entries: { kind: string; text?: string }[]): string {
  const messages = entries
    .filter((entry) => entry.kind === 'message' && typeof entry.text === 'string')
    .map((entry) => (entry.text as string).trim())
    .filter(Boolean)
  return messages.join('\n\n')
}

export type WorkerCounts = { total: number; running: number; done: number; failed: number }

/** Counts workers the way a person reads them: how many are still working, finished, failed. */
export function summarizeWorkers(workers: { state: string; liveness?: string }[]): WorkerCounts {
  const counts: WorkerCounts = { total: workers.length, running: 0, done: 0, failed: 0 }
  for (const worker of workers) {
    const state = worker.state.toLowerCase()
    const ended = (worker.liveness ?? '').toLowerCase() === 'exited'
    // A stopped / cancelled worker keeps its last state while its terminal is already gone; the
    // liveness field is the fact, the state is only how it was classified on the way out.
    if (state === 'succeeded' || state === 'completed' || state === 'done') counts.done += 1
    else if (state === 'failed' || state === 'cancelled' || state === 'canceled' || state === 'abandoned') {
      counts.failed += 1
    } else if (state === 'stopped' || ended) counts.done += 1
    else counts.running += 1
  }
  return counts
}

export type ToolStep = { tool: string; ok: boolean; running?: boolean }

/**
 * The tool calls *this turn* made. `agent read` returns a window of the whole chat, so everything
 * before this turn's own message belongs to an earlier turn; counting it makes a card say「12 步」
 * when this turn ran two.
 */
export function recentTools(
  entries: { kind: string; role?: string; text?: string; name?: string; state?: string }[],
  prompt?: string
): ToolStep[] {
  let start = 0
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry.kind !== 'message' || entry.role !== 'user') continue
    // Our own prompt when we can recognize it: a later user message is a turn that is not this one.
    if (prompt && entry.text && entry.text.trim() !== prompt.trim()) continue
    start = index + 1
    break
  }
  return entries
    .slice(start)
    .filter((entry) => entry.kind === 'tool' && entry.name)
    .map((entry) => ({
      tool: entry.name as string,
      ok: entry.state !== 'failed',
      ...(entry.state === 'running' ? { running: true } : {})
    }))
}

/** One tool call with the only timing the bridge can know: the polls that saw it start and end. */
export type ToolCall = { tool: string; ok: boolean; startedAt: number; endedAt?: number }

/**
 * Folds a fresh `recentTools` reading into the calls seen so far. The transcript only appends, so
 * the two lists line up index by index; a tool that is no longer `running` was ended by this poll.
 */
export function trackTools(calls: ToolCall[], steps: ToolStep[], now: number): ToolCall[] {
  const next = calls.slice(0, steps.length)
  for (const [index, step] of steps.entries()) {
    const known = next[index]
    if (known && known.tool === step.tool) {
      if (known.endedAt === undefined && !step.running) known.endedAt = now
      known.ok = step.ok
      continue
    }
    // A new call, or the window moved and the list no longer lines up: start counting here.
    next[index] = { tool: step.tool, ok: step.ok, startedAt: now }
  }
  return next
}

export type SlowCall = { tool: string; ok: boolean; ms: number; running: boolean }

/**
 * The slowest calls of this turn, longest first. A call still running counts with its time so far:
 * that is exactly the「已经卡了 20 秒」a person watching the card wants to see.
 */
export function slowCalls(calls: ToolCall[], minMs: number, limit = 6, now = Date.now()): SlowCall[] {
  return calls
    .map((call) => ({
      tool: call.tool,
      ok: call.ok,
      ms: (call.endedAt ?? now) - call.startedAt,
      running: call.endedAt === undefined
    }))
    .filter((call) => call.ms >= minMs)
    .sort((left, right) => right.ms - left.ms)
    .slice(0, limit)
}

/** What the panel calls an attachment-only message: its file, not「（1 个附件）」. */
export function attachmentTitle(
  attachments: { name: string; kind: string }[],
  declared = attachments.length
): string {
  if (attachments.length === 0) return declared > 0 ? `（${declared} 个附件）` : '（空消息）'
  const icon = (kind: string): string =>
    kind === 'image' ? '🖼' : kind === 'audio' ? '🎤' : kind === 'media' ? '🎬' : '📎'
  const first = attachments[0]
  const more = attachments.length > 1 ? ` 等 ${attachments.length} 个` : ''
  return `${icon(first.kind)} ${first.name}${more}`
}

/**
 * 「bash ×4 · read ×1」: consecutive repeats collapse, failures get a mark. A card that lists the
 * same tool name four times says nothing; the count and the failure are what a person reads.
 */
export function compactSteps(steps: ToolStep[], limit = 4): string {
  const runs: { tool: string; times: number; failed: number }[] = []
  for (const step of steps) {
    const last = runs[runs.length - 1]
    if (last && last.tool === step.tool) {
      last.times += 1
      if (!step.ok) last.failed += 1
    } else {
      runs.push({ tool: step.tool, times: 1, failed: step.ok ? 0 : 1 })
    }
  }
  return runs
    .slice(-limit)
    .map((run) => `${run.tool}${run.times > 1 ? ` ×${run.times}` : ''}${run.failed ? ' ✗' : ''}`)
    .join(' · ')
}

/**
 * The answer *this* turn produced. `orca agent read` returns a window of the whole transcript, so
 * the text seen before the turn started is subtracted; when the window has shifted (a long
 * conversation dropped its head), the newest assistant message is the safest answer — unless the
 * baseline already ends with it, which means the window moved and nothing new was said.
 */
export function turnAnswer(
  entries: { kind: string; role?: string; text?: string }[],
  baseline: string
): string {
  const full = finalAnswer(entries)
  if (!baseline) return full
  if (full === baseline) return ''
  if (full.startsWith(baseline)) return full.slice(baseline.length).trim()
  const messages = entries.filter(
    (entry) => entry.kind === 'message' && entry.role !== 'user' && typeof entry.text === 'string'
  )
  const newest = (messages.at(-1)?.text ?? '').trim()
  // The window shifted rather than the chat growing: the answer is already in what we delivered.
  if (newest && baseline.includes(newest)) return ''
  return newest
}

/**
 * The answer of the newest turn: everything the assistant said after the last user message. Used
 * when a turn is picked back up after a worker restart, where no baseline text exists.
 */
export function answerSinceLastPrompt(entries: { kind: string; role?: string; text?: string }[]): string {
  let lastUser = -1
  entries.forEach((entry, index) => {
    if (entry.kind === 'message' && entry.role === 'user') lastUser = index
  })
  const after = lastUser >= 0 ? entries.slice(lastUser + 1) : entries
  return finalAnswer(after)
}

/** The finished answer: the last assistant message, or everything when it is split. */
export function finalAnswer(entries: { kind: string; role?: string; text?: string }[]): string {
  const assistant = entries
    .filter((entry) => entry.kind === 'message' && entry.role !== 'user' && typeof entry.text === 'string')
    .map((entry) => (entry.text as string).trim())
    .filter(Boolean)
  if (assistant.length === 0) return ''
  return assistant.join('\n\n')
}
