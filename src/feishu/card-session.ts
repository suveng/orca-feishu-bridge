/**
 * One card, updated many times.
 *
 * Preferred path is a CardKit card entity: the client prints streamed text itself, so the bridge
 * only PUTs the newest markdown. When CardKit is unavailable (older app permissions), the same
 * card is sent as a plain interactive message and patched with `PATCH /im/v1/messages/:id`.
 */
import type { FeishuApi, FeishuTarget } from './api.ts'

export type CardMode = 'cardkit' | 'plain' | 'text'

export class CardSession {
  private readonly api: FeishuApi
  private readonly target: FeishuTarget
  private readonly log: (message: string) => void
  private mode: CardMode = 'text'
  private cardId: string | null = null
  private messageId: string | null = null
  private sequence = 0

  constructor(options: { api: FeishuApi; target: FeishuTarget; log: (message: string) => void }) {
    this.api = options.api
    this.target = options.target
    this.log = options.log
  }

  getMode(): CardMode {
    return this.mode
  }

  getMessageId(): string | null {
    return this.messageId
  }

  async open(card: Record<string, unknown>, textFallback: string): Promise<void> {
    try {
      this.cardId = await this.api.createCardEntity(card)
      this.messageId = await this.api.sendCardEntity(this.target, this.cardId)
      this.mode = 'cardkit'
      return
    } catch (error) {
      this.log(`CardKit 不可用，改用普通卡片：${errorText(error)}`)
      this.cardId = null
    }
    try {
      this.messageId = await this.api.sendCard(this.target, card)
      this.mode = 'plain'
      return
    } catch (error) {
      this.log(`普通卡片也发不出去，改用文本：${errorText(error)}`)
    }
    this.mode = 'text'
    this.messageId = await this.api.send(this.target, 'text', { text: textFallback })
  }

  async update(card: Record<string, unknown>): Promise<boolean> {
    if (this.mode === 'cardkit' && this.cardId) {
      this.sequence += 1
      try {
        await this.api.updateCardEntity(this.cardId, card, this.sequence)
        return true
      } catch (error) {
        this.log(`卡片更新失败：${errorText(error)}`)
        return false
      }
    }
    if (this.mode === 'plain' && this.messageId) {
      try {
        await this.api.updateCardMessage(this.messageId, card)
        return true
      } catch (error) {
        this.log(`卡片补丁失败：${errorText(error)}`)
        return false
      }
    }
    return false
  }

  /** Ends the stream (so the client shows the card as final) and writes the last card. */
  async close(card: Record<string, unknown>, summary: string): Promise<void> {
    if (this.mode === 'cardkit' && this.cardId) {
      this.sequence += 1
      try {
        await this.api.setCardStreaming(this.cardId, false, summary, this.sequence)
      } catch (error) {
        this.log(`关闭流式失败：${errorText(error)}`)
      }
      await this.update(card)
      return
    }
    const updated = await this.update(card)
    if (!updated && this.mode === 'text') {
      await this.api.send(this.target, 'text', { text: summary || '（Orca 没有返回内容）' }).catch(() => '')
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
