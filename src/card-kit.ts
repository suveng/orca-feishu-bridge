/**
 * CardKit 2.0 streaming replies.
 *
 * One card per mention, created as soon as the bridge forwards the message, so
 * the user sees "正在回复…" instead of silence (ported from pi-feishu-bridge
 * `src/feishu/cardkit-stream.ts`). The Orca automation drives it through the
 * local HTTP API:
 *
 *   POST /card/create  -> card entity + interactive reply in the thread
 *   POST /card/update  -> stream the growing markdown into element `content`
 *   POST /card/final   -> close streaming mode, repaint header, done/failed/stopped
 *
 * The stop button is a CardKit callback. The bridge can repaint the card and
 * log the request, but it cannot abort the Orca run: the automation prompt
 * never tells it the run id. That gap is reported in the README and in
 * `bridge.stop_requested`, not papered over.
 */
import {
  buildCard,
  buildFinalCard,
  parseStopActionValue,
  sanitizeCardMarkdown,
  CARD_CONTENT_ELEMENT_ID,
  CARD_MAX_BYTES,
  type CardFinalStatus,
  type CardStatus,
  type FinalCardInput,
} from "./card.ts";

/** The subset of the CardKit API this bridge uses; injectable for tests. */
export type CardKitApi = {
  createCard: (card: object) => Promise<{ card_id?: string; code?: number; msg?: string }>;
  replyCard: (replyToMessageId: string, cardId: string) => Promise<{ message_id?: string; code?: number; msg?: string }>;
  putContent: (
    cardId: string,
    elementId: string,
    content: string,
    sequence: number,
    uuid: string,
  ) => Promise<{ code?: number; msg?: string }>;
  putSettings: (cardId: string, settings: object, sequence: number, uuid: string) => Promise<{ code?: number; msg?: string }>;
  putCard: (cardId: string, card: object, sequence: number, uuid: string) => Promise<{ code?: number; msg?: string }>;
};

/** PUT /open-apis/cardkit/v1/cards/:card_id/elements/:element_id/content (unchanged across SDK versions). */
type ElementContentPayload = {
  path: { card_id: string; element_id: string };
  data: { content: string; sequence: number; uuid: string };
};
type ElementContentFn = (payload: ElementContentPayload) => Promise<{ code?: number; msg?: string }>;

type LooseClient = {
  cardkit: {
    v1: {
      card: {
        create: (payload: { data: { type: string; data: string } }) => Promise<{ data?: { card_id?: string }; code?: number; msg?: string }>;
        update: (payload: {
          path: { card_id: string };
          data: { card: { type: "card_json"; data: string }; sequence: number; uuid: string };
        }) => Promise<{ code?: number; msg?: string }>;
        settings: (payload: {
          path: { card_id: string };
          data: { settings: string; sequence: number; uuid: string };
        }) => Promise<{ code?: number; msg?: string }>;
        /** Legacy SDKs (<=1.76) kept element content here; 1.77 removed it. */
        element?: { content: ElementContentFn };
      };
      /** SDK 1.77+ moved element content out of `card` into `cardElement`. */
      cardElement?: { content: ElementContentFn };
    };
  };
  im: {
    message: {
      reply: (payload: {
        path: { message_id: string };
        data: { msg_type: string; content: string };
      }) => Promise<{ data?: { message_id?: string }; code?: number; msg?: string }>;
    };
  };
};

/**
 * The element-content accessor moved between SDK versions: 1.77+ exposes
 * `cardkit.v1.cardElement.content`, older SDKs `cardkit.v1.card.element.content`
 * (the REST path itself is unchanged). Resolve it defensively so a missing
 * accessor is a clear error naming both paths, never a bare TypeError.
 */
export function resolveElementContent(client: unknown): ElementContentFn {
  const sdk = client as LooseClient;
  const modern = sdk.cardkit?.v1?.cardElement;
  if (modern && typeof modern.content === "function") return modern.content.bind(modern);
  const legacy = sdk.cardkit?.v1?.card?.element;
  if (legacy && typeof legacy.content === "function") return legacy.content.bind(legacy);
  throw new Error(
    "lark SDK exposes no CardKit element-content API: expected cardkit.v1.cardElement.content (SDK >=1.77) or cardkit.v1.card.element.content (legacy); check the installed @larksuiteoapi/node-sdk version",
  );
}

