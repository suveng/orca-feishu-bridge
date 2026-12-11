/**
 * Emoji reactions (表情回复): the fastest possible ack, one API call (~200ms).
 *
 * On a mention the bridge immediately reacts to the triggering message with
 * REACT_EMOJI (default "Get", same as pi-feishu-bridge). When the run ends the
 * ack is settled: /card/final done or /reply removes our reaction and adds
 * DONE, status failed adds CRY instead. Feishu rejects some emoji types
 * (Sad/NO answer 231001 invalid); Get/DONE/CRY are verified to work.
 *
 * Everything here is best effort: a reaction failure is logged
 * (feishu.reaction_failed) and never blocks or drops the mention or the reply.
 * Only reactions this bot added are deleted — Feishu forbids deleting anybody
 * else's, and the bounded messageId -> reaction_id map is what proves ownership.
 */

/** The subset of the reaction API this bridge uses; injectable for tests. */
export type ReactionApi = {
  create: (messageId: string, emojiType: string) => Promise<{ reaction_id?: string; code?: number; msg?: string }>;
  delete: (messageId: string, reactionId: string) => Promise<{ code?: number; msg?: string }>;
};

type LooseClient = {
  im: {
    messageReaction: {
      create: (payload: {
        path: { message_id: string };
        data: { reaction_type: { emoji_type: string } };
      }) => Promise<{ data?: { reaction_id?: string }; code?: number; msg?: string }>;
      delete: (payload: {
        path: { message_id: string; reaction_id: string };
      }) => Promise<{ code?: number; msg?: string }>;
    };
  };
};

/** im.messageReaction calls through the lark SDK (same token, same domain). */
export function createSdkReactionApi(client: unknown): ReactionApi {
  const sdk = client as LooseClient;
  return {
    create: async (messageId, emojiType) => {
      const res = await sdk.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      return { reaction_id: res?.data?.reaction_id, code: res?.code, msg: res?.msg };
    },
    delete: async (messageId, reactionId) => {
      const res = await sdk.im.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
      return { code: res?.code, msg: res?.msg };
    },
  };
}

export type ReactionOutcome = "done" | "failed";

/** What the ack becomes when the run ends (verified valid emoji_type values). */
const SETTLE_EMOJI: Record<ReactionOutcome, string> = { done: "DONE", failed: "CRY" };

export type ReactionServiceOptions = {
  api: ReactionApi;
  /** REACT_EMOJI; an empty string disables every reaction (ack and settle). */
  emoji: string;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Bounded memory of the reactions this bot added (messageId -> reaction_id). */
  maxPending?: number;
};

export class ReactionService {
  private readonly api: ReactionApi;
  private readonly emoji: string;
  private readonly log: ReactionServiceOptions["log"];
  private readonly maxPending: number;
  /** messageId -> reaction_id of the ack this bot added; only these are deleted. */
  private readonly pending = new Map<string, string>();

  constructor(options: ReactionServiceOptions) {
    this.api = options.api;
    this.emoji = options.emoji;
    this.log = options.log;
    this.maxPending = options.maxPending ?? 2000;
  }

  /** Instant ack on a mention. Best effort: never throws, never blocks the caller. */
  async ack(messageId: string): Promise<void> {
    if (!this.emoji || !messageId) return;
    await this.add(messageId, this.emoji, "ack");
  }

  /**
   * The run ended: remove our ack reaction (if we added one) and mark the
   * outcome — DONE for done, CRY for failed. Best effort, never throws.
   */
  async settle(messageId: string, outcome: ReactionOutcome): Promise<void> {
    if (!this.emoji || !messageId) return;
    const ours = this.pending.get(messageId);
    if (ours) {
      this.pending.delete(messageId);
      try {
        const res = await this.api.delete(messageId, ours);
        if (res.code !== undefined && res.code !== 0) {
          throw new Error(`reaction delete failed: ${res.msg ?? res.code}`);
        }
      } catch (error) {
        // Cleanup failure must not stop the outcome mark below.
        this.log("feishu.reaction_failed", { messageId, phase: "settle_delete", reactionId: ours, error: errorMessage(error) });
      }
    }
    await this.add(messageId, SETTLE_EMOJI[outcome], "settle");
    this.log("feishu.reaction_settled", { messageId, outcome, emoji: SETTLE_EMOJI[outcome] });
  }

  private async add(messageId: string, emoji: string, phase: "ack" | "settle"): Promise<void> {
    try {
      const res = await this.api.create(messageId, emoji);
      if (res.code !== undefined && res.code !== 0) {
        throw new Error(`reaction create failed: ${res.msg ?? res.code}`);
      }
      if (!res.reaction_id) {
        throw new Error("reaction create returned no reaction_id");
      }
      this.pending.set(messageId, res.reaction_id);
      // Insertion-ordered Map: drop the oldest entries, long runs stay bounded.
      while (this.pending.size > this.maxPending) {
        const oldest = this.pending.keys().next();
        if (oldest.done) break;
        this.pending.delete(oldest.value);
      }
      this.log("feishu.reaction_added", { messageId, emoji, reactionId: res.reaction_id, phase });
    } catch (error) {
      this.log("feishu.reaction_failed", { messageId, emoji, phase, error: errorMessage(error) });
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}