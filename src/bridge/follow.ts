/**
 * Keeps watching an Orca chat after its turn ended.
 *
 * `agent wait` reports the end of the turn it tracked, not the end of the conversation: a chat
 * woken by a finished subagent or a reminder keeps writing. The follower polls the transcript and
 * hands every new assistant message to `deliver`, once.
 */
import type { OrcaReadResult } from '../orca/cli.ts'
import { finalAnswer, turnAnswer, type WorkerCounts } from './rules.ts'

export type FollowTarget = { chatId: string } | { replyToMessageId: string }

export type FollowEntry = {
  botId?: string
  key: string
  /** Orchestration runs this turn dispatched workers into; their state keeps being reported. */
  runIds?: string[]
  lastWorkers?: WorkerCounts
  sessionId: string
  baseline: string
  lastSent: string
  target: FollowTarget
  startedAt: number
  lastOutputAt: number
  /** When every worker of the followed Runs stopped; the max lifetime is measured from here. */
  workersEndedAt?: number
}

export type SessionFollowerDeps = {
  read: (sessionId: string) => Promise<OrcaReadResult>
  deliver: (entry: FollowEntry, text: string) => Promise<void>
  /** Reads the worker counts of the runs a turn dispatched into. */
  readWorkers?: (runIds: string[]) => Promise<WorkerCounts | null>
  /** Reports a worker start/finish change. */
  deliverWorkers?: (entry: FollowEntry, counts: WorkerCounts) => Promise<void>
  now?: () => number
  /** Dropped after this long without new output. */
  idleMs?: number
  /** Never followed for longer than this, even while output keeps coming. */
  maxMs?: number | (() => number)
  log?: (message: string) => void
  /** Called whenever the watch list changes, so the caller can persist it. */
  onChange?: () => void
}

export class SessionFollower {
  private readonly entries = new Map<string, FollowEntry>()
  private readonly deps: SessionFollowerDeps
  private ticking = false

  constructor(deps: SessionFollowerDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  get size(): number {
    return this.entries.size
  }

  keys(): string[] {
    return [...this.entries.keys()]
  }

  watch(input: {
    key: string
    sessionId: string | null
    baseline: string
    target: FollowTarget
    runIds?: string[]
  }): boolean {
    if (!input.sessionId) return false
    const at = this.now()
    this.entries.set(input.key, {
      key: input.key,
      sessionId: input.sessionId,
      baseline: input.baseline,
      lastSent: '',
      runIds: input.runIds ?? [],
      target: input.target,
      startedAt: at,
      lastOutputAt: at
    })
    this.deps.log?.(`follow ${input.key} → ${input.sessionId}`)
    this.deps.onChange?.()
    return true
  }

  stop(key: string): void {
    if (this.entries.delete(key)) this.deps.onChange?.()
  }

  stopAll(persist = true): void {
    if (this.entries.size === 0) return
    this.entries.clear()
    if (persist) this.deps.onChange?.()
  }

  snapshot(): FollowEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }))
  }

  private maxMs(): number {
    return typeof this.deps.maxMs === 'function' ? this.deps.maxMs() : (this.deps.maxMs ?? 30 * 60_000)
  }

  /** A Run that still has workers running is alive: no idle or lifetime limit applies to it. */
  private runningWorkers(entry: FollowEntry): boolean {
    return (entry.runIds?.length ?? 0) > 0 && (entry.lastWorkers?.running ?? 0) > 0
  }

  /** Why this entry is done, or null while it should keep being watched. */
  private expired(entry: FollowEntry, now: number): string | null {
    if (this.runningWorkers(entry)) return null
    const idleMs = this.deps.idleMs ?? 4 * 60_000
    if (now - entry.lastOutputAt > idleMs) return 'idle'
    if (now - (entry.workersEndedAt ?? entry.startedAt) > this.maxMs()) return 'max'
    return null
  }

  /** Picks a persisted watch list back up after the worker restarted. */
  restore(entries: readonly FollowEntry[]): number {
    const now = this.now()
    let restored = 0
    for (const entry of entries) {
      if (!entry?.sessionId || !entry.key) continue
      if (this.expired(entry, now)) continue
      this.entries.set(entry.key, { ...entry })
      restored += 1
    }
    return restored
  }

  /** One poll round; the caller owns the timer so the worker controls its cadence. */
  async tick(): Promise<void> {
    if (this.ticking || this.entries.size === 0) return
    this.ticking = true
    try {
      const now = this.now()
      for (const entry of [...this.entries.values()]) {
        // Read the workers first: a Run that is still running outlives every follow limit, and on
        // the first tick after a turn ends the worker counts are not known yet.
        if (entry.runIds && entry.runIds.length > 0 && this.deps.readWorkers) {
          try {
            const counts = await this.deps.readWorkers(entry.runIds)
            if (counts && counts.total > 0) {
              const before = entry.lastWorkers
              const changed =
                !before ||
                before.running !== counts.running ||
                before.done !== counts.done ||
                before.failed !== counts.failed
              if (changed) {
                entry.lastWorkers = counts
                // The lifetime limit starts when the last worker stops, not when the turn ended.
                if (counts.running > 0) delete entry.workersEndedAt
                else if (entry.workersEndedAt === undefined) entry.workersEndedAt = this.now()
                entry.lastOutputAt = this.now()
                await this.deps.deliverWorkers?.(entry, counts)
                this.deps.onChange?.()
              }
            }
          } catch (error) {
            this.deps.log?.(`follow workers failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const expired = this.expired(entry, now)
        if (expired) {
          this.entries.delete(entry.key)
          this.deps.log?.(`follow ${entry.key} expired (${expired})`)
          this.deps.onChange?.()
          continue
        }
        try {
          const read = await this.deps.read(entry.sessionId)
          const fresh = turnAnswer(read.entries, entry.baseline)
          if (!fresh) continue
          entry.baseline = finalAnswer(read.entries)
          entry.lastOutputAt = this.now()
          if (fresh === entry.lastSent) continue
          entry.lastSent = fresh
          await this.deps.deliver(entry, fresh)
          // Persist `lastSent` too, or a restart would deliver the same text again.
          this.deps.onChange?.()
        } catch (error) {
          this.deps.log?.(`follow ${entry.key} read failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      this.ticking = false
    }
  }
}
