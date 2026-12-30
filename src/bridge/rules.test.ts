import { assert, test } from 'orca/testing'
import type { BotConfig, InboundMessage } from '../shared/types.ts'
import {
  answerSinceLastPrompt,
  attachmentTitle,
  summarizeWorkers,
  buildPrompt,
  compactSteps,
  finalAnswer,
  groupTrigger,
  parseCommand,
  recentTools,
  sessionKey,
  slowCalls,
  trackTools,
  turnAnswer
} from './rules.ts'

function bot(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'b1',
    name: 'Orca',
    appId: 'cli_1',
    domain: 'feishu',
    enabled: true,
    workspaceId: null,
    agent: null,
    model: null,
    effort: null,
    groupTrigger: 'mention',
    keywords: [],
    allowSenders: [],
    allowChats: [],
    sessionScope: 'auto',
    systemPrompt: '',
    createdAt: 0,
    ...overrides
  }
}

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    botId: 'b1',
    eventId: 'e1',
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'group',
    senderOpenId: 'ou_user',
    senderType: 'user',
    mentions: [],
    text: '看看这个',
    attachments: [],
    createTime: 0,
    messageType: 'text',
    ...overrides
  }
}

test('separates direct chats, shared groups and topic threads', () => {
  assert.equal(sessionKey(bot(), { chatType: 'p2p', chatId: 'oc_1' }), 'p2p:oc_1')
  // A normal group shares one session even when the message answers another one.
  assert.equal(sessionKey(bot(), { chatType: 'group', chatId: 'oc_1', threadId: 'omt_9' }, 'group'), 'group:oc_1')
  assert.equal(sessionKey(bot(), { chatType: 'group', chatId: 'oc_1' }, 'group'), 'group:oc_1')
  // A topic group answers each topic on its own.
  assert.equal(sessionKey(bot(), { chatType: 'group', chatId: 'oc_1', threadId: 'omt_9' }, 'topic'), 'thread:oc_1:omt_9')
  assert.equal(sessionKey(bot(), { chatType: 'group', chatId: 'oc_1', messageId: 'om_7' }, 'topic'), 'thread:oc_1:om_7')
  // Forced scopes override what the chat is.
  assert.equal(
    sessionKey(bot({ sessionScope: 'chat' }), { chatType: 'group', chatId: 'oc_1', threadId: 'omt_9' }, 'topic'),
    'group:oc_1'
  )
  assert.equal(
    sessionKey(bot({ sessionScope: 'thread' }), { chatType: 'group', chatId: 'oc_1', threadId: 'omt_9' }, 'group'),
    'thread:oc_1:omt_9'
  )
})

test('group policy: mention, keyword, open, thread continuation', () => {
  const context = { botOpenId: 'ou_bot', botName: 'Orca' }
  assert.equal(groupTrigger(bot(), message(), context).handle, false)
  assert.equal(
    groupTrigger(bot(), message({ mentions: [{ key: '@_user_1', openId: 'ou_bot' }] }), context).handle,
    true
  )
  assert.equal(
    groupTrigger(bot(), message({ mentions: [{ key: '@_user_1', openId: 'ou_other' }] }), context).handle,
    false
  )
  assert.equal(groupTrigger(bot({ keywords: ['日报'] }), message({ text: '出个日报' }), context).reason, 'keyword:日报')
  assert.equal(groupTrigger(bot({ groupTrigger: 'open' }), message(), context).handle, true)
  assert.equal(groupTrigger(bot(), message({ parentId: 'om_parent' }), context).reason, 'thread-reply')
})

test('parses slash commands and ignores unknown ones', () => {
  assert.deepEqual(parseCommand('/new'), { name: 'new' })
  assert.deepEqual(parseCommand('/stop'), { name: 'stop' })
  assert.deepEqual(parseCommand('/agent pi'), { name: 'agent', arg: 'pi' })
  assert.deepEqual(parseCommand('/agent'), { name: 'help' })
  assert.equal(parseCommand('/unknown'), null)
  assert.equal(parseCommand('hello'), null)
})

