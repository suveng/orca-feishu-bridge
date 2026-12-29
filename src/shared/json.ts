/**
 * Plugin request answers must be plain JSON: a value holding `undefined`, `NaN` or a function is
 * refused by Orca ("answered with a non-JSON value") before the panel ever sees it.
 */
export function jsonSafe<T>(value: T): T {
  if (value === null || value === undefined) return null as T
  if (typeof value === 'number') return (Number.isFinite(value) ? value : null) as T
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item)) as T
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue
      if (typeof item === 'function') continue
      out[key] = jsonSafe(item)
    }
    return out as T
  }
  return null as T
}
