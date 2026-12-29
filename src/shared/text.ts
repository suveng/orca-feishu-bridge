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

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** `202612291728`: the compact local stamp the conversation list shows. */
export function formatStamp(ms: number): string {
  const at = new Date(ms)
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}${pad(at.getHours())}${pad(at.getMinutes())}`
}

/** `2026-12-29 17:28` for a detail row. */
export function formatDateTime(ms: number): string {
  const at = new Date(ms)
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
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

/** Feishu caps one card at about 30 KB of JSON, and Chinese is 3 bytes a character. */
export const CARD_BODY_MAX_BYTES = 16_000
/** While a turn runs the card is refreshed often, so it carries a smaller window. */
export const RUNNING_BODY_MAX_BYTES = 9_000
/** Longer answers go out as a card summary plus a `reply.md` file. */
export const ANSWER_FILE_AFTER_BYTES = 24_000

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Keeps the head and the tail within a byte budget. Cutting by characters would overflow the
 * card limit for CJK text, so the cut points are found by walking the byte length down.
 */
export function clipMiddleBytes(text: string, maxBytes: number, headShare = 0.6): string {
  if (byteLength(text) <= maxBytes) return text
  const headBytes = Math.max(1, Math.floor(maxBytes * Math.min(0.9, Math.max(0.1, headShare))))
  const tailBytes = Math.max(1, maxBytes - headBytes)
  const head = sliceByBytes(text, headBytes, true)
  const tail = sliceByBytes(text, tailBytes, false)
  const omitted = text.length - head.length - tail.length
  return `${head}\n\n…（中间省略 ${Math.max(0, omitted)} 字）…\n\n${tail}`
}

function sliceByBytes(text: string, maxBytes: number, fromStart: boolean): string {
  const encoder = new TextEncoder()
  if (encoder.encode(text).length <= maxBytes) return text
  // Binary search the largest slice that fits, so a surrogate pair is never split.
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const slice = fromStart ? text.slice(0, mid) : text.slice(text.length - mid)
    if (encoder.encode(slice).length <= maxBytes) low = mid
    else high = mid - 1
  }
  return fromStart ? text.slice(0, low) : text.slice(text.length - low)
}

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
