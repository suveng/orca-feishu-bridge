/**
 * Keeps watching an Orca chat after its turn ended.
 *
 * `agent wait` reports the end of the turn it tracked, not the end of the conversation: a chat
 * woken by a finished subagent or a reminder keeps writing. The follower polls the transcript and
 * hands every new assistant message to `deliver`, once.
 */
import type { OrcaReadResult } from '../orca/cli.ts'
import { finalAnswer, turnAnswer } from './rules.ts'

export type FollowTarget = { chatId: string } | { replyToMessageId: string }

export type FollowEntry = {
  botId?: string
  key: string
  sessionId: string
  baseline: string
  lastSent: string
  target: FollowTarget
  startedAt: number
  lastOutputAt: number
}

export type SessionFollowerDeps = {
  read: (sessionId: string) => Promise<OrcaReadResult>
  deliver: (entry: FollowEntry, text: string) => Promise<void>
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

  watch(input: { key: string; sessionId: string | null; baseline: string; target: FollowTarget }): boolean {
    if (!input.sessionId) return false
    const at = this.now()
    this.entries.set(input.key, {
      key: input.key,
      sessionId: input.sessionId,
      baseline: input.baseline,
      lastSent: '',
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

  /** Picks a persisted watch list back up after the worker restarted. */
  restore(entries: readonly FollowEntry[]): number {
    const now = this.now()
    const idleMs = this.deps.idleMs ?? 4 * 60_000
    const maxMs =
      typeof this.deps.maxMs === 'function' ? this.deps.maxMs() : (this.deps.maxMs ?? 30 * 60_000)
    let restored = 0
    for (const entry of entries) {
      if (!entry?.sessionId || !entry.key) continue
      if (now - entry.lastOutputAt > idleMs || now - entry.startedAt > maxMs) continue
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
      const idleMs = this.deps.idleMs ?? 4 * 60_000
      const maxMs =
        typeof this.deps.maxMs === 'function' ? this.deps.maxMs() : (this.deps.maxMs ?? 30 * 60_000)
      for (const entry of [...this.entries.values()]) {
        if (now - entry.lastOutputAt > idleMs || now - entry.startedAt > maxMs) {
          this.entries.delete(entry.key)
          this.deps.log?.(`follow ${entry.key} expired`)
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