/** CardKit calls through the lark SDK (token handling and domain come from it). */
export function createSdkCardKitApi(client: unknown): CardKitApi {
  const sdk = client as LooseClient;
  const elementContent = resolveElementContent(sdk);
  return {
    createCard: async (card) => {
      const res = await sdk.cardkit.v1.card.create({
        data: { type: "card_json", data: JSON.stringify(card) },
      });
      return { card_id: res?.data?.card_id, code: res?.code, msg: res?.msg };
    },
    replyCard: async (replyToMessageId, cardId) => {
      const res = await sdk.im.message.reply({
        path: { message_id: replyToMessageId },
        // A card entity may be sent exactly once, as an interactive message.
        data: { msg_type: "interactive", content: JSON.stringify({ type: "card", data: { card_id: cardId } }) },
      });
      return { message_id: res?.data?.message_id, code: res?.code, msg: res?.msg };
    },
    putContent: (cardId, elementId, content, sequence, uuid) =>
      elementContent({
        path: { card_id: cardId, element_id: elementId },
        data: { content, sequence, uuid },
      }),
    putSettings: (cardId, settings, sequence, uuid) =>
      sdk.cardkit.v1.card.settings({
        path: { card_id: cardId },
        data: { settings: JSON.stringify(settings), sequence, uuid },
      }),
    putCard: (cardId, card, sequence, uuid) =>
      sdk.cardkit.v1.card.update({
        path: { card_id: cardId },
        data: { card: { type: "card_json", data: JSON.stringify(card) }, sequence, uuid },
      }),
  };
}

export type CardState = {
  cardId: string;
  chatId: string;
  replyToMessageId: string;
  /** Thread the mention belongs to; logged on a stop request. */
  rootId: string;
  messageId?: string;
  fullText: string;
  lastSent: string;
  sequence: number;
  status: CardStatus;
  stopRequested: boolean;
};

export type CardServiceOptions = {
  api: CardKitApi;
  log: (event: string, data?: Record<string, unknown>) => void;
  /**
   * Resolve the thread root of the message whose card this is. The automation
   * only knows chat_id/reply_to_message_id, so the bridge remembers what it
   * forwarded — that is what makes `bridge.stop_requested` name a thread.
   */
  rootIdFor?: (replyToMessageId: string) => string | undefined;
  /** How many cards to keep in memory (they are also not persisted). */
  maxCards?: number;
};

/**
 * The answer every shutdown-interrupted card carries: the real cause, not a
 * fake turn end. The partial content stays in the Orca session it names.
 */
export const SHUTDOWN_INTERRUPT_ANSWER = "桥正在重启，这一轮被中断；内容仍在这条 Orca 会话里。";

export class CardNotFoundError extends Error {
  constructor(cardId: string) {
    super(`unknown card_id: ${cardId} (only cards created by this process can be updated)`);
    this.name = "CardNotFoundError";
  }
}

export class CardService {
  private readonly api: CardKitApi;
  private readonly log: CardServiceOptions["log"];
  private readonly rootIdFor?: (replyToMessageId: string) => string | undefined;
  private readonly maxCards: number;
  private readonly cards = new Map<string, CardState>();
  /**
   * The normalized body currently in flight to putContent, per card. `lastSent`
   * is only committed AFTER the await, so without this guard two overlapping
   * update() calls with the SAME body (e.g. duplicate HTTP /card/update posts)
   * both pass the dedupe check and re-send an identical frame with consecutive
   * sequence numbers. Cleared when the push settles (success or failure), so a
   * failed push still retries on the next identical update.
   */
  private readonly pendingContent = new Map<string, string>();
  /** Cards whose content a RunMirror owns; API updates on them are ignored. */
  private readonly mirrorOwned = new Set<string>();
  /**
   * Live turn context per card, registered by the mirror / session stream that
   * owns it. The stop button reads it so its repaint is the same style-A final
   * card (real steps/elapsed/answer), not a bare text repaint.
   */
  private readonly turnContexts = new Map<string, () => Omit<FinalCardInput, "status">>();
  /**
   * Shutdown snapshot (captureShutdownCards): the cards a live turn owned when
   * SIGTERM/SIGINT arrived, with their context providers captured BEFORE the
   * owners are stopped (RunMirror.stop() releases ownership immediately).
   */
  private shutdownCards: Array<{ cardId: string; context?: () => Omit<FinalCardInput, "status"> }> | undefined;

  constructor(options: CardServiceOptions) {
    this.api = options.api;
    this.log = options.log;
    this.rootIdFor = options.rootIdFor;
    this.maxCards = options.maxCards ?? 200;
  }

