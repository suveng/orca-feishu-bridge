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
  /** Orchestration runs this turn dispatched into, plus the ones the chat started afterwards. */
  runIds?: string[]
  lastWorkers?: WorkerCounts
  sessionId: string
  baseline: string
  lastSent: string
  target: FollowTarget
  startedAt: number
  lastOutputAt: number
  /** Last time the worker counts moved; a Run that never moves goes stale from here. */
  workersChangedAt?: number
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
  /** How long after the last output the follow ends (the width of the tail). */
  maxMs?: number | (() => number)
  /** Lists every orchestration Run, so a Run the chat starts after the turn is picked up too. */
  listRuns?: () => Promise<{ id: string }[]>
  /** Ticks between Run discoveries; 5 by default (one `run-list` every few seconds). */
  runsEveryTicks?: number
  /** A Run whose workers never move is dropped after this long. */
  hardMaxMs?: number | (() => number)
  /** Told once when a watch is dropped while its workers still claimed to run. */
  giveUp?: (entry: FollowEntry, minutes: number) => Promise<void>
  log?: (message: string) => void
  /** Called whenever the watch list changes, so the caller can persist it. */
  onChange?: () => void
}

/** How recent a chat's activity must be for a brand new Run to be attributed to it. */
const ATTRIBUTION_MS = 15_000
/** Keep the run list bounded: a long chat can dispatch many Runs. */
export const MAX_RUNS = 6

export class SessionFollower {
  private readonly entries = new Map<string, FollowEntry>()
  private readonly deps: SessionFollowerDeps
  private ticking = false
  private ticks = 0
  /** Every Run id seen so far; filled on the first read so old Runs are never attributed. */
  private knownRuns: Set<string> | null = null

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
    /** Text already delivered for this baseline, so the first tick cannot repeat it. */
    lastSent?: string
  }): boolean {
    if (!input.sessionId) return false
    const at = this.now()
    this.entries.set(input.key, {
      key: input.key,
      sessionId: input.sessionId,
      baseline: input.baseline,
      lastSent: input.lastSent ?? '',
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

  private hardMaxMs(): number {
    if (typeof this.deps.hardMaxMs === 'function') return this.deps.hardMaxMs()
    if (this.deps.hardMaxMs !== undefined) return this.deps.hardMaxMs
    return 3 * this.maxMs()
  }

  /** A Run that still has workers running is alive: no idle or tail limit applies to it. */
  private runningWorkers(entry: FollowEntry): boolean {
    return (entry.runIds?.length ?? 0) > 0 && (entry.lastWorkers?.running ?? 0) > 0
  }

  /** Why this entry is done, or null while it should keep being watched. */
  private expired(entry: FollowEntry, now: number): 'idle' | 'stuck' | null {
    if (this.runningWorkers(entry)) {
      // Workers still claim to run. That is fine as long as the counts move at all: a Run whose
      // counts never change for a long time is not coming back, and would otherwise be watched forever.
      const since = entry.workersChangedAt ?? entry.startedAt
      return now - since > this.hardMaxMs() ? 'stuck' : null
    }
    const silenceMs = Math.max(this.deps.idleMs ?? 4 * 60_000, this.maxMs())
    return now - entry.lastOutputAt > silenceMs ? 'idle' : null
  }

  /** Picks a persisted watch list back up after the worker restarted. */
  restore(entries: readonly FollowEntry[]): number {
    const now = this.now()
    let restored = 0
    for (const entry of entries) {
      if (!entry?.sessionId || !entry.key) continue
      // A restored watch gets a fresh staleness window: it was alive when it was persisted.
      const copy = { ...entry }
      if (this.runningWorkers(copy)) copy.workersChangedAt = now
      if (this.expired(copy, now)) continue
      this.entries.set(copy.key, copy)
      restored += 1
    }
    return restored
  }

  /**
   * Picks up a Run the chat started after its turn ended (a finished worker woke the agent, it
   * dispatched more). Orca fences per-session Run lookup (`run-current --from` refuses a foreign
   * caller) and `run-list` carries no coordinator, so the only attribution available is activity:
   * a Run that appears while exactly one watched chat is writing belongs to that chat.
   */
  private async discoverRuns(): Promise<void> {
    const listRuns = this.deps.listRuns
    if (!listRuns) return
    const every = Math.max(1, this.deps.runsEveryTicks ?? 5)
    if (this.knownRuns && this.ticks % every !== 0) return
    let ids: string[]
    try {
      ids = (await listRuns()).map((run) => run.id).filter((id): id is string => Boolean(id))
    } catch (error) {
      this.deps.log?.(`follow run-list failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!this.knownRuns) {
      this.knownRuns = new Set(ids)
      this.deps.log?.(`follow runs baseline ${ids.length}`)
      return
    }
    const fresh = ids.filter((id) => !this.knownRuns?.has(id))
    for (const id of ids) this.knownRuns.add(id)
    if (fresh.length === 0) return
    const now = this.now()
    const active = [...this.entries.values()].filter((entry) => now - entry.lastOutputAt <= ATTRIBUTION_MS)
    if (active.length !== 1) {
      this.deps.log?.(`follow runs ${fresh.join(',')} unattributed (${active.length} active chats)`)
      return
    }
    const entry = active[0]
    entry.runIds = [...new Set([...(entry.runIds ?? []), ...fresh])].slice(-MAX_RUNS)
    entry.workersChangedAt = now
    entry.lastOutputAt = now
    this.deps.log?.(`follow ${entry.key} 纳入 ${fresh.join(',')}`)
    this.deps.onChange?.()
  }

  /** One poll round; the caller owns the timer so the worker controls its cadence. */
  async tick(): Promise<void> {
    if (this.ticking || this.entries.size === 0) return
    this.ticking = true
    try {
      this.ticks += 1
      await this.discoverRuns()
      const now = this.now()
      for (const entry of [...this.entries.values()]) {
        // Read the workers first: a Run that is still running outlives every follow limit, and on
        // the first tick after a turn ends the worker counts are not known yet.
        if (entry.runIds && entry.runIds.length > 0 && this.deps.readWorkers) {
          try {
            // A Run that cannot be read is gone (deleted, or its environment moved): stop counting
            // it as running, or the watch would never end.
            const counts = (await this.deps.readWorkers(entry.runIds)) ?? {
              total: entry.lastWorkers?.total ?? 0,
              running: 0,
              done: entry.lastWorkers?.done ?? 0,
              failed: entry.lastWorkers?.failed ?? 0
            }
            const before = entry.lastWorkers
            const changed =
              !before ||
              before.running !== counts.running ||
              before.done !== counts.done ||
              before.failed !== counts.failed ||
              before.total !== counts.total
            if (changed) {
              entry.lastWorkers = counts
              entry.workersChangedAt = this.now()
              entry.lastOutputAt = this.now()
              await this.deps.deliverWorkers?.(entry, counts)
              this.deps.onChange?.()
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
          if (expired === 'stuck') {
            await this.deps
              .giveUp?.(entry, Math.round(this.hardMaxMs() / 60_000))
              .catch((error: unknown) =>
                this.deps.log?.(`follow give-up card failed: ${error instanceof Error ? error.message : String(error)}`)
              )
          }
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
