/** Turning raw `im.message.receive_v1` payloads into one `InboundMessage`. Pure, so it is tested. */
import type { InboundAttachment, InboundMention, InboundMessage } from '../shared/types.ts'

type AnyRecord = Record<string, unknown>

function asRecord(value: unknown): AnyRecord | null {
  return typeof value === 'object' && value !== null ? (value as AnyRecord) : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseJson(text: string | undefined): AnyRecord | null {
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return asRecord(parsed)
  } catch {
    return null
  }
}

function textOfPostNode(node: AnyRecord): string {
  const tag = asString(node.tag)
  switch (tag) {
    case 'text':
      return asString(node.text) ?? ''
    case 'a': {
      const text = asString(node.text) ?? asString(node.href) ?? ''
      const href = asString(node.href)
      return href && href !== text ? `${text} (${href})` : text
    }
    case 'at': {
      const name = asString(node.user_name) ?? asString(node.user_id) ?? ''
      return name ? `@${name}` : ''
    }
    case 'code_block':
    case 'code':
      return asString(node.text) ?? ''
    case 'img':
      return '[图片]'
    case 'media':
      return '[视频]'
    case 'file':
      return asString(node.file_name) ?? '[文件]'
    case 'emotion':
      return ''
    default:
      return asString(node.text) ?? ''
  }
}

/** Text carried by a message body, for the message types the bridge understands. */
export function extractTextFromContent(messageType: string, rawContent: string | undefined): string {
  const content = parseJson(rawContent)
  if (messageType === 'text') return asString(content?.text) ?? ''
  if (messageType === 'post') {
    const rows = Array.isArray(content?.content) ? (content.content as unknown[]) : []
    const title = asString(content?.title) ?? ''
    const lines: string[] = []
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const line = row
        .map((node) => {
          const record = asRecord(node)
          return record ? textOfPostNode(record) : ''
        })
        .join('')
      if (line) lines.push(line)
    }
    return [title, ...lines].filter(Boolean).join('\n')
  }
  if (messageType === 'file') return asString(content?.file_name) ?? ''
  if (messageType === 'media') return asString(content?.file_name) ?? ''
  if (messageType === 'audio') return ''
  if (messageType === 'image') return ''
  if (messageType === 'sticker') return ''
  if (messageType === 'interactive') {
    // A user replying to a card: keep every human-readable string, in order, minus the JSON keys.
    const found: string[] = []
    const walk = (value: unknown, depth: number): void => {
      if (depth > 12 || found.join(' ').length > 4000) return
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1)
        return
      }
      const record = asRecord(value)
      if (!record) return
      for (const [key, item] of Object.entries(record)) {
        if (typeof item === 'string') {
          if ((key === 'content' || key === 'text') && item.trim()) found.push(item.trim())
        } else {
          walk(item, depth + 1)
        }
      }
    }
    walk(content, 0)
    return [...new Set(found)].join('\n')
  }
  return asString(content?.text) ?? ''
}

/** Attachments declared by a message body. Images use `image_key`, everything else `file_key`. */
export function extractAttachments(messageType: string, rawContent: string | undefined): InboundAttachment[] {
  const content = parseJson(rawContent)
  if (!content) return []
  if (messageType === 'image') {
    const key = asString(content.image_key)
    return key ? [{ kind: 'image', fileKey: key }] : []
  }
  if (messageType === 'file') {
    const key = asString(content.file_key)
    return key ? [{ kind: 'file', fileKey: key, name: asString(content.file_name) }] : []
  }
  if (messageType === 'audio') {
    const key = asString(content.file_key)
    return key ? [{ kind: 'audio', fileKey: key, name: 'audio.opus' }] : []
  }
  if (messageType === 'media') {
    const key = asString(content.file_key)
    return key ? [{ kind: 'media', fileKey: key, name: asString(content.file_name) }] : []
  }
  if (messageType === 'post') {
    // A rich post can carry more than an `img` node: a file or a video dropped into the composer
    // arrives with its own `file_key`, and dropping it runs the turn without the attachment.
    const out: InboundAttachment[] = []
    // A caption on a file is a post too, and Feishu keeps those files at the top level of the
    // body (`files[]`), never in a paragraph: `{"content":[[{"tag":"text"…}]],"files":[…]}``.
    const files = Array.isArray(content.files) ? (content.files as unknown[]) : []
    for (const item of files) {
      const record = asRecord(item)
      const key = asString(record?.file_key)
      // A folder has no download; letting it through only logs a failure.
      if (!record || !key || record.is_folder === true) continue
      out.push({ kind: 'file', fileKey: key, name: asString(record.file_name) })
    }
    const rows = Array.isArray(content.content) ? (content.content as unknown[]) : []
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      for (const node of row) {
        const record = asRecord(node)
        if (!record) continue
        const imageKey = asString(record.image_key)
        if (imageKey && asString(record.tag) !== 'media') {
          out.push({ kind: 'image', fileKey: imageKey })
          continue
        }
        const fileKey = asString(record.file_key)
        if (!fileKey) continue
        const tag = asString(record.tag)
        const kind: InboundAttachment['kind'] = tag === 'media' ? 'media' : tag === 'audio' ? 'audio' : 'file'
        out.push({ kind, fileKey, name: asString(record.file_name) })
      }
    }
    return out
  }
  return []
}

