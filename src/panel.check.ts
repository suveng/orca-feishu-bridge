// `orca plugin check` renders the panel once per scenario on a stand-in host, so the states worth
// looking at are visible without a real Feishu app.
import { defineCheck } from 'orca/testing'
import type { Snapshot } from './shared/types.ts'

const ready: Snapshot = {
  bots: [
    {
      id: 'b1',
      name: 'Orca 助手',
      appId: 'cli_a1b2c3d4e5f60001',
      domain: 'feishu',
      enabled: true,
      workspaceId: 'folder:1',
      agent: 'pi',
      model: null,
      effort: null,
      groupTrigger: 'mention',
      keywords: ['日报'],
      allowSenders: [],
      allowChats: [],
      sessionScope: 'auto',
      systemPrompt: '',
      createdAt: 0,
      secretSet: true,
      status: { state: 'connected', since: 0 },
      botName: 'Orca',
      botOpenId: 'ou_bot'
    },
    {
      id: 'b2',
      name: 'Lark 备用',
      appId: 'cli_lark',
      domain: 'lark',
      enabled: false,
      workspaceId: null,
      agent: null,
      model: null,
      effort: null,
      groupTrigger: 'open',
      keywords: [],
      allowSenders: [],
      allowChats: [],
      sessionScope: 'chat',
      systemPrompt: '',
      createdAt: 0,
      secretSet: false,
      status: { state: 'off', since: 0 },
      botName: null,
      botOpenId: null
    }
  ],
  bindings: [
    {
      botId: 'b1',
      key: 'thread:oc_1:omt_9',
      title: '运营&项目沟通 · omt_9',
      chatId: 'oc_1',
      threadId: 'omt_9',
      workspaceId: 'folder:1',
      workspacePath: '/Users/me/code/app',
      agent: 'pi',
      orcaSessionId: 'e570d0c4-a396-44b3-a02b-1b06d8227839',
      createdAt: new Date(2026, 11, 29, 17, 28).getTime(),
      lastUsedAt: new Date(2026, 11, 29, 17, 31).getTime(),
      turns: 4
    }
  ],
  runs: [
    {
      id: 'r_1',
      botId: 'b1',
      chatId: 'oc_1',
      messageId: 'om_1',
      sessionKey: 'thread:oc_1:omt_9',
      question: '帮我把这个登录页的报错修一下，顺便补个测试',
      state: 'done',
      startedAt: 0,
      endedAt: 65_000,
      workspaceName: 'app',
      agent: 'pi',
      via: 'send',
      answerChars: 512
    }
  ],
  logs: [
    { at: 0, level: 'info', scope: 'bot', message: 'Orca 助手: 长连接就绪' },
    { at: 0, level: 'warn', scope: 'bridge', message: '读取工作区失败 timeout' }
  ],
  stats: { turns: 12, errors: 1, lastError: '读取工作区失败 timeout' },
  workspaces: [{ id: 'folder:1', name: 'app', path: '/Users/me/code/app', branch: 'main', kind: 'folder', hostId: 'local' }],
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
  pluginVersion: '0.1.0',
  pluginCommit: 'abc1234',
  focusedWorkspace: { id: 'folder:1', name: 'app', path: '/Users/me/code/app', remote: false },
  register: null
}

export default defineCheck({
  empty: { requests: { 'bridge.snapshot': () => ({ ...ready, bots: [], bindings: [], runs: [], logs: [], stats: { turns: 0, errors: 0 } }) } },
  ready: { requests: { 'bridge.snapshot': () => ready } },
  // The 会话 tab is where a binding's name, kind and creation stamp show up.
  conversations: {
    persisted: { plugin: { tab: 'bindings' } },
    requests: { 'bridge.snapshot': () => ready }
  }
})
