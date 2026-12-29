import { assert, test } from 'orca/testing'
import { SessionFollower, type FollowEntry } from './follow.ts'
import type { OrcaReadEntry, OrcaReadResult } from '../orca/cli.ts'

function message(text: string): OrcaReadEntry {
  return { kind: 'message', role: 'assistant', text }
}

function readOf(entries: OrcaReadEntry[]): () => Promise<OrcaReadResult> {
  return async () => ({ sessionId: 's1', state: 'done', entries, limited: false })
}

test('delivers the first new answer once and remembers it', async () => {
  const sent: string[] = []
  let transcript: OrcaReadEntry[] = [message('第一段')]
  const follower = new SessionFollower({
    read: async () => ({ sessionId: 's1', state: 'done', entries: transcript, limited: false }),
    deliver: async (_entry: FollowEntry, text: string) => void sent.push(text)
  })
  follower.watch({ key: 'p2p:c1', sessionId: 's1', baseline: '第一段', target: { chatId: 'c1' } })
  await follower.tick()
  assert.deepEqual(sent, [])

  transcript = [...transcript, message('子任务回来了')]
  await follower.tick()
  await follower.tick()
  assert.deepEqual(sent, ['子任务回来了'])
})

test('stops after the idle window without new output', async () => {
  let now = 0
  const sent: string[] = []
  const follower = new SessionFollower({
    read: readOf([message('a')]),
    deliver: async (_entry, text) => void sent.push(text),
    now: () => now,
    idleMs: 1000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: 'a', target: { chatId: 'c1' } })
  now = 2000
  await follower.tick()
  assert.equal(follower.size, 0)
  assert.deepEqual(sent, [])
})

test('a chat without a session is not followed', async () => {
  const follower = new SessionFollower({ read: readOf([]), deliver: async () => undefined })
  assert.equal(follower.watch({ key: 'k', sessionId: null, baseline: '', target: { chatId: 'c1' } }), false)
  assert.equal(follower.size, 0)
})

test('worker state changes are reported and stable state is not repeated', async () => {
  const reports: string[] = []
  let counts = { total: 3, running: 3, done: 0, failed: 0 }
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    readWorkers: async () => counts,
    deliverWorkers: async (_entry, value) => void reports.push(`${value.running}/${value.total}`),
    now: () => 0
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: '', target: { chatId: 'c' }, runIds: ['run_1'] })
  await follower.tick()
  await follower.tick()
  assert.deepEqual(reports, ['3/3'])
  counts = { total: 3, running: 1, done: 2, failed: 0 }
  await follower.tick()
  assert.deepEqual(reports, ['3/3', '1/3'])
})

test('a persisted watch list is picked up again after a restart', async () => {
  const follower = new SessionFollower({
    read: readOf([message('a')]),
    deliver: async () => undefined,
    now: () => 1000
  })
  const restored = follower.restore([
    {
      key: 'p2p:c1',
      sessionId: 's1',
      baseline: 'a',
      lastSent: '',
      target: { chatId: 'c1' },
      startedAt: 500,
      lastOutputAt: 900
    }
  ])
  assert.equal(restored, 1)
  assert.deepEqual(follower.keys(), ['p2p:c1'])
})

test('an expired persisted watch is not restored', async () => {
  const follower = new SessionFollower({ read: readOf([]), deliver: async () => undefined, now: () => 10 * 60_000 })
  assert.equal(
    follower.restore([
      {
        key: 'k',
        sessionId: 's1',
        baseline: '',
        lastSent: '',
        target: { chatId: 'c1' },
        startedAt: 0,
        lastOutputAt: 0
      }
    ]),
    0
  )
})

test('a watch can be stopped by key', async () => {
  const follower = new SessionFollower({ read: readOf([]), deliver: async () => undefined })
  follower.watch({ key: 'k', sessionId: 's1', baseline: '', target: { chatId: 'c1' } })
  follower.stop('k')
  assert.equal(follower.size, 0)
})
