/** Small pure helpers shared by the bridge and its tests. */

export function truncate(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, max)
  return `${text.slice(0, max - 1)}…`
}

/** Keep the head and the tail of a long answer, eliding the middle. */
export function clipMiddle(text: string, head: number, tail: number): string {
  if (text.length <= head + tail + 8) return text
  return `${text.slice(0, head)}\n\n…（中间省略 ${text.length - head - tail} 字）…\n\n${text.slice(-tail)}`
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes === 0) return `${seconds} 秒`
  return `${minutes} 分 ${seconds} 秒`
}

/** One line, collapsed whitespace, cut at `max` characters. */
export function oneLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max)
}

/** `a, b ,c` → `['a','b','c']`, dropping blanks and duplicates. */
export function parseList(value: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const piece of value.split(/[,，\s]+/)) {
    const item = piece.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(finish, ms)
    function finish(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/** Feishu caps a card message at roughly 30 KB of JSON; markdown is budgeted well below it. */
export const CARD_BODY_MAX = 18_000
/** Longer answers go out as a card summary plus a `reply.md` file. */
export const ANSWER_FILE_AFTER = 20_000

export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

export function boolSetting(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}
