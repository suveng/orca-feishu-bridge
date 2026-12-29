import { assert, test } from 'orca/testing'
import {
  byteLength,
  formatDateTime,
  formatStamp,
  clipMiddle,
  clipMiddleBytes,
  formatDuration,
  oneLine,
  parseList
} from './text.ts'

test('clips by bytes so CJK text cannot overflow a Feishu card', () => {
  const text = '报错'.repeat(4000) // 8000 characters, 24000 bytes
  assert.equal(byteLength(text), 24_000)
  const clipped = clipMiddleBytes(text, 9_000)
  assert.ok(byteLength(clipped) <= 9_000 + 200, `got ${byteLength(clipped)} bytes`)
  assert.ok(clipped.startsWith('报错'))
  assert.ok(clipped.endsWith('报错'))
  assert.ok(clipped.includes('中间省略'))
})

test('leaves text that already fits untouched', () => {
  assert.equal(clipMiddleBytes('hello', 100), 'hello')
  assert.equal(clipMiddle('hello', 100, 100), 'hello')
})

test('clips by characters for one-line summaries', () => {
  assert.equal(oneLine('  a   b\nc ', 20), 'a b c')
  assert.equal(oneLine('x'.repeat(30), 5), 'xxxx…')
})

test('stamps a conversation by local date and minute', () => {
  const at = new Date(2026, 11, 29, 17, 28, 31).getTime()
  assert.equal(formatStamp(at), '202612291728')
  assert.equal(formatDateTime(at), '2026-12-29 17:28')
})

test('formats durations the way cards show them', () => {
  assert.equal(formatDuration(0), '0 秒')
  assert.equal(formatDuration(65_000), '1 分 5 秒')
})

test('splits and dedupes comma separated lists', () => {
  assert.deepEqual(parseList('日报, 部署 ，日报\nci'), ['日报', '部署', 'ci'])
  assert.deepEqual(parseList(''), [])
})