  /** GET /card/create: create the entity, then reply with it in the same thread. */
  async create(input: { chatId: string; replyToMessageId: string }): Promise<CardState> {
    const rootId = this.rootIdFor?.(input.replyToMessageId) ?? input.replyToMessageId;
    const card = buildCard({
      status: "running",
      streaming: true,
      replyToMessageId: input.replyToMessageId,
      rootId,
      chatId: input.chatId,
    });

    const created = await this.api.createCard(card);
    if (!created.card_id) {
      throw new Error(`cardkit create failed: ${created.msg ?? created.code ?? "no card_id"}`);
    }
    const state: CardState = {
      cardId: created.card_id,
      chatId: input.chatId,
      replyToMessageId: input.replyToMessageId,
      rootId,
      fullText: "",
      lastSent: "",
      sequence: 1,
      status: "running",
      stopRequested: false,
    };
    this.remember(state);

    const sent = await this.api.replyCard(input.replyToMessageId, state.cardId);
    if (sent.code !== undefined && sent.code !== 0) {
      throw new Error(`sending the card failed: ${sent.msg ?? sent.code}`);
    }
    state.messageId = sent.message_id;
    this.log("card.created", {
      cardId: state.cardId,
      messageId: state.messageId,
      chatId: state.chatId,
      replyToMessageId: state.replyToMessageId,
      rootId: state.rootId,
    });
    return state;
  }

  /**
   * POST /card/update: push the full text into the streaming element.
   * `source` separates the run mirror (owns the card while active) from the
   * HTTP API: an API update on a mirror-owned card is ignored, so two writers
   * never fight over the same element. An external /card/final still wins —
   * the mirror stands down when it sees the final status.
   *
   * Identical repaints are a central no-op: the sanitized/trimmed body is
   * compared with what was last sent (and with what is in flight), so an
   * unchanged render costs no putContent call, no sequence bump and no
   * `card.updated` log — every caller (both pushRender loops, the HTTP API)
   * benefits without knowing about it.
   */
  async update(cardId: string, text: string, source: "api" | "mirror" = "api"): Promise<{ card: CardState; pushed: boolean }> {
    const state = this.get(cardId);
    if (state.status !== "running") {
      throw new Error(`card ${cardId} is ${state.status}: no more streaming updates`);
    }
    if (source === "api" && this.mirrorOwned.has(cardId)) {
      this.log("card.update_mirror_ignored", { cardId, chars: text.length });
      return { card: state, pushed: false };
    }
    state.fullText = text;
    // Cards only accept image_key; a local path in the markdown makes the whole
    // element update fail with 200570, so downgrade it before pushing.
    const normalized = sanitizeCardMarkdown(text).trim();
    if (Buffer.byteLength(normalized, "utf8") > CARD_MAX_BYTES) {
      // Streaming cannot truncate (the client prints a growing prefix); the final
      // card does it instead, so skip this push rather than fail the endpoint.
      this.log("card.update_too_large", { cardId, bytes: Buffer.byteLength(normalized, "utf8") });
      return { card: state, pushed: false };
    }
    if (normalized === state.lastSent || normalized === this.pendingContent.get(cardId)) {
      return { card: state, pushed: false };
    }

    const sequence = state.sequence++;
    this.pendingContent.set(cardId, normalized);
    try {
      const result = await this.api.putContent(state.cardId, CARD_CONTENT_ELEMENT_ID, normalized, sequence, this.uuid(state, sequence));
      if (result.code !== undefined && result.code !== 0) {
        this.log("card.update_failed", { cardId, sequence, code: result.code, msg: result.msg });
        throw new Error(`cardkit content update failed: ${result.msg ?? result.code}`);
      }
      // lastSent is exactly what putContent sent (sanitized + trimmed), so the
      // dedupe can never drift into skipping a real change.
      state.lastSent = normalized;
      this.log("card.updated", { cardId, chars: normalized.length, sequence });
      return { card: state, pushed: true };
    } finally {
      // Only clear our own marker: a newer, different body may already be in
      // flight and must keep its guard until it settles.
      if (this.pendingContent.get(cardId) === normalized) this.pendingContent.delete(cardId);
    }
  }

  /**
   * POST /card/final: stop streaming, then repaint the whole card with the
   * final status (a card whose streaming mode stays on keeps saying 回复中).
   * TEXT-ONLY path, kept for the HTTP API (the automation run drives its own
   * card) — the bridge's two reply paths use finalStructured below.
   */
  async final(cardId: string, text: string | undefined, status: CardFinalStatus): Promise<CardState> {
    const state = this.get(cardId);
    if (text !== undefined) state.fullText = text;
    await this.closeStreaming(state);
    const card = buildCard({
      status,
      body: state.fullText,
      streaming: false,
      replyToMessageId: state.replyToMessageId,
      rootId: state.rootId,
      chatId: state.chatId,
    });
    return this.repaintFinal(state, card, status);
  }