test('by default the Orca chat sees only what the person wrote', () => {
  const prompt = buildPrompt({
    bot: bot({ systemPrompt: '用 pnpm。' }),
    isNewSession: true,
    workspacePath: '/code/app',
    branch: 'main',
    question: '跑一下测试',
    senderName: '小明',
    attachments: [{ path: '/tmp/a.png', name: 'a.png', kind: 'image' }],
    quoted: { sender: null, text: '刚才那个报错' },
    inGroup: true
  })
  assert.ok(prompt.startsWith('用 pnpm。'))
  assert.ok(prompt.includes('跑一下测试'))
  assert.ok(!prompt.includes('[飞书 · Orca 桥接]'))
  assert.ok(!prompt.includes('/code/app'))
  assert.ok(prompt.includes('/tmp/a.png'))
  assert.ok(prompt.includes('刚才那个报错'))
})

test('a compact or full preamble is opt-in', () => {
  const compact = buildPrompt({
    bot: bot(),
    isNewSession: false,
    workspacePath: '/code/app',
    question: '继续',
    attachments: [],
    quoted: null,
    inGroup: false,
    preamble: 'compact'
  })
  assert.ok(compact.startsWith('[飞书] 回复会发进飞书卡片'))
  assert.ok(compact.endsWith('继续'))

  const full = buildPrompt({
    bot: bot(),
    isNewSession: true,
    workspacePath: '/code/app',
    branch: 'main',
    question: '继续',
    attachments: [],
    quoted: null,
    inGroup: false,
    preamble: 'full'
  })
  assert.ok(full.includes('[飞书 · Orca 桥接]'))
  assert.ok(full.includes('/code/app'))
})

test('reads the answer and tool names out of a transcript window', () => {
  const entries = [
    { kind: 'message', role: 'user', text: '跑测试' },
    { kind: 'tool', name: 'bash' },
    { kind: 'message', role: 'assistant', text: '都过了。' }
  ]
  assert.equal(finalAnswer(entries), '都过了。')
  assert.deepEqual(recentTools(entries), [{ tool: 'bash', ok: true }])
  assert.equal(finalAnswer([{ kind: 'other' }]), '')
})

test('only the newest turn counts when a run is picked back up', () => {
  const entries = [
    { kind: 'message', role: 'user', text: '第一问' },
    { kind: 'message', role: 'assistant', text: '第一答' },
    { kind: 'tool', name: 'bash' },
    { kind: 'message', role: 'user', text: '第二问' },
    { kind: 'message', role: 'assistant', text: '第二答' }
  ]
  assert.equal(answerSinceLastPrompt(entries), '第二答')
  assert.equal(answerSinceLastPrompt([{ kind: 'message', role: 'assistant', text: '只有答' }]), '只有答')
})

test('workers are counted as running, done or failed', () => {
  assert.deepEqual(
    summarizeWorkers([
      { state: 'running' },
      { state: 'succeeded' },
      { state: 'failed' },
      { state: 'queued' }
    ]),
    { total: 4, running: 2, done: 1, failed: 1 }
  )
  assert.deepEqual(summarizeWorkers([]), { total: 0, running: 0, done: 0, failed: 0 })
})

test('a stopped or exited worker is not counted as running', () => {
  assert.deepEqual(
    summarizeWorkers([
      { state: 'stopped', liveness: 'exited' },
      { state: 'running', liveness: 'exited' },
      { state: 'blocked', liveness: 'live' }
    ]),
    { total: 3, running: 1, done: 2, failed: 0 }
  )
  // Without a liveness field the state decides, as before.
  assert.deepEqual(summarizeWorkers([{ state: 'stopped' }]), { total: 1, running: 0, done: 1, failed: 0 })
})

test('repeats collapse and failures keep a mark', () => {
  const steps = [
    { tool: 'bash', ok: true },
    { tool: 'bash', ok: true },
    { tool: 'bash', ok: false },
    { tool: 'read', ok: true }
  ]
  assert.equal(compactSteps(steps), 'bash ×3 ✗ · read')
  assert.deepEqual(recentTools([{ kind: 'tool', name: 'bash', state: 'failed' }]), [{ tool: 'bash', ok: false }])
})

