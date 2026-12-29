import { assert, test } from 'orca/testing'
import { jsonSafe } from './json.ts'

test('drops undefined fields instead of sending them', () => {
  const value = { a: 1, b: undefined, c: { d: undefined, e: 'x' }, f: [1, undefined, 'z'] }
  assert.deepEqual(JSON.parse(JSON.stringify(jsonSafe(value))), jsonSafe(value))
  assert.deepEqual(jsonSafe(value), { a: 1, c: { e: 'x' }, f: [1, null, 'z'] })
})

test('keeps a status object that only has its required fields', () => {
  const status = { state: 'off', since: 1, detail: undefined, readyAt: undefined }
  assert.deepEqual(jsonSafe(status), { state: 'off', since: 1 })
})

test('turns non-finite numbers into null', () => {
  assert.deepEqual(jsonSafe({ a: Number.NaN, b: Number.POSITIVE_INFINITY }), { a: null, b: null })
})
