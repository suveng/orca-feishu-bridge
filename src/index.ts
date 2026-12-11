#!/usr/bin/env node
/**
 * orca-feishu-bridge: Feishu @mention -> Orca webhook -> reply back in Feishu.
 *
 *   Feishu  --(WS long connection)-->  this process  --(POST webhook)-->  Orca run
 *   mention arrives  -->  emoji ack + "正在回复…" CardKit card, before the forward
 *   run mirror (MIRROR_RUN)  -->  tails the run's pi session JSONL, renders
 *                                 the run's tool steps into that card while
 *                                 it runs (the answer lands in the final card)
 *   Orca run  --(POST /card/update)-->  this process  --> streams the answer into it
 *   Orca run  --(POST /card/final)-->  this process  --> done / failed / stopped
 *   Orca run  --(POST /reply)-->  this process  --(im.message.reply)-->  Feishu thread
 *   Orca wake  --(POST /notify)-->  this process  --(im.message.create)-->  Feishu chat
 *
 * ROUTING=session (README §3.6) adds a second inbound path: a bound Feishu
 * topic's message goes straight into its Orca chat (orca agent send), the
 * bridge polls agent read and streams it into the same card, and agent wait
 * ends the turn. Unbound topics get a pick-or-create prompt card.
 */
import { dirname } from "node:path";
import { CardService } from "./card-kit.ts";
import { loadConfig } from "./config.ts";
import { errorMessage, FeishuBridge } from "./feishu.ts";
import { forwardMentionWithCard } from "./forwarder.ts";
import { createBridgeHandlers } from "./handlers.ts";
import { envFilePath, instanceDir } from "./instance.ts";
import {
  acquireConnectionLock,
  describeConnectionLockBusy,
  releaseConnectionLock,
  type ConnectionLockAcquired,
} from "./locks.ts";
import { captureNotifyChatId } from "./notify-chat.ts";
import { createNewChatPanel } from "./new-chat.ts";
import { createChatsPanel } from "./chats-panel.ts";
import { createSpawnRunner } from "./orca-cli.ts";
import type { MentionPayload } from "./payload.ts";
import { ReactionService } from "./reactions.ts";
import {
  createNodeMirrorFs,
  createOrcaAutomationChatLookup,
  createOrcaChatTitleLookup,
  createOrcaRunsLookup,
  resolveMirrorTarget,
  RunMirror,
  sessionsDirForCwd,
  StaleCardBackstop,
} from "./run-mirror.ts";
import { createSchedPanel } from "./sched-panel.ts";
import { SentMessageStore } from "./sent-messages.ts";
import { SessionBindingStore } from "./session-bindings.ts";
import { createSessionRouter, routesToSession, type SessionRouter } from "./session-router.ts";
import { logMaxBytes, rotateLogIfNeeded, servicePaths } from "./service.ts";
import { runServiceCommand } from "./service-cli.ts";
import { startReplyServer, type BridgeHealth } from "./server.ts";
import { createSlashHandler } from "./slash-panel.ts";

