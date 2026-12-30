import { assert, test } from 'orca/testing'
import {
  MAX_OUTBOUND_BYTES,
  outboundNote,
  outboundPaths,
  resolveOutbound,
  sendOutbound,
  type OutboundFile
} from './files.ts'

test('only paths that sit alone on a line count', () => {
  const text = [
    '报告写好了，见下面：',
    '',
    '`/Users/me/proj/report.md`',
    '- /Users/me/proj/chart.png',
    '1. /Users/me/proj/data.csv',
    '顺便看看 /Users/me/proj/other.md 也行',
    'https://example.com/a.png',
    '//cdn.example.com/x.png',
    '/Users/me/proj/report.md'
  ].join('\n')
  assert.deepEqual(outboundPaths(text), [
    '/Users/me/proj/report.md',
    '/Users/me/proj/chart.png',
    '/Users/me/proj/data.csv'
  ])
})

test('extraction is capped so one answer cannot become a file dump', () => {
  const text = ['/a/1', '/a/2', '/a/3', '/a/4', '/a/5'].join('\n')
  assert.equal(outboundPaths(text).length, 3)
})

test('a path outside the workspace and the temp dir is dropped', async () => {
  const fs = fakeFs({
    '/Users/me/proj/ok.png': { size: 10 },
    '/Users/me/.ssh/id_rsa': { size: 10 },
    '/tmp/orca/out.md': { size: 10 }
  })
  const files = await resolveOutbound(
    ['/Users/me/proj/ok.png', '/Users/me/.ssh/id_rsa', '/tmp/orca/out.md'].join('\n'),
    ['/Users/me/proj', '/tmp/orca'],
    fs
  )
  assert.deepEqual(
    files.map((file) => file.name),
    ['ok.png', 'out.md']
  )
  assert.equal(files[0].kind, 'image')
  assert.equal(files[1].kind, 'file')
})

test('a directory, an empty file, a missing path and an oversized file are all dropped', async () => {
  const fs = fakeFs({
    '/w/dir': { size: 0, isFile: false },
    '/w/empty.md': { size: 0 },
    '/w/huge.zip': { size: MAX_OUTBOUND_BYTES + 1 }
  })
  const files = await resolveOutbound(
    ['/w/dir', '/w/empty.md', '/w/huge.zip', '/w/missing.txt'].join('\n'),
    ['/w'],
    fs
  )
  assert.deepEqual(files, [])
})

test('a symlink that escapes the workspace is refused after resolving', async () => {
  const fs = fakeFs({ '/w/report.md': { size: 5 }, '/etc/passwd': { size: 5 } })
  fs.aliases.set('/w/link.md', '/etc/passwd')
  const files = await resolveOutbound(['/w/link.md'].join('\n'), ['/w'], fs)
  assert.deepEqual(files, [])
})

test('no workspace root means nothing is sent', async () => {
  const fs = fakeFs({ '/w/a.png': { size: 3 } })
  assert.deepEqual(await resolveOutbound('/w/a.png', [], fs), [])
})

test('each file is sent on its own and one failure does not stop the rest', async () => {
  const sent: string[] = []
  const logs: string[] = []
  const api = {
    uploadFile: async () => 'file_key',
    uploadImage: async () => 'image_key',
    send: async (_target: unknown, msgType: string, content: { image_key?: string }) => {
      sent.push(`${msgType}:${content.image_key ?? ''}`)
      return 'm1'
    },
    sendFile: async (_target: unknown, fileKey: string) => {
      sent.push(`file:${fileKey}`)
      return 'm2'
    }
  }
  const files: OutboundFile[] = [
    { path: '/w/broken.png', name: 'broken.png', kind: 'image', bytes: 3 },
    { path: '/w/ok.md', name: 'ok.md', kind: 'file', bytes: 3 }
  ]
  const count = await sendOutbound(
    api,
    { chatId: 'c' },
    files,
    (message) => void logs.push(message),
    async (target) => {
      if (target.includes('broken')) throw new Error('EACCES')
      return new Uint8Array([1, 2, 3])
    }
  )
  assert.equal(sent.length, 1)
  assert.equal(count, 1)
  assert.ok(logs.some((line) => line.includes('broken.png')))
})

test('the note only appears when something was attached', () => {
  assert.equal(outboundNote(0), '')
  assert.ok(outboundNote(1).includes('1'))
  assert.ok(outboundNote(3).includes('3'))
})

/** A tiny fake filesystem: listed paths exist, their parents are directories, aliases are symlinks. */
function fakeFs(entries: Record<string, { size: number; isFile?: boolean }>) {
  const aliases = new Map<string, string>()
  const dirs = new Set<string>(['/'])
  const rememberParents = (target: string) => {
    let parent = target
    while (parent.length > 1) {
      parent = parent.slice(0, parent.lastIndexOf('/')) || '/'
      dirs.add(parent)
    }
  }
  for (const target of Object.keys(entries)) rememberParents(target)
  return {
    aliases,
    async realpath(target: string): Promise<string> {
      const resolved = aliases.get(target) ?? target
      if (!entries[resolved] && !dirs.has(resolved)) throw new Error('ENOENT')
      return resolved
    },
    async stat(target: string) {
      const entry = entries[target]
      if (!entry) {
        if (dirs.has(target)) return { isFile: () => false, size: 0 }
        throw new Error('ENOENT')
      }
      return { isFile: () => entry.isFile ?? true, size: entry.size }
    }
  }
}
