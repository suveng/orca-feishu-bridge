import { assert, test } from 'orca/testing'
import {
  describeInboundEvent,
  extractAttachments,
  extractTextFromContent,
  isBotMentioned,
  parseInboundMessage,
  stripMentionKeys
} from './parse.ts'

const BOT_OPEN_ID = 'ou_bot'

function event(overrides: {
  messageType?: string
  content?: string
  chatType?: string
  mentions?: unknown[]
  senderType?: string
  threadId?: string
  parentId?: string
  messageId?: string
}): unknown {
  return {
    schema: '2.0',
    header: { event_id: 'evt_1', event_type: 'im.message.receive_v1' },
    event: {
      sender: {
        sender_id: { open_id: 'ou_user' },
        sender_type: overrides.senderType ?? 'user'
      },
      message: {
        message_id: overrides.messageId ?? 'om_1',
        chat_id: 'oc_1',
        chat_type: overrides.chatType ?? 'p2p',
        message_type: overrides.messageType ?? 'text',
        content: overrides.content ?? JSON.stringify({ text: 'hello' }),
        mentions: overrides.mentions ?? [],
        create_time: '1700000000000',
        thread_id: overrides.threadId,
        parent_id: overrides.parentId
      }
    }
  }
}

test('reads a plain text message', () => {
  const message = parseInboundMessage(event({}), 'b1')
  assert.ok(message)
  assert.equal(message.messageId, 'om_1')
  assert.equal(message.chatType, 'p2p')
  assert.equal(message.text, 'hello')
  assert.equal(message.senderOpenId, 'ou_user')
  assert.deepEqual(message.attachments, [])
})

test('drops messages sent by another app', () => {
  assert.equal(parseInboundMessage(event({ senderType: 'app' }), 'b1'), null)
})

test('strips mention placeholders and keeps the question', () => {
  const raw = event({
    chatType: 'group',
    content: JSON.stringify({ text: '@_user_1 帮我看下这个报错' }),
    mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'Orca' }]
  })
  const message = parseInboundMessage(raw, 'b1')
  assert.ok(message)
  assert.equal(message.text, '帮我看下这个报错')
  assert.equal(isBotMentioned(message.mentions, BOT_OPEN_ID), true)
  assert.equal(isBotMentioned(message.mentions, 'ou_other'), false)
})

test('flattens a rich post into readable lines', () => {
  const content = JSON.stringify({
    title: '发布计划',
    content: [
      [{ tag: 'text', text: '第一行 ' }, { tag: 'a', text: '文档', href: 'https://example.com' }],
      [{ tag: 'at', user_id: 'ou_x', user_name: '小明' }, { tag: 'text', text: ' 看下' }]
    ]
  })
  const text = extractTextFromContent('post', content)
  assert.equal(text, '发布计划\n第一行 文档 (https://example.com)\n@小明 看下')
})

test('collects images and files from a message', () => {
  assert.deepEqual(extractAttachments('image', JSON.stringify({ image_key: 'img_1' })), [
    { kind: 'image', fileKey: 'img_1' }
  ])
  assert.deepEqual(extractAttachments('file', JSON.stringify({ file_key: 'f_1', file_name: 'a.zip' })), [
    { kind: 'file', fileKey: 'f_1', name: 'a.zip' }
  ])
  const post = JSON.stringify({
    content: [[{ tag: 'img', image_key: 'img_2' }, { tag: 'text', text: '截图' }]]
  })
  assert.deepEqual(extractAttachments('post', post), [{ kind: 'image', fileKey: 'img_2' }])
})

test('collects a file or video dropped into a rich post, next to its text', () => {
  const post = JSON.stringify({
    content: [
      [{ tag: 'text', text: '看下这个' }],
      [{ tag: 'file', file_key: 'f_9', file_name: 'a.csv' }],
      [{ tag: 'media', file_key: 'f_10', file_name: 'b.mp4' }]
    ]
  })
  assert.deepEqual(extractAttachments('post', post), [
    { kind: 'file', fileKey: 'f_9', name: 'a.csv' },
    { kind: 'media', fileKey: 'f_10', name: 'b.mp4' }
  ])
  assert.equal(extractTextFromContent('post', post), '看下这个\na.csv\n[视频]')
})

test('collects the files Feishu keeps at the top level of a captioned post', () => {
  // Feishu encodes「文字 + 文件」as a post whose files live in `files[]`, not in a paragraph.
  const content = JSON.stringify({
    title: '',
    content: [[{ tag: 'text', text: '文件+文字' }]],
    content_v2: [[{ tag: 'text', text: '文件+文字' }]],
    files: [
      { file_key: 'file_v3_abc', file_name: 'default.txt', is_folder: false },
      { file_key: 'file_v3_dir', file_name: 'logs', is_folder: true }
    ]
  })
  assert.deepEqual(extractAttachments('post', content), [
    { kind: 'file', fileKey: 'file_v3_abc', name: 'default.txt' }
  ])
  assert.equal(extractTextFromContent('post', content), '文件+文字')
})

test('describes an inbound event without echoing its content', () => {
  const post = event({
    messageType: 'post',
    content: JSON.stringify({
      content: [[{ tag: 'text', text: '保密的正文' }, { tag: 'file', file_key: 'f_secret' }]]
    })
  })
  const line = describeInboundEvent(post)
  assert.equal(line.includes('保密的正文'), false)
  assert.equal(line.includes('f_secret'), false)
  assert.equal(line.includes('type=post'), true)
  assert.equal(line.includes('tags=[text,file]'), true)
  assert.equal(line.includes('file_key'), true)
})

test('keeps only the text the user typed after mentions', () => {
  assert.equal(
    stripMentionKeys('hey @_user_1 take a look', [{ key: '@_user_1' }]),
    'hey take a look'
  )
})

test('survives malformed payloads', () => {
  assert.equal(parseInboundMessage(null, 'b1'), null)
  assert.equal(parseInboundMessage({ event: {} }, 'b1'), null)
  assert.equal(extractTextFromContent('text', '{not json'), '')
  assert.deepEqual(extractAttachments('text', 'nope'), [])
  assert.equal(describeInboundEvent(null).includes('type=unknown'), true)
})
