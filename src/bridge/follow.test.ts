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
    idleMs: 1000,
    maxMs: 1000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: 'a', target: { chatId: 'c1' } })
  now = 2000
  await follower.tick()
  assert.equal(follower.size, 0)
  assert.deepEqual(sent, [])
})

test('the answer a turn already delivered is not repeated as a follow-up', async () => {
  let now = 0
  const sent: string[] = []
  const answer = '第一段\n\n第二段'
  // The follow reads a shorter window than the turn did, so the baseline cannot be subtracted.
  const follower = new SessionFollower({
    read: readOf([message('第二段')]),
    deliver: async (_entry, text) => void sent.push(text),
    now: () => now
  })
  follower.watch({
    key: 'k',
    sessionId: 's1',
    baseline: answer,
    lastSent: answer,
    target: { chatId: 'c1' }
  })
  await follower.tick()
  now = 4000
  await follower.tick()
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
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    now: () => 10 * 60_000,
    maxMs: 60_000
  })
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

test('a Run whose worker counts keep moving is followed past every silence limit', async () => {
  let now = 0
  let counts = { total: 2, running: 2, done: 0, failed: 0 }
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    readWorkers: async () => counts,
    deliverWorkers: async () => undefined,
    now: () => now,
    idleMs: 1000,
    maxMs: 2000,
    hardMaxMs: 10_000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: '', target: { chatId: 'c' }, runIds: ['run_1'] })
  await follower.tick()
  for (let step = 1; step <= 5; step += 1) {
    now = step * 8000
    counts = step % 2 === 0 ? { total: 2, running: 1, done: 1, failed: 0 } : { total: 2, running: 2, done: 0, failed: 0 }
    await follower.tick()
    assert.equal(follower.size, 1, `step ${step}`)
  }
})

test('a Run whose worker counts never move is dropped and the chat is told', async () => {
  let now = 0
  const givenUp: string[] = []
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    readWorkers: async () => ({ total: 2, running: 1, done: 1, failed: 0 }),
    deliverWorkers: async () => undefined,
    giveUp: async (entry) => void givenUp.push(entry.key),
    now: () => now,
    idleMs: 1000,
    maxMs: 2000,
    hardMaxMs: 10_000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: '', target: { chatId: 'c' }, runIds: ['run_1'] })
  await follower.tick()
  now = 9000
  await follower.tick()
  assert.equal(follower.size, 1)
  now = 11_000
  await follower.tick()
  assert.equal(follower.size, 0)
  assert.deepEqual(givenUp, ['k'])
})

test('a Run that cannot be read is treated as ended instead of running forever', async () => {
  let now = 0
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    readWorkers: async () => null,
    deliverWorkers: async () => undefined,
    now: () => now,
    idleMs: 5000,
    maxMs: 5000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: '', target: { chatId: 'c' }, runIds: ['run_1'] })
  await follower.tick()
  now = 6000
  await follower.tick()
  assert.equal(follower.size, 0)
})

test('the tail counts from the last activity, not from the turn end', async () => {
  let now = 0
  let counts = { total: 2, running: 1, done: 1, failed: 0 }
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    readWorkers: async () => counts,
    deliverWorkers: async () => undefined,
    now: () => now,
    idleMs: 1000,
    maxMs: 5000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: '', target: { chatId: 'c' }, runIds: ['run_1'] })
  await follower.tick()

  counts = { total: 2, running: 0, done: 2, failed: 0 }
  now = 4000
  await follower.tick()
  now = 8000
  await follower.tick()
  assert.equal(follower.size, 1)
  now = 9500
  await follower.tick()
  assert.equal(follower.size, 0)
})

test('a Run started after the turn is picked up while one chat is active', async () => {
  let now = 0
  let runs = [{ id: 'run_1' }]
  const reports: string[] = []
  const follower = new SessionFollower({
    read: readOf([message('a')]),
    deliver: async () => undefined,
    listRuns: async () => runs,
    runsEveryTicks: 1,
    readWorkers: async (ids) => ({ total: ids.length, running: ids.length, done: 0, failed: 0 }),
    deliverWorkers: async (_entry, counts) => void reports.push(`${counts.running}/${counts.total}`),
    now: () => now,
    idleMs: 1000,
    maxMs: 5000
  })
  follower.watch({ key: 'k', sessionId: 's1', baseline: 'a', target: { chatId: 'c' }, runIds: ['run_1'] })
  await follower.tick()
  assert.deepEqual(reports, ['1/1'])

  // The agent wakes up and dispatches a second batch, writing about it first.
  now = 1000
  runs = [{ id: 'run_2' }, { id: 'run_1' }]
  await follower.tick()
  assert.deepEqual(follower.keys(), ['k'])
  now = 2000
  await follower.tick()
  assert.deepEqual(reports, ['1/1', '2/2'])
})

test('a new Run is not attributed when several chats are active', async () => {
  let now = 0
  let runs = [{ id: 'run_1' }]
  const reports: string[] = []
  const follower = new SessionFollower({
    read: readOf([message('a')]),
    deliver: async () => undefined,
    listRuns: async () => runs,
    runsEveryTicks: 1,
    readWorkers: async (ids) => ({ total: ids.length, running: ids.length, done: 0, failed: 0 }),
    deliverWorkers: async (_entry, counts) => void reports.push(`${counts.running}/${counts.total}`),
    now: () => now
  })
  follower.watch({ key: 'a', sessionId: 's1', baseline: 'a', target: { chatId: 'c1' }, runIds: ['run_1'] })
  follower.watch({ key: 'b', sessionId: 's2', baseline: 'a', target: { chatId: 'c2' }, runIds: ['run_9'] })
  await follower.tick()
  runs = [{ id: 'run_2' }, { id: 'run_1' }]
  now = 1000
  await follower.tick()
  const snap = follower.snapshot()
  assert.deepEqual(snap.find((entry) => entry.key === 'a')?.runIds, ['run_1'])
  assert.deepEqual(snap.find((entry) => entry.key === 'b')?.runIds, ['run_9'])
})

test('a restored watch with running workers survives the restart', async () => {
  const follower = new SessionFollower({
    read: readOf([]),
    deliver: async () => undefined,
    now: () => 60 * 60_000,
    idleMs: 1000,
    maxMs: 2000
  })
  const restored = follower.restore([
    {
      key: 'k',
      sessionId: 's1',
      baseline: '',
      lastSent: '',
      target: { chatId: 'c' },
      runIds: ['run_1'],
      lastWorkers: { total: 2, running: 1, done: 1, failed: 0 },
      startedAt: 0,
      lastOutputAt: 0
    }
  ])
  assert.equal(restored, 1)
})
