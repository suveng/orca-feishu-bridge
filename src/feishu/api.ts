/**
 * The slice of the Feishu / Lark Open API the bridge needs, over plain `fetch`.
 *
 * Only the WebSocket long connection uses the official SDK; REST calls are written out here so
 * every request has one timeout, one retry policy and no axios logger printing an App Secret.
 */
import type { FeishuDomain } from '../shared/types.ts'

export type FeishuTarget = { chatId: string } | { replyToMessageId: string }

export type FeishuMessageInfo = {
  messageId: string
  msgType: string
  content: string
  senderOpenId: string | null
  senderType: string | null
}

export type FeishuChatInfo = {
  name: string | null
  chatMode: string | null
  groupMessageType: string | null
}

export type FeishuBotInfo = { name: string | null; openId: string | null; avatarUrl: string | null }

type Envelope = {
  code?: number
  msg?: string
  data?: unknown
  tenant_access_token?: string
  expire?: number
}

export class FeishuError extends Error {
  readonly code: number
  readonly status: number

  constructor(message: string, code: number, status = 0) {
    super(message)
    this.name = 'FeishuError'
    this.code = code
    this.status = status
  }
}

const REQUEST_TIMEOUT_MS = 20_000
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991668, 99991677])

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class FeishuApi {
  private readonly appId: string
  private readonly appSecret: string
  private readonly domain: FeishuDomain
  private token: string | null = null
  private tokenExpiresAt = 0
  private tokenPending: Promise<string> | null = null

  constructor(options: { appId: string; appSecret: string; domain: FeishuDomain }) {
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.domain = options.domain
  }

  baseUrl(): string {
    return this.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
  }

  /** Whether a request failure means the app credentials themselves are unusable. */
  isAuthFailure(error: unknown): boolean {
    return error instanceof FeishuError && (error.status === 401 || TOKEN_INVALID_CODES.has(error.code))
  }

  async getToken(force = false): Promise<string> {
    if (!force && this.token && this.tokenExpiresAt > Date.now() + 60_000) return this.token
    if (this.tokenPending) return this.tokenPending
    this.tokenPending = this.fetchToken().finally(() => {
      this.tokenPending = null
    })
    return this.tokenPending
  }

  private async fetchToken(): Promise<string> {
    const response = await fetch(`${this.baseUrl()}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret })
    })
    const payload = (await response.json().catch(() => ({}))) as Envelope
    if (!response.ok || payload.code !== 0 || !payload.tenant_access_token) {
      throw new FeishuError(
        `获取 tenant_access_token 失败：${payload.msg ?? (response.statusText || response.status)}`,
        payload.code ?? response.status,
        response.status
      )
    }
    this.token = payload.tenant_access_token
    this.tokenExpiresAt = Date.now() + (payload.expire ?? 7200) * 1000
    return this.token
  }

  /**
   * One API call: JSON in, `data` out, thrown `FeishuError` on any non-zero code. Retries a
   * rate-limited or transiently failed call twice, and refreshes the token once when it expired.
   */
  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: unknown; form?: FormData; binary?: boolean; retriedAuth?: boolean; attempt?: number } = {}
  ): Promise<T> {
    const token = await this.getToken(options.retriedAuth === true)
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    let body: BodyInit | undefined
    if (options.form) {
      body = options.form
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8'
      body = JSON.stringify(options.body)
    }

    let response: Response
    try {
      response = await fetch(`${this.baseUrl()}${path}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (error) {
      if ((options.attempt ?? 0) < 2) {
        await sleep(500 * ((options.attempt ?? 0) + 1))
        return this.request<T>(method, path, { ...options, attempt: (options.attempt ?? 0) + 1 })
      }
      throw new FeishuError(
        `请求飞书失败：${error instanceof Error ? error.message : String(error)}`,
        0,
        0
      )
    }

    if (options.binary) {
      if (!response.ok) {
        throw new FeishuError(`下载资源失败：${response.status}`, response.status, response.status)
      }
      return (await response.arrayBuffer()) as T
    }

    const payload = (await response.json().catch(() => ({}))) as Envelope
    const code = payload.code ?? (response.ok ? 0 : response.status)
    if (code !== 0) {
      if (!options.retriedAuth && (TOKEN_INVALID_CODES.has(code) || response.status === 401)) {
        this.token = null
        return this.request<T>(method, path, { ...options, retriedAuth: true })
      }
      const retryable = response.status === 429 || response.status >= 500
      if (retryable && (options.attempt ?? 0) < 2) {
        await sleep(700 * ((options.attempt ?? 0) + 1))
        return this.request<T>(method, path, { ...options, attempt: (options.attempt ?? 0) + 1 })
      }
      throw new FeishuError(
        `飞书接口 ${path} 返回 ${code}：${payload.msg ?? response.statusText}`,
        code,
        response.status
      )
    }
    return payload.data as T
  }

  async botInfo(): Promise<FeishuBotInfo> {
    const data = (await this.request('GET', '/open-apis/bot/v3/info')) as {
      bot?: { app_name?: string; open_id?: string; avatar_url?: string }
    }
    return {
      name: data?.bot?.app_name ?? null,
      openId: data?.bot?.open_id ?? null,
      avatarUrl: data?.bot?.avatar_url ?? null
    }
  }

  async chatInfo(chatId: string): Promise<FeishuChatInfo> {
    const data = (await this.request('GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`)) as {
      name?: string
      chat_mode?: string
      group_message_type?: string
    }
    return {
      name: data?.name ?? null,
      chatMode: data?.chat_mode ?? null,
      groupMessageType: data?.group_message_type ?? null
    }
  }

  /** The person's display name, or null when the app lacks the contact scope. */
  async userName(openId: string): Promise<string | null> {
    try {
      const data = (await this.request(
        'GET',
        `/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`
      )) as { user?: { name?: string } }
      const name = data?.user?.name?.trim()
      return name || null
    } catch {
      return null
    }
  }

  async getMessage(messageId: string): Promise<FeishuMessageInfo | null> {
    const data = (await this.request(
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}?card_msg_content_type=user_card_content`
    )) as {
      items?: {
        message_id?: string
        msg_type?: string
        body?: { content?: string }
        sender?: { id?: string; sender_type?: string }
      }[]
    }
    const item = data?.items?.[0]
    if (!item) return null
    return {
      messageId: item.message_id ?? messageId,
      msgType: item.msg_type ?? 'unknown',
      content: item.body?.content ?? '',
      senderOpenId: item.sender?.id ?? null,
      senderType: item.sender?.sender_type ?? null
    }
  }

  async downloadResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<ArrayBuffer> {
    return this.request<ArrayBuffer>(
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${type}`,
      { binary: true }
    )
  }

  /** Sends one message; returns its message id. */
  async send(target: FeishuTarget, msgType: string, content: unknown): Promise<string> {
    const payload = JSON.stringify(content)
    if ('replyToMessageId' in target) {
      const data = (await this.request(
        'POST',
        `/open-apis/im/v1/messages/${encodeURIComponent(target.replyToMessageId)}/reply`,
        { body: { msg_type: msgType, content: payload, reply_in_thread: false } }
      )) as { message_id?: string }
      return data?.message_id ?? ''
    }
    const data = (await this.request('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      body: { receive_id: target.chatId, msg_type: msgType, content: payload }
    })) as { message_id?: string }
    return data?.message_id ?? ''
  }

  async sendCard(target: FeishuTarget, card: unknown): Promise<string> {
    return this.send(target, 'interactive', card)
  }

  /** Updates a card that was sent as a plain `interactive` message (no CardKit entity). */
  async updateCardMessage(messageId: string, card: unknown): Promise<void> {
    await this.request('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      body: { content: JSON.stringify(card) }
    })
  }

  async createCardEntity(card: unknown): Promise<string> {
    const data = (await this.request('POST', '/open-apis/cardkit/v1/cards', {
      body: { type: 'card_json', data: JSON.stringify(card) }
    })) as { card_id?: string }
    if (!data?.card_id) throw new FeishuError('CardKit 没有返回 card_id', 0)
    return data.card_id
  }

  async updateCardEntity(cardId: string, card: unknown, sequence: number): Promise<void> {
    await this.request('PUT', `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`, {
      body: {
        card: { type: 'card_json', data: JSON.stringify(card) },
        sequence,
        uuid: `update_${cardId}_${sequence}`
      }
    })
  }

  /** Turns the server-side streaming print on or off; off also sets the card summary. */
  async setCardStreaming(cardId: string, enabled: boolean, summary: string, sequence: number): Promise<void> {
    const config = enabled
      ? { streaming_mode: true }
      : { streaming_mode: false, summary: { content: summary.slice(0, 50) || 'Orca' } }
    await this.request('PATCH', `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`, {
      body: {
        settings: JSON.stringify({ config }),
        sequence,
        uuid: `settings_${cardId}_${sequence}`
      }
    })
  }

  /** Sends a CardKit card entity by id, as a new message or a reply. */
  async sendCardEntity(target: FeishuTarget, cardId: string): Promise<string> {
    return this.send(target, 'interactive', { type: 'card', data: { card_id: cardId } })
  }

  async uploadFile(buffer: ArrayBuffer, fileName: string): Promise<string> {
    const form = new FormData()
    form.set('file_type', 'stream')
    form.set('file_name', fileName)
    form.set('file', new Blob([buffer]), fileName)
    const data = (await this.request('POST', '/open-apis/im/v1/files', { form })) as { file_key?: string }
    if (!data?.file_key) throw new FeishuError('上传文件没有返回 file_key', 0)
    return data.file_key
  }

  async uploadImage(buffer: ArrayBuffer, fileName: string): Promise<string> {
    const form = new FormData()
    form.set('image_type', 'message')
    form.set('image', new Blob([buffer]), fileName)
    const data = (await this.request('POST', '/open-apis/im/v1/images', { form })) as { image_key?: string }
    if (!data?.image_key) throw new FeishuError('上传图片没有返回 image_key', 0)
    return data.image_key
  }

  async sendFile(target: FeishuTarget, fileKey: string): Promise<string> {
    return this.send(target, 'file', { file_key: fileKey })
  }

  /** Adds an emoji reaction and returns its id, so it can be taken back later. */
  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    const data = (await this.request(
      'POST',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      { body: { reaction_type: { emoji_type: emojiType } } }
    )) as { reaction_id?: string }
    return data?.reaction_id ?? null
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.request(
      'DELETE',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`
    )
  }
}