test('steps are counted per turn, not per chat', () => {
  // Ten steps in the first ask and two in the second: the second card must not say 12.
  const entries = [
    { kind: 'message', role: 'user', text: '消息 1' },
    ...Array.from({ length: 10 }, () => ({ kind: 'tool', name: 'bash', state: 'completed' })),
    { kind: 'message', role: 'assistant', text: '好了' },
    { kind: 'message', role: 'user', text: '消息 2' },
    { kind: 'tool', name: 'read', state: 'completed' },
    { kind: 'tool', name: 'bash', state: 'running' }
  ]
  assert.equal(recentTools(entries).length, 2)
  assert.deepEqual(recentTools(entries, '消息 2'), [
    { tool: 'read', ok: true },
    { tool: 'bash', ok: true, running: true }
  ])
  // A later message from somebody else does not steal this turn's steps.
  assert.equal(recentTools([...entries, { kind: 'message', role: 'user', text: '消息 3' }], '消息 2').length, 2)
})

test('slow calls are the longest first, and a running call counts its time so far', () => {
  let calls = trackTools([], [{ tool: 'bash', ok: true, running: true }], 0)
  calls = trackTools(calls, [{ tool: 'bash', ok: true }], 8000)
  calls = trackTools(calls, [{ tool: 'bash', ok: true }, { tool: 'grep', ok: true, running: true }], 9000)
  calls = trackTools(calls, [{ tool: 'bash', ok: true }, { tool: 'grep', ok: false }], 16_000)
  calls = trackTools(
    calls,
    [{ tool: 'bash', ok: true }, { tool: 'grep', ok: false }, { tool: 'node', ok: true }],
    16_500
  )
  // 16.9 s is when the card would be drawn: the still-running `node` call has only run 0.4 s.
  assert.deepEqual(slowCalls(calls, 3000, 6, 16_900), [
    { tool: 'bash', ok: true, ms: 8000, running: false },
    { tool: 'grep', ok: false, ms: 7000, running: false }
  ])
  assert.deepEqual(slowCalls(calls, 7500, 6, 16_900).map((call) => call.tool), ['bash'])
  // A call still running counts its time so far, so a stuck tool shows up where it hurts.
  assert.deepEqual(slowCalls(trackTools([], [{ tool: 'bash', ok: true, running: true }], 0), 3000, 6, 5000), [
    { tool: 'bash', ok: true, ms: 5000, running: true }
  ])
  assert.equal(slowCalls(calls, 0, 6, 16_900).length, 3)
})

test('a message that is only an attachment is titled by its file', () => {
  assert.equal(attachmentTitle([{ name: 'default.txt', kind: 'file' }]), '📎 default.txt')
  assert.equal(
    attachmentTitle([
      { name: 'a.txt', kind: 'file' },
      { name: 'b.zip', kind: 'file' }
    ]),
    '📎 a.txt 等 2 个'
  )
  assert.equal(attachmentTitle([{ name: 'image-1.png', kind: 'image' }]), '🖼 image-1.png')
  assert.equal(attachmentTitle([], 2), '（2 个附件）')
  assert.equal(attachmentTitle([]), '（空消息）')
})

test('a follow-up answer excludes what the session already said', () => {
  const history = [
    { kind: 'message', role: 'user', text: '第一问' },
    { kind: 'message', role: 'assistant', text: '第一答' }
  ]
  const baseline = finalAnswer(history)
  assert.equal(baseline, '第一答')
  assert.equal(turnAnswer(history, baseline), '')
  assert.equal(
    turnAnswer([...history, { kind: 'message', role: 'user', text: '第二问' }, { kind: 'message', role: 'assistant', text: '第二答' }], baseline),
    '第二答'
  )
  // A shifted window cannot be subtracted, so the newest message wins…
  assert.equal(turnAnswer([{ kind: 'message', role: 'assistant', text: '新答' }], baseline), '新答')
  // …unless the newest message is already part of what we delivered: the window moved, the chat
  // did not grow. That is what re-sent a whole answer as 续报 right after the turn card.
  assert.equal(turnAnswer([{ kind: 'message', role: 'assistant', text: '第一答' }], baseline), '')
  assert.equal(turnAnswer([{ kind: 'message', role: 'assistant', text: '前一段' }, { kind: 'message', role: 'assistant', text: '第一答' }], baseline), '')
})
