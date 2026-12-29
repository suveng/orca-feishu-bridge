import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { BridgeStore } from './store.ts'
import type { RunRecord } from '../shared/types.ts'

/** A stand-in host that refuses any storage value that is not plain JSON, as Orca does. */
function fakeOrca(): { orca: OrcaWorkerApi; data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  const orca = {
    storage: {
      get: async (key: string) => (data.has(key) ? data.get(key) : null),
      set: async (key: string, value: unknown) => {
        assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `storage ${key} is not plain JSON`)
        data.set(key, value)
      },
      delete: async (key: string) => void data.delete(key),
      keys: async () => [...data.keys()],
      onDidChange: () => ({ dispose() {} })
    },
    secrets: {
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
      protection: async () => ({ status: 'os-keyring' })
    },
    log: () => undefined
  }
  return { orca: orca as unknown as OrcaWorkerApi, data }
}

const run: RunRecord = {
  id: 'r_1',
  botId: 'b_1',
  chatId: 'oc_1',
  threadId: undefined,
  messageId: 'om_1',
  sessionKey: 'p2p:oc_1',
  question: '111',
  state: 'launching',
  startedAt: 1,
  endedAt: undefined,
  orcaSessionId: undefined,
  error: undefined
}

test('a run record with optional fields unset is still storable', async () => {
  const { orca, data } = fakeOrca()
  const store = new BridgeStore(orca)
  await store.load()
  await store.recordRun(run)
  const stored = data.get('runs') as RunRecord[]
  assert.equal(stored[0]?.id, 'r_1')
  assert.equal('threadId' in (stored[0] ?? {}), false)
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), stored)
})

test('bindings drop unset thread ids the same way', async () => {
  const { orca, data } = fakeOrca()
  const store = new BridgeStore(orca)
  await store.load()
  await store.upsertBinding({
    botId: 'b_1',
    key: 'p2p:oc_1',
    chatId: 'oc_1',
    threadId: undefined,
    workspaceId: 'folder:1',
    workspacePath: '/code/app',
    agent: 'pi',
    orcaSessionId: 's_1',
    createdAt: 1,
    lastUsedAt: 1,
    turns: 1
  })
  assert.deepEqual(JSON.parse(JSON.stringify(data.get('bindings'))), data.get('bindings'))
})
