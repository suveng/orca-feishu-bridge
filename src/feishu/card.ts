/** Feishu card 2.0 builders. Pure: every function returns the JSON Feishu expects. */
import { formatDuration, oneLine, truncate } from '../shared/text.ts'
import type { SlowCall, ToolStep } from '../bridge/rules.ts'
import { compactSteps } from '../bridge/rules.ts'

export type CardStatus = 'running' | 'done' | 'error' | 'timeout' | 'stopped'

export type RunCardInput = {
  status: CardStatus
  body?: string
  /** One line above the body: elapsed time, workspace, agent. */
  progress?: string
  /** Grey line under the body: workspace, agent, duration. */
  footer?: string
  runId?: string
  /** CardKit streaming print; the caller turns it off when the run ends. */
  streaming?: boolean
  printFrequencyMs?: number
  /** Tool calls this turn made, in order. */
  steps?: ToolStep[]
  /** This turn's tool total, and its slowest calls (slowest first). */
  tools?: { count: number; failed: number; slow: SlowCall[]; minMs: number }
  /** Dispatched orchestration workers, when the agent started any. */
  workers?: { running: number; done: number; failed: number; total: number }
}

const STATUS_TEMPLATE: Record<CardStatus, string> = {
  running: 'blue',
  done: 'green',
  error: 'red',
  timeout: 'orange',
  stopped: 'grey'
}

const STATUS_TITLE: Record<CardStatus, string> = {
  running: 'Orca · 正在处理',
  done: 'Orca · 回复',
  error: 'Orca · 出错了',
  timeout: 'Orca · 超时',
  stopped: 'Orca · 已停止跟踪'
}

export function buildRunCard(input: RunCardInput): Record<string, unknown> {
  const running = input.status === 'running'
  const body = (input.body ?? '').trim()
  const elements: Record<string, unknown>[] = []

  if (input.progress && running) {
    const tools = input.steps && input.steps.length > 0 ? ` · ${compactSteps(input.steps)}` : ''
    elements.push({
      tag: 'markdown',
      element_id: 'progress',
      content: `<font color='grey'>${escapeMarkdown(`${input.progress}${tools}`)}</font>`
    })
  }
  if (input.tools && input.tools.count > 0) {
    elements.push(executionPanel(input.tools, running))
  }
  if (input.workers && input.workers.total > 0) {
    elements.push({
      tag: 'markdown',
      element_id: 'workers',
      content: `<font color='grey'>👷 worker ${input.workers.total}：${input.workers.running} 运行 · ${input.workers.done} 完成${
        input.workers.failed ? ` · ${input.workers.failed} 失败` : ''
      }</font>`
    })
  }

  elements.push({
    tag: 'markdown',
    element_id: 'content',
    content: body || (running ? '_已交给 Orca，等待第一条输出…_' : '_（空回复）_')
  })

  if (running && input.runId) {
    elements.push({
      tag: 'button',
      element_id: 'stop',
      type: 'danger',
      size: 'small',
      text: { tag: 'plain_text', content: '停止' },
      value: { action: 'stop', runId: input.runId },
      behaviors: [{ type: 'callback', value: { action: 'stop', runId: input.runId } }]
    })
  }

  if (input.footer) {
    elements.push({
      tag: 'markdown',
      element_id: 'footer',
      content: `<font color='grey'>${escapeMarkdown(input.footer)}</font>`
    })
  }

  const config: Record<string, unknown> = {
    wide_screen_mode: true,
    update_multi: true,
    streaming_mode: Boolean(running && input.streaming)
  }
  if (running && input.streaming) {
    config.streaming_config = {
      print_frequency_ms: { default: input.printFrequencyMs ?? 70 },
      print_step: { default: 2 }
    }
  }

  return {
    schema: '2.0',
    config,
    header: {
      template: STATUS_TEMPLATE[input.status],
      title: { tag: 'plain_text', content: STATUS_TITLE[input.status] }
    },
    body: { elements }
  }
}

/**
 * A collapsed「执行过程」panel: this turn's step count, then the slowest calls, longest first.
 * The count is per turn — a chat's earlier turns are somebody else's steps.
 */
function executionPanel(
  tools: { count: number; failed: number; slow: SlowCall[]; minMs: number },
  running: boolean
): Record<string, unknown> {
  const failed = tools.failed > 0 ? ` · ${tools.failed} 个失败` : ''
  const slow = tools.slow.length > 0 ? ` · 慢调用 ${tools.slow.length} 条` : ''
  const title = `执行过程 · 本回合 ${tools.count} 步${failed}${slow}`
  const lines =
    tools.slow.length > 0
      ? tools.slow.map((call, index) => {
          const mark = call.ok ? '' : ' ✗'
          const tail = call.running ? ' · 进行中' : ''
          return `${index + 1}. \`${truncate(call.tool, 40)}\` · ${formatDuration(call.ms)}${tail}${mark}`
        })
      : [`本回合没有超过 ${formatDuration(tools.minMs)} 的调用`]
  return {
    tag: 'collapsible_panel',
    element_id: 'steps',
    expanded: running && tools.slow.length <= 4,
    header: {
      title: { tag: 'markdown', content: `**${title}**` },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180
    },
    border: { color: 'grey', corner_radius: '5px' },
    vertical_spacing: '4px',
    padding: '4px 8px 4px 8px',
    elements: [{ tag: 'markdown', content: lines.join('\n') }]
  }
}

export function buildNoticeCard(input: {
  title: string
  body?: string
  tone?: 'blue' | 'green' | 'red' | 'orange' | 'grey'
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: input.tone ?? 'blue',
      title: { tag: 'plain_text', content: input.title }
    },
    body: {
      elements: [{ tag: 'markdown', content: input.body?.trim() || ' ' }]
    }
  }
}

export function buildHelpCard(prefix: string): Record<string, unknown> {
  const lines = [
    `**${prefix}指令**`,
    '`/new` 新开一个 Orca 会话（丢掉当前上下文）',
    '`/stop` 停止跟踪正在进行的回合',
    '`/status` 当前绑定、工作区、Agent 与运行状态',
    '`/agent <id>` 换 Agent（新会话生效）',
    '`/workspace <名称>` 换工作区（新会话生效）',
    '`/help` 这张卡片',
    '',
    '直接发消息就是提问；群里需要 @ 机器人（或在关键词列表里命中）。'
  ]
  return buildNoticeCard({ title: 'Feishu · Orca', body: lines.join('\n') })
}

export function runFooter(input: {
  workspaceName?: string
  agent?: string
  startedAt: number
  endedAt: number
  sessionId?: string
}): string {
  const parts: string[] = []
  if (input.workspaceName) parts.push(input.workspaceName)
  if (input.agent) parts.push(input.agent)
  parts.push(formatDuration(input.endedAt - input.startedAt))
  const line = parts.join(' · ')
  const session = input.sessionId
    ? oneLine(input.sessionId.replace(/^orca_session_id:/, ''), 40).slice(0, 8)
    : ''
  return session ? `${line} · 会话 ${session}` : line
}

/** Feishu markdown treats `*`, `_`, `~` and backticks as formatting; neutralise them in one-liners. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([*_~`])/g, '\\$1')
}