export function parseMentions(raw: unknown): InboundMention[] {
  if (!Array.isArray(raw)) return []
  const out: InboundMention[] = []
  for (const item of raw) {
    const record = asRecord(item)
    const key = asString(record?.key)
    if (!record || !key) continue
    const id = asRecord(record.id)
    out.push({
      key,
      openId: asString(id?.open_id) ?? asString(record.id) ?? undefined,
      name: asString(record.name)
    })
  }
  return out
}

/** Removes the `@_user_1` placeholders, keeping anything the user actually typed. */
export function stripMentionKeys(text: string, mentions: InboundMention[]): string {
  let out = text
  for (const mention of mentions) {
    out = out.split(mention.key).join(' ').split(mention.key.slice(1)).join(' ')
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

export function isBotMentioned(mentions: InboundMention[], botOpenId: string | null): boolean {
  if (mentions.length === 0) return false
  if (!botOpenId) return true
  return mentions.some((mention) => mention.openId === botOpenId)
}

/**
 * One line describing an inbound event's shape for the debug log: message type, post node tags and
 * the object keys it carried. Keys and tags only — never the text or the file/image keys.
 */
export function describeInboundEvent(raw: unknown): string {
  const root = asRecord(raw)
  const event = asRecord(root?.event) ?? root
  const message = asRecord(event?.message)
  const content = parseJson(asString(message?.content))
  const tags = new Set<string>()
  const keys = new Set<string>()
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4) return
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1)
      return
    }
    const record = asRecord(value)
    if (!record) return
    for (const [key, item] of Object.entries(record)) {
      keys.add(key)
      if (key === 'tag' && typeof item === 'string') tags.add(item)
      else if (typeof item !== 'string') walk(item, depth + 1)
    }
  }
  walk(content, 0)
  const type = asString(message?.message_type) ?? 'unknown'
  const sender = asString(asRecord(event?.sender)?.sender_type) ?? 'user'
  const id = asString(message?.message_id) ?? ''
  const parts = [`type=${type}`, `sender=${sender}`]
  if (tags.size > 0) parts.push(`tags=[${[...tags].join(',')}]`)
  if (keys.size > 0) parts.push(`keys=[${[...keys].join(',')}]`)
  parts.push(`id=…${id.slice(-6)}`)
  return parts.join(' ')
}

/**
 * Reads one event. Returns null for anything that is not a user message the bridge should see
 * (no message body, or a message sent by an app/bot).
 */
export function parseInboundMessage(raw: unknown, botId: string): InboundMessage | null {
  const root = asRecord(raw)
  if (!root) return null
  const event = asRecord(root.event) ?? root
  const message = asRecord(event.message)
  const sender = asRecord(event.sender)
  if (!message) return null

  const messageId = asString(message.message_id)
  const chatId = asString(message.chat_id)
  const messageType = asString(message.message_type) ?? 'unknown'
  if (!messageId || !chatId) return null

  const senderType = asString(sender?.sender_type) ?? 'user'
  if (senderType !== 'user') return null

  const senderId = asRecord(sender?.sender_id)
  const header = asRecord(root.header)
  const mentions = parseMentions(message.mentions)
  const text = stripMentionKeys(extractTextFromContent(messageType, asString(message.content)), mentions)
  const threadId = asString(message.thread_id) ?? asString(message.root_id)

  return {
    botId,
    eventId: asString(header?.event_id) ?? messageId,
    messageId,
    chatId,
    chatType: asString(message.chat_type) === 'p2p' ? 'p2p' : 'group',
    threadId,
    rootId: asString(message.root_id),
    parentId: asString(message.parent_id),
    senderOpenId: asString(senderId?.open_id) ?? '',
    senderType,
    mentions,
    text,
    attachments: extractAttachments(messageType, asString(message.content)),
    createTime: Number(asString(message.create_time) ?? Date.now()),
    messageType
  }
}