  /**
   * The structured FINAL repaint (style A): thin status header, collapsed
   * steps panel, one answer markdown element, grey notation footer. Both
   * bridge reply paths (session-router, run-mirror) finalize through here.
   */
  async finalStructured(cardId: string, input: FinalCardInput): Promise<CardState> {
    const state = this.get(cardId);
    if (input.answer !== undefined) state.fullText = input.answer;
    await this.closeStreaming(state);
    return this.repaintFinal(state, buildFinalCard(input), input.status);
  }

  /** Push the last text into the streaming element, then turn streaming off. */
  private async closeStreaming(state: CardState): Promise<void> {
    if (state.status !== "running") return;
    const normalized = sanitizeCardMarkdown(state.fullText).trim();
    // Must land before streaming_mode is turned off; afterwards this endpoint rejects.
    if (normalized && normalized !== state.lastSent && Buffer.byteLength(normalized, "utf8") <= CARD_MAX_BYTES) {
      try {
        const sequence = state.sequence++;
        await this.api.putContent(state.cardId, CARD_CONTENT_ELEMENT_ID, normalized, sequence, this.uuid(state, sequence));
        state.lastSent = normalized;
      } catch (error) {
        this.log("card.final_content_failed", { cardId: state.cardId, error: errorMessage(error) });
      }
    }
    const sequence = state.sequence++;
    const settings = {
      config: { streaming_mode: false, summary: { content: (normalized.slice(0, 50) || "Orca").replace(/\s+/g, " ") } },
    };
    try {
      await this.api.putSettings(state.cardId, settings, sequence, this.uuid(state, sequence));
    } catch (error) {
      // A stuck streaming card is cosmetic; the header repaint below still matters.
      this.log("card.settings_failed", { cardId: state.cardId, error: errorMessage(error) });
    }
  }

  /** The full-card repaint both final paths share. */
  private async repaintFinal(state: CardState, card: object, status: CardFinalStatus): Promise<CardState> {
    const sequence = state.sequence++;
    const result = await this.api.putCard(state.cardId, card, sequence, this.uuid(state, sequence));
    if (result.code !== undefined && result.code !== 0) {
      this.log("card.final_failed", { cardId: state.cardId, status, code: result.code, msg: result.msg });
      throw new Error(`cardkit full update failed: ${result.msg ?? result.code}`);
    }
    state.status = status;
    this.log("card.final", { cardId: state.cardId, status, chars: state.fullText.length, messageId: state.messageId });
    return state;
  }

  /**
   * Stop button callback. Repaints the card as 已停止 and logs the thread; it
   * cannot stop the Orca run itself (no run id reaches the bridge), which the
   * log line says out loud.
   */
  async handleStop(
    value: unknown,
    operator?: string,
  ): Promise<{ state: CardState; card: object } | undefined> {
    const parsed = parseStopActionValue(value);
    if (!parsed) return undefined;
    const state =
      (parsed.cardId ? this.cards.get(parsed.cardId) : undefined) ??
      (parsed.replyToMessageId ? this.findByReplyToMessageId(parsed.replyToMessageId) : undefined);
    if (!state) {
      this.log("bridge.stop_unknown_card", {
        replyToMessageId: parsed.replyToMessageId,
        rootId: parsed.rootId,
        operator,
        note: "no card in memory for this message (bridge restarted?)",
      });
      return undefined;
    }

    const alreadyStopped = state.status === "stopped" || state.status === "done" || state.status === "failed";
    state.stopRequested = true;
    this.log("bridge.stop_requested", {
      cardId: state.cardId,
      rootId: state.rootId,
      replyToMessageId: state.replyToMessageId,
      chatId: state.chatId,
      operator,
      alreadyFinal: alreadyStopped,
      // Honest gap: the bridge never learns the Orca run id, so the run keeps going.
      note: "card repainted; stopping the Orca run itself is not wired (the bridge has no run id)",
    });

    if (!alreadyStopped) {
      // A live mirror/session turn registered its context: the stop repaint is
      // the same style-A final card, with the turn's real steps and answer.
      const provider = this.turnContexts.get(state.cardId);
      if (provider) {
        const input: FinalCardInput = { ...provider(), status: "stopped" };
        await this.finalStructured(state.cardId, input);
        return { state, card: buildFinalCard(input) };
      }
      await this.final(state.cardId, undefined, "stopped");
    }
    return {
      state,
      card: buildCard({
        status: state.status,
        body: state.fullText,
        streaming: false,
        replyToMessageId: state.replyToMessageId,
        rootId: state.rootId,
        chatId: state.chatId,
      }),
    };
  }

