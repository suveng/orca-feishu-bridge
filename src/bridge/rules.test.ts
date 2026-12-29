import { assert, test } from 'orca/testing'
import type { BotConfig, InboundMessage } from '../shared/types.ts'
import {
  answerSinceLastPrompt,
  summarizeWorkers,
  buildPrompt,
  compactSteps,
  finalAnswer,
  groupTrigger,
  parseCommand,
  recentTools,
  sessionKey,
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

test('first prompt carries the protocol, later ones do not', () => {
  const first = buildPrompt({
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
  assert.ok(first.includes('[飞书 · Orca 桥接]'))
  assert.ok(first.includes('用 pnpm。'))
  assert.ok(first.includes('/code/app'))
  assert.ok(first.includes('小明在飞书说：'))
  assert.ok(first.includes('/tmp/a.png'))
  assert.ok(first.includes('刚才那个报错'))

  const later = buildPrompt({
    bot: bot(),
    isNewSession: false,
    workspacePath: '/code/app',
    question: '继续',
    attachments: [],
    quoted: null,
    inGroup: false
  })
  assert.ok(later.startsWith('[飞书] 继续上面的对话。'))
  assert.ok(!later.includes('[机器人附加指令]'))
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
  // A shifted window cannot be subtracted, so the newest message wins.
  assert.equal(turnAnswer([{ kind: 'message', role: 'assistant', text: '新答' }], baseline), '新答')
})
