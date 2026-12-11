/**
 * The one place where the bridge's message/card handlers are composed.
 *
 * Two dispatch chains, both ordered by specificity, and both worth testing on
 * their own because getting the order wrong is silent:
 *
 *   text   `/sched`, `/model` (Orca automations) → `/new` (forward rotate=true
 *          to the automation; the run rotates the shared conversation)
 *          → `/chats`, `/where` (session routing) → `/help`, `/status` (bridge)
 *          → anything else continues to Orca as ordinary text
 *   card   `/sched` + `/model` buttons (repaint, plus a text refusal for a
 *          non-owner) → `/chats` buttons (bind/unbind/page/new-session)
 *          → the reply card's stop button → ignored
 *
 * `index.ts` keeps the wiring (config, clients, log) and this file keeps the
 * order, so a test can drive it with fakes instead of a Feishu app.
 */
import type { MentionPayload } from "./payload.ts";
import type { SchedOutcome } from "./sched-panel.ts";
import type { SlashEvent } from "./slash-commands.ts";

/** The parts of `SlashActions` the chain passes through untouched. */
export type HandlerActions = {
  replyText: (messageId: string, text: string) => Promise<string | undefined>;
  replyCard: (messageId: string, card: object) => Promise<string | undefined>;
  /** The normal mention forwarding path; only `/new` uses it (rotate payload). */
  forwardMention?: (payload: MentionPayload) => Promise<void>;
};

export type CardActionInput = {
  messageId: string;
  chatId?: string;
  operatorOpenId?: string;
  value: unknown;
};

export type BridgeHandlerDeps = {
  /** `/sched` + `/model` (shells out to the orca CLI). */
  sched: {
    handleCommand: (event: SlashEvent, actions: HandlerActions) => Promise<boolean>;
    handleCardAction: (event: CardActionInput) => Promise<SchedOutcome | undefined>;
  };
  /** `/help` + `/status` (bridge-internal only). */
  slash: (event: SlashEvent, actions: HandlerActions) => Promise<boolean>;
  /** `/new` (forwards rotate=true to the @mention automation; owner-gated).
   *  Optional so a caller that only wires the other panels still type-checks. */
  newChat?: {
    handleCommand: (event: SlashEvent, actions: HandlerActions) => Promise<boolean>;
  };
  /** `/chats` + `/where` (session routing; binding buttons owner-gated).
   *  Optional: webhook-only callers never wire it. */
  chats?: {
    handleCommand: (event: SlashEvent, actions: HandlerActions) => Promise<boolean>;
    handleCardAction: (event: CardActionInput) => Promise<{ card?: object; text?: string } | undefined>;
  };
  /** Runs before either slash handler, e.g. DM → notify-chat capture. */
  beforeSlash?: (event: SlashEvent) => void;
  /** The reply card's stop button. */
  stop: (value: unknown, operatorOpenId?: string) => Promise<{ card?: object } | undefined>;
  /** Used for the owner-gate refusal (Feishu has no ephemeral bot message). */
  replyText: (messageId: string, text: string) => Promise<unknown>;
  log: (event: string, data?: Record<string, unknown>) => void;
};

export function createBridgeHandlers(deps: BridgeHandlerDeps) {
  return {
    /** Returns true when the bridge answered; false lets Orca see the text. */
    async onSlashCommand(event: SlashEvent, actions: HandlerActions): Promise<boolean> {
      deps.beforeSlash?.(event);
      if (await deps.sched.handleCommand(event, actions)) return true;
      if (deps.newChat && await deps.newChat.handleCommand(event, actions)) return true;
      if (deps.chats && await deps.chats.handleCommand(event, actions)) return true;
      return deps.slash(event, actions);
    },

    /** Returns the card to repaint in place, or undefined to leave it alone. */
    async onCardAction(event: CardActionInput): Promise<object | undefined> {
      let outcome = await deps.sched.handleCardAction(event);
      if (!outcome && deps.chats) outcome = await deps.chats.handleCardAction(event);
      if (!outcome) return await deps.stop(event.value, event.operatorOpenId).then((result) => result?.card);

      if (outcome.text && event.messageId) {
        // A card update alone is easy to miss, and the refusal is the answer.
        await deps.replyText(event.messageId, outcome.text).catch((error: unknown) => {
          deps.log("feishu.card_reply_failed", {
            messageId: event.messageId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      return outcome.card;
    },
  };
}