function log(event: string, data: Record<string, unknown> = {}): void {
  const line = { ts: new Date().toISOString(), event, ...data };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/* envFilePath()/instanceDir() live in instance.ts: the service CLI has to
 * resolve the same paths, and the lock compares them by realpath. */

/** How many forwarded mentions keep their thread root for card stop logging. */
const MENTION_MEMORY = 500;

async function main(): Promise<void> {
  const config = loadConfig();
  const instance = instanceDir();

  // The autostart agent writes stdout/stderr into <instance>/logs/bridge.log.
  // Rotate it before anything is logged: copy-truncate keeps launchd's already
  // open file descriptor valid (a rename would send this run's logs into the
  // rotated file).
  const { logPath } = servicePaths({ instanceDir: instance });
  const rotation = rotateLogIfNeeded({ logPath, maxBytes: logMaxBytes() });
  if (rotation.rotated) {
    log("bridge.log_rotated", { logPath, bytes: rotation.size, rotatedTo: rotation.rotatedTo });
  }

  // One Feishu app id may hold only one long connection per machine: the
  // platform is in cluster mode and splits events between clients, so a second
  // bridge would silently steal half the messages. Same pid = reuse (a second
  // copy of this module in one process is not a second bridge); a dead pid is
  // reclaimed; a live foreign pid, or one from this checkout, is fatal.
  const lock = acquireConnectionLock({ appId: config.feishuAppId, instanceDir: instance });
  if (lock.status === "busy") {
    log(lock.reason === "foreign-instance" ? "bridge.instance_foreign" : "bridge.lock_busy", {
      appId: lock.owner.appId,
      ownerPid: lock.owner.pid,
      ownerInstanceDir: lock.owner.instanceDir,
      instanceDir: instance,
      locksFile: lock.locksFile,
      message: describeConnectionLockBusy(lock),
    });
    process.exit(2);
  }
  logConnectionLock(lock, instance);

  // Release on every exit path, including an uncaught throw: a lock left behind
  // by a crash would still be reclaimed (dead pid), but not leaving it is free.
  const releaseLock = () => releaseConnectionLock({ appId: config.feishuAppId });
  process.on("exit", releaseLock);

  // Captured at runtime when FEISHU_NOTIFY_CHAT_ID is unset: the owner should not
  // have to hunt for a chat id, so the first DM/@mention becomes the notify target.
  let notifyChatId = config.notifyChatId;
  const captureNotifyChat = (chatId: string, chatType: "group" | "p2p"): void => {
    if (notifyChatId || !chatId) return;
    // Point /notify at this chat immediately, then try to remember it on disk.
    notifyChatId = chatId;
    captureNotifyChatId({ envPath: envFilePath(), chatId, chatType, log });
  };

  // The automation only knows chat_id/reply_to_message_id when it calls /card/*,
  // so remember which thread each forwarded message belongs to. That is what
  // lets a stop press log `root_id` instead of just a message id.
  const mentions = new Map<string, { rootId: string; chatId: string }>();
  const rememberMention = (messageId: string, rootId: string, chatId: string): void => {
    mentions.set(messageId, { rootId, chatId });
    while (mentions.size > MENTION_MEMORY) {
      const oldest = mentions.keys().next();
      if (oldest.done) break;
      mentions.delete(oldest.value);
    }
  };

  // Group/thread trigger policy, fixed at start (change .env + restart).
  const group = {
    policy: config.groupPolicy,
    keywords: config.groupKeywords,
    replyTrigger: config.replyTrigger,
  };

  // The ids of every message this bridge sends, so REPLY_TRIGGER still knows
  // the second half of a thread after a restart.
  const sentMessages = new SentMessageStore({ path: config.stateFile, log });

  // Session routing (ROUTING=session): Feishu conversation → Orca session id,
  // persisted in the SAME state file (one atomic writer, README §3.6).
  const bindings = new SessionBindingStore(sentMessages);

  // Declared before the bridge so the card callback can reach it; assigned below.
  let cards: CardService | undefined;

  // One snapshot source for GET /health and `/status`, so the two never drift.
  const connectionHealth = (): BridgeHealth => {
    const connection = feishu.connectionHealth();
    return {
      feishu_connected: connection.connected,
      feishu_connection_state: connection.state,
      feishu_reconnect_attempts: connection.reconnect_attempts,
    };
  };

  // `/help` and `/status`, answered by the bridge instead of Orca.
  const handleSlashCommand = createSlashHandler({
    health: connectionHealth,
    notifyChatConfigured: () => Boolean(notifyChatId),
    notifyChatId: () => notifyChatId,
    inboxDir: config.inboxDir,
    group,
    log,
  });

  // `/sched` and `/model`: the only commands that shell out to the orca CLI.
  // Orca owns those automations; this process only reads and asks for edits.
  const orcaRun = createSpawnRunner(config.orcaCli);
  const schedPanel = createSchedPanel({
    run: orcaRun,
    ...(config.ownerOpenId ? { ownerOpenId: config.ownerOpenId } : {}),
    ...(config.mentionAutomationId ? { mentionAutomationId: config.mentionAutomationId } : {}),
    presets: config.modelPresets,
    bridgeDir: dirname(envFilePath()),
    port: config.port,
    log,
  });

  // `/new`: forward a synthetic rotate payload to the @mention automation
  // through the normal mention path; the RUN creates the fresh chat and
  // repoints the automation (the bridge has no Orca caller identity, so it
  // must never run `orchestration send` itself). Owner-gated like the mutating
  // card buttons; until the run's edit lands, mentions stay on the old chat.
  const newChatPanel = createNewChatPanel({
    ...(config.ownerOpenId ? { ownerOpenId: config.ownerOpenId } : {}),
    ...(config.mentionAutomationId ? { mentionAutomationId: config.mentionAutomationId } : {}),
    botName: config.botName,
    log,
  });

  // `/chats` + `/where`: list the bot's Orca chats, bind/unbind this topic
  // (owner-gated), and 新建一条 — which forwards a synthetic new_session
  // mention through the same webhook path (the RUN creates and binds the chat).
  const chatsPanel = createChatsPanel({
    run: orcaRun,
    botName: config.botName,
    bindings,
    ...(config.ownerOpenId ? { ownerOpenId: config.ownerOpenId } : {}),
    port: config.port,
    forwardMention: (payload) => forwardViaWebhook(payload),
    log,
  });

  // The dispatch order lives in handlers.ts: `/sched` + `/model` before `/new`
  // before `/chats` + `/where` before `/help` + `/status` for text; sched/model
  // buttons before chats buttons before the stop button for cards. It is
  // created lazily so it can reach the Feishu client below.
  let handlers: ReturnType<typeof createBridgeHandlers> | undefined;
  const bridgeHandlers = (): ReturnType<typeof createBridgeHandlers> => {
    handlers ??= createBridgeHandlers({
      sched: schedPanel,
      newChat: newChatPanel,
      chats: chatsPanel,
      slash: handleSlashCommand,
      // A DM is how the owner claims the notify chat; `/help` counts as a message.
      beforeSlash: (event) => {
        if (event.chatType === "p2p") captureNotifyChat(event.chatId, "p2p");
      },
      stop: async (value, operatorOpenId) => cards?.handleStop(value, operatorOpenId) ?? undefined,
      replyText: (messageId, text) => feishu.replyText(messageId, text),
      log,
    });
    return handlers;
  };

  const feishu = new FeishuBridge({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    domain: config.domain,
    inboxDir: config.inboxDir,
    group,
    sentMessages,
    onSlashCommand: (event, actions) => bridgeHandlers().onSlashCommand(event, actions),
    log,
    onMention: async (payload) => {
      rememberMention(payload.message_id, payload.root_id, payload.chat_id);
      captureNotifyChat(payload.chat_id, payload.chat_type);
      // Session routing: a bound topic goes straight into its Orca chat; an
      // unbound one gets the pick-or-create prompt card. The synthetic /new
      // (rotate) and 新建一条 (new_session) payloads still take the webhook
      // path in BOTH modes — only the automation RUN can create chats.
      if (routesToSession(config.routing, payload)) {
        await sessionRouter().route(payload);
        return;
      }
      await forwardViaWebhook(payload);
    },
    onCardAction: (event) => bridgeHandlers().onCardAction(event),
  });

  cards = new CardService({
    api: feishu.cardKitApi(),
    log,
    rootIdFor: (replyToMessageId) => mentions.get(replyToMessageId)?.rootId,
  });
  const cardService = cards;

  // Run mirror: after a forward, tail the run's pi session JSONL and render
  // the tool steps into the pre-created card while the run works; the answer
  // appears once, in the final card (run-mirror.ts).
  const mirrorFs = createNodeMirrorFs();
  const mirrorRunner = createSpawnRunner(config.orcaCli);
  const runsLookup = createOrcaRunsLookup(mirrorRunner, config.mentionAutomationId);
  // The automation CONFIG names the chat the next run resumes (bot.chat): right
  // after /new the latest run still belongs to the OLD chat, so the config —
  // not run history — is authoritative for the pre-forward mirror target.
  const automationChatFor = config.mentionAutomationId
    ? createOrcaAutomationChatLookup(mirrorRunner, config.mentionAutomationId)
    : undefined;
  // pi names sessions after the chat title: after /new rotates the automation
  // into a fresh chat, the session file matches the chat title, not a run title.
  const chatTitleFor = createOrcaChatTitleLookup(mirrorRunner, config.botName);
  const mirrors = new Set<RunMirror>();
  const backstops = new Set<StaleCardBackstop>();

  // Shared by the instant pre-create on mention and POST /card/create: the
  // card's message id counts as a bot message for REPLY_TRIGGER.
  const createStreamingCard = async (input: { chatId: string; replyToMessageId: string }) => {
    const state = await cardService.create(input);
    sentMessages.remember(state.messageId);
    return { cardId: state.cardId, messageId: state.messageId };
  };

  // Instant emoji ack on the mention, settled to DONE/CRY when the run ends.
  // REACT_EMOJI="" disables it (the service then no-ops).
  const reactions = new ReactionService({
    api: feishu.reactionApi(),
    emoji: config.reactEmoji,
    log,
  });

  // The webhook mention path: instant ack + pre-created streaming card +
  // forward + run mirror. Webhook mode uses it for every mention; session
  // mode only for the synthetic /new and 新建一条 payloads.
  const forwardViaWebhook = async (payload: MentionPayload): Promise<void> => {
    // Fastest ack (~200ms, one API call): fire and forget, it must never
    // delay the card or the forward, and it never throws.
    void reactions.ack(payload.message_id);
    // The "正在回复…" card lands now, not after the run's ~25s cold start;
    // its id rides in the webhook body so the run updates this same card.
    const forwardTimeMs = Date.now();
    // Resolve the session file the mirror would attach to BEFORE the forward
    // (runs in parallel with the card pre-create): mirrored:true is only
    // promised when the file already exists — a reused chat's file may be
    // old, but it must be there. Otherwise the run drives the card itself.
    const mirrorTargetPromise = config.mirrorEnabled
      ? resolveMirrorTarget({
          sessionsDir: sessionsDirForCwd(config.mirrorBotCwd),
          runs: runsLookup,
          ...(automationChatFor ? { automationChatFor } : {}),
          chatTitleFor,
          fs: mirrorFs,
          log,
        })
      : undefined;
    let mirroredCardId: string | undefined;
    await forwardMentionWithCard({
      webhookUrl: config.orcaWebhookUrl,
      secret: config.bridgeSecret,
      payload,
      log,
      createCard: async (input) => {
        const card = await createStreamingCard(input);
        mirroredCardId = card.cardId;
        return card;
      },
      ...(mirrorTargetPromise ? { resolveMirrored: async () => Boolean(await mirrorTargetPromise) } : {}),
    });
    const mirrorTarget = mirrorTargetPromise ? await mirrorTargetPromise : undefined;
    // With a card in hand AND a resolved session file, mirror the run into
    // it: the body carried mirrored:true, so the prompt tells the run not to
    // stream itself. Without a resolved file no mirrored flag went out and
    // the run drives the card — the mirror must not claim it.
    let mirror: RunMirror | undefined;
    if (config.mirrorEnabled && mirroredCardId && mirrorTarget) {
      log("bridge.mirror_expected", {
        cardId: mirroredCardId,
        file: mirrorTarget.filePath,
        sessionName: mirrorTarget.sessionName,
      });
      const activeMirror = new RunMirror({
        cardId: mirroredCardId,
        messageId: payload.message_id,
        forwardTimeMs,
        sessionsDir: sessionsDirForCwd(config.mirrorBotCwd),
        cards: cardService,
        runs: runsLookup,
        botName: config.botName,
        // The resolver already found this file before the forward: the
        // mirror attaches to it directly instead of re-deriving it (a second
        // discovery could fail on timing where the resolver succeeded).
        expected: { filePath: mirrorTarget.filePath, sessionName: mirrorTarget.sessionName },
        chatTitleFor,
        // Discovery fallback (no expected target): the pinned chat title is
        // the deterministic session name while the run has no chatSessionId.
        ...(automationChatFor ? { automationChatFor } : {}),
        fs: mirrorFs,
        log,
        pollMs: config.mirrorPollMs,
        maxSteps: config.mirrorMaxSteps,
        includeThinking: config.mirrorIncludeThinking,
        idleEndMs: config.mirrorIdleMs,
        onFinal: (outcome) => void reactions.settle(payload.message_id, outcome),
      });
      mirror = activeMirror;
      mirrors.add(activeMirror);
      void activeMirror
        .start()
        .catch((error: unknown) => log("bridge.mirror_error", { cardId: mirroredCardId, error: errorMessage(error) }))
        .finally(() => mirrors.delete(activeMirror));
    }
    // Hard backstop: no pre-created card may sit at 正在回复… forever, even
    // when the mirror never attached and the run never finalized.
    if (mirroredCardId) {
      const backstop = new StaleCardBackstop({
        cardId: mirroredCardId,
        forwardTimeMs,
        cards: cardService,
        botName: config.botName,
        staleMs: config.mirrorStaleMs,
        log,
        stopMirror: () => mirror?.stop(),
        onFinal: () => void reactions.settle(payload.message_id, "done"),
      });
      backstops.add(backstop);
      void backstop
        .start()
        .catch((error: unknown) => log("bridge.card_stale_error", { cardId: mirroredCardId, error: errorMessage(error) }))
        .finally(() => backstops.delete(backstop));
    }
  };

  // Session router (ROUTING=session): created lazily so it can reach the card
  // service and reactions above; turns are queued per Orca session.
  let router: SessionRouter | undefined;
  const sessionRouter = (): SessionRouter =>
    (router ??= createSessionRouter({
      run: orcaRun,
      bindings,
      cards: cardService,
      createCard: createStreamingCard,
      replyCard: (messageId, card) => feishu.replyCard(messageId, card),
      replyText: (messageId, text) => feishu.replyText(messageId, text),
      ack: (messageId) => void reactions.ack(messageId),
      settle: (messageId, outcome) => void reactions.settle(messageId, outcome),
      log,
      botName: config.botName,
      // The footer's 上下文/model items: the bound chat's pi session file lives
      // in the same bot sessions dir the run mirror uses.
      sessionsDir: sessionsDirForCwd(config.mirrorBotCwd),
      modelFallback: config.modelPresets.find((preset) => preset.model)?.model,
      pollMs: config.sessionPollMs,
      turnTimeoutMs: config.sessionTurnTimeoutMs,
      maxSteps: config.mirrorMaxSteps,
    }));

  const server = await startReplyServer({
    port: config.port,
    secret: config.bridgeSecret,
    notifyChatId: () => notifyChatId,
    log,
    // /reply renders markdown (text / post / card) instead of shipping raw `**`.
    reply: async (chatId, replyToMessageId, text) => {
      log("reply.received", { chatId, replyToMessageId, chars: text.length });
      return feishu.replyMarkdown(replyToMessageId, text);
    },
    // Background wakes: no thread to reply into, no @mention to wait for.
    notify: async (chatId, text) => {
      log("notify.received", { chatId, chars: text.length });
      return feishu.sendText(chatId, text);
    },
    cards: {
      create: createStreamingCard,
      update: async (cardId, text) => {
        const updated = await cardService.update(cardId, text);
        return { chars: updated.card.fullText.length, pushed: updated.pushed };
      },
      final: async (cardId, text, status) => {
        const state = await cardService.final(cardId, text, status);
        return { status: state.status, replyToMessageId: state.replyToMessageId };
      },
    },
    // 新建一条: the automation run reports the fresh chat it created; the key
    // rode in the webhook body (bind_key). Persist immediately: a bind must
    // survive a crash right after the button press.
    sessionBind: ({ key, sessionId, title }) => {
      bindings.bind(key, { sessionId, ...(title ? { title } : {}), boundAt: Date.now(), boundBy: "automation" });
      bindings.flush();
    },
    reactions: { settle: (messageId, outcome) => reactions.settle(messageId, outcome) },
    health: connectionHealth,
  });

  log("bridge.started", {
    port: server.port,
    domain: config.domain,
    webhookHost: new URL(config.orcaWebhookUrl).host,
    notifyChatConfigured: Boolean(config.notifyChatId),
    notifyChatPending: !config.notifyChatId,
    inboxDir: config.inboxDir,
    groupPolicy: group.policy,
    groupKeywords: group.keywords,
    replyTrigger: group.replyTrigger,
    stateFile: config.stateFile,    ownerConfigured: Boolean(config.ownerOpenId),
    mentionAutomationId: config.mentionAutomationId ?? null,
    botName: config.botName,
    orcaCli: config.orcaCli,
    modelPresets: config.modelPresets.map((preset) => preset.id),
    reactEmoji: config.reactEmoji || null,
    mirrorRun: config.mirrorEnabled,
    mirrorPollMs: config.mirrorPollMs,
    mirrorMaxSteps: config.mirrorMaxSteps,
    mirrorIncludeThinking: config.mirrorIncludeThinking,
    mirrorBotCwd: config.mirrorBotCwd,
    mirrorStaleMs: config.mirrorStaleMs,
    routing: config.routing,
    sessionPollMs: config.sessionPollMs,
    sessionTurnTimeoutMs: config.sessionTurnTimeoutMs,
  });

  try {
    await feishu.start();
  } catch (error) {
    await server.close();
    throw error;
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log("bridge.stopping", { signal });
    // Snapshot the live turn cards BEFORE stopping the owners: RunMirror.stop()
    // releases mirror ownership, which would empty the registry the finalizer
    // reads. Cheap and synchronous; with no active card this is a no-op.
    cardService.captureShutdownCards();
    for (const mirror of mirrors) mirror.stop();
    for (const backstop of backstops) backstop.stop();
    router?.stopAll();
    await server.close();
    await feishu.stop();
    sentMessages.dispose();
    // After the state flush, before exit: repaint every card the process still
    // owned mid-stream as interrupted (bounded ~2.5s, per-card guarded), so a
    // restart never leaves a card stuck at 正在回复… forever.
    await cardService.finalizeShutdownCards();
    releaseLock();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

/** One line saying which app id we hold and whether it was reclaimed/reused. */
function logConnectionLock(lock: ConnectionLockAcquired, instance: string): void {
  const rejected = lock.reclaimed;
  log(rejected ? "bridge.lock_reclaimed" : lock.reused ? "bridge.lock_reused" : "bridge.lock_acquired", {
    appId: lock.owner.appId,
    pid: lock.owner.pid,
    instanceDir: instance,
    locksFile: lock.locksFile,
    ...(rejected ? { stalePid: rejected.pid, staleInstanceDir: rejected.instanceDir } : {}),
  });
}

/** `node src/index.ts service install|uninstall|status` — macOS autostart (§6). */
if (process.argv[2] === "service") {
  process.exit(runServiceCommand(process.argv.slice(3)));
}

main().catch((error) => {
  log("bridge.failed", { error: errorMessage(error) });
  process.exit(1);
});
