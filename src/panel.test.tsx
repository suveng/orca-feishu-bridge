import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel.tsx'
import type { BotView, Snapshot } from './shared/types.ts'

function botView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'b1',
    name: 'Orca 助手',
    appId: 'cli_test',
    domain: 'feishu',
    enabled: true,
    workspaceId: 'folder:1',
    agent: null,
    model: null,
    effort: null,
    groupTrigger: 'mention',
    keywords: [],
    allowSenders: [],
    allowChats: [],
    sessionScope: 'thread',
    systemPrompt: '',
    createdAt: 0,
    secretSet: true,
    status: { state: 'connected', since: 0 },
    botName: 'Orca',
    botOpenId: 'ou_bot',
    ...overrides
  }
}

function fixture(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    bots: [botView()],
    bindings: [],
    runs: [],
    logs: [],
    stats: { turns: 3, errors: 0 },
    pluginVersion: '0.1.0',
    pluginCommit: 'abc1234',
    workspaces: [{ id: 'folder:1', name: 'app', path: '/code/app', branch: 'main', kind: 'folder', hostId: 'local' }],
    agents: [{ id: 'pi', name: 'Pi' }],
    settings: {
      defaultAgent: 'pi',
      turnTimeoutSec: 1800,
      maxConcurrent: 3,
      pollIntervalMs: 1500,
      cardStreaming: true,
      notifyNeedsInput: true,
      debugLog: false
    },
    orcaVersion: '1.4.324',
    focusedWorkspace: { id: 'folder:1', name: 'app', path: '/code/app', remote: false },
    register: null,
    ...overrides
  }
}

let view: TestPanel | undefined
afterEach(() => {
  view?.unmount()
  view = undefined
})

test('draws the bots it is given and shows the connection state', async () => {
  const data = fixture()
  view = await mount(panel, {
    host: mockHost({ requests: { 'bridge.snapshot': () => data } })
  })
  assert.ok(view.find({ text: 'Feishu Agent Bridge' }))
  // Card titles are props, not text: the status badge is the visible proof the bot was drawn.
  assert.ok(view.find({ text: '已连接' }))
  assert.ok(view.find({ text: '刷新' }))
  assert.deepEqual(view.errors, [])
})

test('saves a new bot and refreshes the list', async () => {
  let saved: unknown = null
  let snapshotCalls = 0
  const data = fixture()
  view = await mount(panel, {
    host: mockHost({
      requests: {
        'bridge.snapshot': () => {
          snapshotCalls += 1
          return data
        },
        'bot.save': (input) => {
          saved = input
          return { ok: true, id: 'b2' }
        }
      }
    })
  })

  await view.press({ text: '编辑' })
  await view.type({ label: '显示名称' }, '新机器人', { replace: true })
  await view.type({ label: 'App ID' }, 'cli_new', { replace: true })
  await view.type({ label: 'App Secret' }, 'secret_new', { replace: true })
  await view.press({ text: '保存' })

  assert.ok(saved)
  // Orca refuses an `undefined` field in a plugin request: what we send must be plain JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved)
  const draft = (saved as { draft: { name: string; appId: string; appSecret?: string } }).draft
  assert.equal(draft.name, '新机器人')
  assert.equal(draft.appId, 'cli_new')
  assert.equal(draft.appSecret, 'secret_new')
  assert.ok(snapshotCalls >= 2)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('an unnamed app-creation link omits the name instead of sending undefined', async () => {
  const inputs: unknown[] = []
  view = await mount(panel, {
    host: mockHost({
      requests: {
        'bridge.snapshot': () => fixture(),
        'bot.register.start': (input) => {
          inputs.push(input)
          return { ok: true, url: 'https://example.com/confirm' }
        }
      }
    })
  })
  // The form lives on the apps tab: open it from a bot card, then start a blank one.
  await view.press({ text: '编辑' })
  await view.press({ label: '新建' })
  await view.press({ label: '生成应用创建链接' })
  assert.equal(inputs.length, 1)
  const sent = inputs[0] as Record<string, unknown>
  assert.deepEqual(Object.keys(sent), ['domain'])
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), sent)
})

test('shows an empty state before the first bot exists', async () => {
  const data = fixture({ bots: [] })
  view = await mount(panel, {
    host: mockHost({ requests: { 'bridge.snapshot': () => data } })
  })
  assert.ok(view.find({ type: 'EmptyState' }))
})
