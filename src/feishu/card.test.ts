import { assert, test } from 'orca/testing'
import { buildNoticeCard, buildRunCard, runFooter } from './card.ts'

type Card = {
  config?: Record<string, unknown>
  header?: { template?: string }
  body: { elements: Record<string, unknown>[] }
}

test('a running card streams and offers a stop button', () => {
  const card = buildRunCard({
    status: 'running',
    body: '正在读文件',
    progress: '⏳ 已用 3 秒',
    steps: [
      { tool: 'bash', ok: true },
      { tool: 'read', ok: false }
    ],
    tools: {
      count: 2,
      failed: 1,
      minMs: 3000,
      slow: [{ tool: 'bash', ok: true, ms: 8000, running: false }]
    },
    runId: 'r_1',
    streaming: true
  }) as Card
  assert.equal(card.config?.streaming_mode, true)
  assert.ok(card.config?.streaming_config)
  const ids = card.body.elements.map((element) => element.element_id)
  assert.deepEqual(ids, ['progress', 'steps', 'content', 'stop'])
  assert.equal(card.body.elements[1]?.tag, 'collapsible_panel')
  assert.equal(card.body.elements.at(-1)?.element_id, 'stop')
  assert.deepEqual(card.body.elements.at(-1)?.behaviors, [{ type: 'callback', value: { action: 'stop', runId: 'r_1' } }])
})

test('execution panel counts this turn and lists the slow calls', () => {
  const browser = (slow: { tool: string; ok: boolean; ms: number; running: boolean }[]) => {
    const card = buildRunCard({
      status: 'running',
      progress: '⏳ 已用 20 秒',
      steps: [{ tool: 'bash', ok: true }],
      tools: { count: 7, failed: 2, slow, minMs: 3000 },
      runId: 'r_2',
      streaming: false
    }) as Card & { body: { elements: { element_id?: string; header?: { title?: { content?: string } }; elements?: { content?: string }[] }[] } }
    const panel = card.body.elements.find((element) => element.element_id === 'steps')
    return panel as { header?: { title?: { content?: string } }; elements?: { content?: string }[] }
  }
  const panel = browser([
    { tool: 'bash', ok: true, ms: 12_000, running: false },
    { tool: 'grep', ok: false, ms: 4000, running: true }
  ])
  assert.equal(panel.header?.title?.content, '**执行过程 · 本回合 7 步 · 2 个失败 · 慢调用 2 条**')
  assert.equal(panel.elements?.[0]?.content, '1. `bash` · 12 秒\n2. `grep` · 4 秒 · 进行中 ✗')
  const quiet = browser([])
  assert.equal(quiet.header?.title?.content, '**执行过程 · 本回合 7 步 · 2 个失败**')
  assert.equal(quiet.elements?.[0]?.content, '本回合没有超过 3 秒 的调用')
})

test('a finished card stops streaming and drops the button', () => {
  const card = buildRunCard({
    status: 'done',
    body: '都改完了。',
    footer: 'orca-feishu-bridge · pi · 12 秒',
    runId: 'r_1',
    streaming: false
  }) as Card
  assert.equal(card.config?.streaming_mode, false)
  const ids = card.body.elements.map((element) => element.element_id)
  assert.deepEqual(ids, ['content', 'footer'])
  assert.equal(card.header?.template, 'green')
})

test('error and timeout cards use their own colour', () => {
  assert.equal((buildRunCard({ status: 'error' }) as Card).header?.template, 'red')
  assert.equal((buildRunCard({ status: 'timeout' }) as Card).header?.template, 'orange')
  assert.equal((buildRunCard({ status: 'stopped' }) as Card).header?.template, 'grey')
})

test('a notice card always has a body element', () => {
  const card = buildNoticeCard({ title: '排队中' }) as Card
  assert.equal(card.body.elements.length, 1)
  assert.equal(card.body.elements[0]?.tag, 'markdown')
})

test('the footer names the workspace, agent, duration and session', () => {
  const footer = runFooter({
    workspaceName: 'orca-feishu-bridge',
    agent: 'pi',
    startedAt: 0,
    endedAt: 65_000,
    sessionId: 'orca_session_id:abc'
  })
  assert.ok(footer.includes('orca-feishu-bridge'))
  assert.ok(footer.includes('pi'))
  assert.ok(footer.includes('1 分 5 秒'))
  assert.ok(footer.includes('会话 abc'), footer)
})
