/**
 * Sends the files an answer points at.
 *
 * The prompt asks the agent to put a local absolute path alone on a line; this module turns those
 * lines into Feishu messages. Everything is fenced, because the answer is only half trusted: a file
 * has to exist, be a regular file, live under the turn's workspace or the OS temp dir, and stay
 * under the size limit. A path the agent invented, or one pointing at `~/.ssh`, is dropped.
 */
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { FeishuApi, FeishuTarget } from '../feishu/api.ts'

export type OutboundFile = {
  path: string
  name: string
  kind: 'image' | 'file'
  bytes: number
}

/** Most files one answer may attach; more than this is a list, not a delivery. */
export const MAX_OUTBOUND = 3
export const MAX_OUTBOUND_BYTES = 20 * 1024 * 1024

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.tiff'])
const MAX_PATH_LENGTH = 400

/**
 * Absolute paths that sit alone on a line: the prompt asks for exactly this shape, and a path
 * mixed into prose is not a file the person asked for.
 */
export function outboundPaths(text: string, limit = MAX_OUTBOUND): string[] {
  const found: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw
      .trim()
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .split('`')
      .join('')
      .replace(/^"|"$/g, '')
      .trim()
    if (!line.startsWith('/') || line.length > MAX_PATH_LENGTH) continue
    if (line.startsWith('//') || line.includes('://')) continue
    if (found.includes(line)) continue
    found.push(line)
    if (found.length >= limit) break
  }
  return found
}

type FsLike = {
  realpath: (target: string) => Promise<string>
  stat: (target: string) => Promise<{ isFile: () => boolean; size: number }>
}

/** Keeps the files that really are deliverable, with their resolved paths. */
export async function resolveOutbound(
  text: string,
  roots: string[],
  fs: FsLike = { realpath, stat }
): Promise<OutboundFile[]> {
  const candidates = outboundPaths(text)
  if (candidates.length === 0) return []
  const fences: string[] = []
  for (const root of roots) {
    if (!root) continue
    const resolved = await fs.realpath(root).catch(() => null)
    if (resolved) fences.push(resolved)
  }
  if (fences.length === 0) return []

  const files: OutboundFile[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const resolved = await fs.realpath(candidate).catch(() => null)
    if (!resolved || seen.has(resolved)) continue
    if (!fences.some((fence) => resolved === fence || resolved.startsWith(`${fence}${path.sep}`))) continue
    const info = await fs.stat(resolved).catch(() => null)
    if (!info?.isFile() || info.size === 0 || info.size > MAX_OUTBOUND_BYTES) continue
    seen.add(resolved)
    const extension = path.extname(resolved).toLowerCase()
    files.push({
      path: resolved,
      name: path.basename(resolved),
      kind: IMAGE_EXTENSIONS.has(extension) ? 'image' : 'file',
      bytes: info.size
    })
  }
  return files
}

/**
 * Uploads and sends each file as its own Feishu message. One failure never sinks the others: the
 * answer already went out, and a file that will not upload is a log line, not a lost turn.
 */
export async function sendOutbound(
  api: Pick<FeishuApi, 'uploadFile' | 'uploadImage' | 'send' | 'sendFile'>,
  target: FeishuTarget,
  files: OutboundFile[],
  log: (message: string) => void,
  read: (target: string) => Promise<Uint8Array> = readFile
): Promise<number> {
  let sent = 0
  for (const file of files) {
    try {
      const bytes = await read(file.path)
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      if (file.kind === 'image') {
        const imageKey = await api.uploadImage(buffer, file.name)
        await api.send(target, 'image', { image_key: imageKey })
      } else {
        const fileKey = await api.uploadFile(buffer, file.name)
        await api.sendFile(target, fileKey)
      }
      sent += 1
      log(`附件已发出 ${file.name}（${file.bytes} 字节）`)
    } catch (error) {
      log(`附件发送失败 ${file.name}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return sent
}

/** The line the card shows when files went out below it. */
export function outboundNote(count: number): string {
  if (count <= 0) return ''
  return count === 1 ? '已附 1 个文件（见下面的消息）' : `已附 ${count} 个文件（见下面的消息）`
}