  /** A RunMirror takes ownership of the card content (see update()). */
  claimMirror(cardId: string): void {
    this.mirrorOwned.add(cardId);
  }

  releaseMirror(cardId: string): void {
    this.mirrorOwned.delete(cardId);
    this.turnContexts.delete(cardId);
  }

  /**
   * The owning mirror/session stream registers a live view of its turn so the
   * stop button can repaint style A with real steps/elapsed/answer. Cleared
   * when ownership is released (the turn ended or stood down).
   */
  setTurnContext(cardId: string, provider: () => Omit<FinalCardInput, "status">): void {
    this.turnContexts.set(cardId, provider);
  }

  isMirrorOwned(cardId: string): boolean {
    return this.mirrorOwned.has(cardId);
  }

  /**
   * Shutdown phase 1: snapshot every card a live turn still owns — a session
   * turn / run mirror with a registered context, or a card still holding bare
   * mirror ownership. Must run BEFORE the owners are stopped: stop() releases
   * mirror ownership, which empties the registry this reads. Released or
   * already-finalized cards are never captured. Returns the count (0 = the
   * common case, shutdown stays as fast as today).
   */
  captureShutdownCards(): number {
    const ids = new Set([...this.turnContexts.keys(), ...this.mirrorOwned]);
    this.shutdownCards = [];
    for (const cardId of ids) {
      if (this.cards.get(cardId)?.status !== "running") continue;
      const context = this.turnContexts.get(cardId);
      this.shutdownCards.push({ cardId, ...(context ? { context } : {}) });
    }
    return this.shutdownCards.length;
  }

  /**
   * Shutdown phase 2 (after the state flush, BEFORE exit): repaint each
   * captured card through the SAME style-A final a normal turn end uses, as
   * stopped (grey header) with the interruption answer. The turn's real steps
   * /elapsed/bot/session come from its captured context, so the panel is not
   * empty when it has steps. Bounded: a per-card timeout inside a total budget
   * (~2.5s), every card individually guarded — one failure never blocks the
   * others or the exit. A card finished/released since the snapshot is skipped.
   */
  async finalizeShutdownCards(options: { perCardTimeoutMs?: number; totalBudgetMs?: number } = {}): Promise<void> {
    const pending = this.shutdownCards ?? [];
    this.shutdownCards = undefined;
    if (pending.length === 0) return;
    const perCardTimeoutMs = options.perCardTimeoutMs ?? 1_500;
    const deadline = Date.now() + (options.totalBudgetMs ?? 2_500);
    await Promise.all(
      pending.map(async ({ cardId, context }) => {
        // A normal end won the race between snapshot and repaint: never
        // rewrite a card that is no longer a live streaming surface.
        if (this.cards.get(cardId)?.status !== "running") return;
        try {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) throw new Error("shutdown time budget exhausted");
          let base: Omit<FinalCardInput, "status"> = {};
          if (context) {
            try {
              base = context();
            } catch {
              // A broken live view must not cost the card its interruption notice.
            }
          }
          const input: FinalCardInput = { ...base, status: "stopped", answer: SHUTDOWN_INTERRUPT_ANSWER };
          await withTimeout(this.finalStructured(cardId, input), Math.min(perCardTimeoutMs, remainingMs));
          this.log("bridge.shutdown_card_finalized", { cardId });
        } catch (error) {
          this.log("bridge.shutdown_card_failed", { cardId, error: errorMessage(error) });
        }
      }),
    );
  }

  get(cardId: string): CardState {
    const state = this.cards.get(cardId);
    if (!state) throw new CardNotFoundError(cardId);
    return state;
  }

  findByReplyToMessageId(replyToMessageId: string): CardState | undefined {
    // Newest first: a thread can be answered twice, the last card is the live one.
    let found: CardState | undefined;
    for (const state of this.cards.values()) {
      if (state.replyToMessageId === replyToMessageId) found = state;
    }
    return found;
  }

  private remember(state: CardState): void {
    this.cards.set(state.cardId, state);
    while (this.cards.size > this.maxCards) {
      const oldest = this.cards.keys().next();
      if (oldest.done) break;
      this.cards.delete(oldest.value);
      this.mirrorOwned.delete(oldest.value);
      this.turnContexts.delete(oldest.value);
      this.pendingContent.delete(oldest.value);
    }
  }

  private uuid(state: CardState, sequence: number): string {
    return `${state.cardId}_${sequence}`;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reject after `ms` so one hung CardKit call cannot hold the shutdown open. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
