# orca-feishu-bridge

Feishu ↔ Orca bridge: @mention the bot in Feishu → wake an Orca agent via its
automation webhook → post the agent's answer back in the same Feishu thread.
The same process can also push an Orca background wake (PR watch, reminder,
worker report) into Feishu without waiting for anybody to @mention the bot.
Group triggering is configurable (§3.1: @bot / keywords / reply-to-bot / every
message), and `/help` + `/status` are registered in the Feishu slash panel (§3.2).
Scheduled tasks are **Orca automations**: `/sched` lists the ones named
`Feishu sched:` and pauses / deletes / retargets them through the `orca` CLI
(§3.3), and `/model` switches the @mention automation's model or reasoning
effort (§3.4). `/new` asks the automation run to rotate the shared conversation
it reuses (§3.4). All writes are owner-gated. One app id may hold only one long
connection per machine, enforced by a connection lock (§6.1), and a macOS
LaunchAgent can start the bridge at login (§6.2). Every gap against
pi-feishu-bridge is listed by name in §3.5 and §6.3.

```
Feishu group/DM ──WS long conn──► this bridge ──POST webhook──► Orca automation run
                                                                      │
Feishu thread ◄──im.message.reply── this bridge ◄──POST /reply────────┤
                                                                      │
Feishu thread ◄──cardkit update──── this bridge ◄──POST /card/*───────┘
                  ("正在回复…" card, streamed, with a 停止 button)
Feishu thread ◄──cardkit update──── this bridge ◄──tails the run's pi session JSONL
                  (live run mirror: tool steps while running, §3)

Feishu chat   ◄──im.v1.message.create── this bridge ◄──POST /notify─── Orca background wake
```

- **Node ≥ 22.18**, no build step (Node strips the TypeScript types).
- One process: Feishu event listener, Orca webhook forwarder, local HTTP
  endpoint (`/reply`, `/notify`, `/card/*`, `/health`).
- No credentials in the repo: everything comes from env (`.env` is gitignored).

## 1. One command: app + config, no file editing

Use a **new, separate app** for this bridge. The Feishu long connection lets
several clients connect with the same app id, and the platform then splits
events between them — so sharing the app with `pi-feishu-bridge` means each
process sees only some of the messages.

```sh
git clone https://github.com/suveng/orca-feishu-bridge.git
cd orca-feishu-bridge
npm install
npm run setup        # = node src/setup.ts
```

That single command walks the whole connection setup. In order:

1. **QR scan creates the app.** The QR (and the URL behind it) is printed in the
   terminal; scan it with Feishu/Lark (mobile app → **+** → scan) or open the URL
   where you are logged in. On the confirm page approve the extra permissions:
   - `application:app_slash_command:write` — slash-command panel registration.
   - `im:message.group_msg` — **sensitive**: all messages in a group, not only
     the ones that @mention the bot; Feishu needs an admin's approval there.

   `FEISHU_APP_ID`, `FEISHU_APP_SECRET` and `FEISHU_DOMAIN` (feishu vs lark comes
   from the tenant the platform reports) are written into `.env`.
2. **`BRIDGE_SECRET` is generated** (64 hex chars) if it is missing or still a
   placeholder, and **`PORT` is defaulted** to `19800` if missing/invalid.
3. **The Orca automation command is printed** with the secret read from `.env`
   (`set -a; . ./.env; set +a` — it is never echoed or pasted). If the automation
   does not exist yet, run that command now.
4. **It asks for the automation URL.** In Orca open the automation card and click
   **Copy URL**, then paste it. The value is validated as an `http(s)` URL before
   it is written; a wrong paste is refused and asked again.
5. **`FEISHU_NOTIFY_CHAT_ID` stays empty on purpose.** The chat id does not exist
   until the bot has seen a message, so the bridge captures it from the first DM
   or @mention (any message counts, `/help` included; under `GROUP_POLICY=open`
   a plain group message counts too), logs `bridge.notify_chat_captured`, and
   writes it back into `.env` — from then on `POST /notify` without a `chat_id`
   lands in that same chat.

So the human does exactly two things: scan a QR code and paste one URL. `.env`
is written by setup, not by hand.

Setup is re-runnable and idempotent: it reuses the app already in `.env` (no
second app, no second scan), keeps every value that is already valid, and only
fills what is missing. Flags for the non-interactive cases:

| Flag | Effect |
| --- | --- |
| `--orca-webhook <url>` | write this automation URL instead of asking |
| `--notify-chat <oc_…>` | pin the notify chat instead of waiting for the first message |
| `--port <number>` | local HTTP port (default `19800`) |
| `--group-policy <mention\|open>` | who may trigger in a group: `mention` (default) only @bot, `open` every group/thread message |
| `--group-keywords <a,b>` | comma-separated words that trigger without @ (`""` clears them) |
| `--reply-trigger <on\|off>` | replying to a bot message continues without @ |
| `--owner-open-id <ou_…>` | the only user allowed to use the mutating `/sched` and `/model` buttons (§3.3); `""` clears it |
| `--mention-automation-id <uuid>` | the `Feishu: answer @mention` automation the `/model` card edits (§3.4) |
| `--bot-name <name>` | the Orca bot the bridge runs as (default `gh`); `/new`'s rotate text names this bot so the run creates the fresh conversation as it (§3.4) |
| `--react-emoji <s>` | instant ack reaction on a mention (default `Get`); `""` disables reactions (§3) |
| `--rescan` | create another app even though `.env` already has credentials |
| `-h`, `--help` | usage |

If the tenant refuses the extra permissions (sensitive scope not approved, or
the platform has not enabled the additive-scope gray-scale), setup says so and
**retries with the platform default permissions** instead of failing — the app
still gets created. You can add 「获取群组中所有消息」 later in the developer
console (权限管理) and publish a new version.

### What only a human can do in the Feishu console

Not file editing, but not automatable either (`npm run setup` prints the same
list, and the QR flow cannot finish them):

1. **Version Management → Create version → Publish**, then have an admin
   approve it. The bot does nothing until the version is published.
2. **Events & Callbacks → Event Configuration**: keep **long connection** (not
   the webhook URL mode) and add the event `im.message.receive_v1`.
   Add `card.action.trigger` as well if you want the stop button on the reply
   card to work, and every button on the `/sched` and `/model` cards
   (without it the buttons render but pressing them fails).
3. **Add features → Bot**: enable the bot capability (the QR template usually
   does this; check it).
4. Add the bot to a group (group settings → Bots → Add bot) or open a DM with
   it — that first message is what the bridge captures as the notify chat.

<details>
<summary>Prefer to create the app by hand?</summary>

Open <https://open.feishu.cn/app> (or <https://open.larksuite.com/app> for
Lark) → **Create custom app**, add the same scopes:

- `im:message.receive_v1` (receive messages, the event subscription scope)
- `im:message` + `im:message:send_as_bot` (reply as the bot)
- `im:chat:readonly` (chat type lookup, optional but harmless)
- `contact:user.base:readonly` — **optional**, only used to put the sender's
  display name in the payload. Without it the bridge falls back to the
  sender's `open_id`.

Do the console steps above, then run `npm run setup`: it sees the app id/secret
already in `.env` (paste them there once) and skips the scan, still generating
the secret, the port and asking for the automation URL.
</details>

## 2. What setup wrote into `.env`

Reference only — setup maintains this file:

| Variable | Meaning |
| --- | --- |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | Credentials of the **new** app (from the QR scan) |
| `FEISHU_DOMAIN` | `feishu` (default, open.feishu.cn) or `lark` (open.larksuite.com) |
| `ORCA_WEBHOOK_URL` | The automation's webhook URL (automation card → **Copy URL**) |
| `BRIDGE_SECRET` | Generated by setup if missing; sent to Orca as `X-Bridge-Secret`, required as bearer on `/reply` and `/notify` |
| `PORT` | Local HTTP port, default `19800`, bound to `127.0.0.1` |
| `FEISHU_NOTIFY_CHAT_ID` | Where `POST /notify` lands when the body has no `chat_id`; empty until the first DM/@mention is captured, override with `npm run setup -- --notify-chat oc_…` |
| `GROUP_POLICY` | `mention` (default) or `open` — who may wake the automation in a group/thread; DMs always pass. See §3.1 |
| `GROUP_KEYWORDS` | **Optional.** Comma/semicolon-separated words that trigger without @ under `mention` |
| `REPLY_TRIGGER` | `on`/`off` (default `off`): replying to a bot message continues without @ |
| `REACT_EMOJI` | **Optional.** Instant ack reaction on a mention (default `Get`, same as pi-feishu-bridge); settled to `DONE`/`CRY` when the run ends. Empty string disables reactions. `npm run setup -- --react-emoji <s>` |
| `BRIDGE_STATE_FILE` | **Optional.** Where the outbound message ids are remembered for `REPLY_TRIGGER`; defaults to `.bridge-state.json` next to `.env` |
| `BRIDGE_INBOX_DIR` | **Optional.** Where attachments are downloaded: `<dir>/<message_id>/<name>`. Defaults to `<repo>/inbox` (gitignored) |
| `OWNER_OPEN_ID` | **Optional but needed for writes.** The only Feishu user (`ou_…`) allowed to press the mutating `/sched` and `/model` buttons and to use `/new`. Unset = nobody can mutate; listing stays open. See §3.3 |
| `ORCA_MENTION_AUTOMATION_ID` | **Optional.** The `Feishu: answer @mention` automation (full UUID) the `/model` card edits and `/new`'s rotate text names (the run repoints it). Without it `/model` is read-only and `/new` refuses. See §3.4 |
| `ORCA_BOT_NAME` | **Optional.** The Orca bot the bridge runs as (default `gh`); `/new`'s rotate text names it and the automation run creates the fresh conversation with `orchestration send --to bot:<name> --chat new` (the bridge never runs that itself). `npm run setup -- --bot-name <name>` |
| `MODEL_PRESETS` | **Optional.** The fixed `/model` list: `低思考\|effort=low,高思考\|effort=high`. Defaults to low/medium/high |
| `ORCA_CLI` | **Optional.** The `orca` binary the bridge spawns; defaults to `orca` from `PATH` |
| `MIRROR_RUN` | **Optional.** `on` (default) / `off`: mirror the run's tool steps into the pre-created card while it runs (§3, “Live run mirror”) |
| `MIRROR_POLL_MS` | **Optional.** Mirror poll interval, default `1500` (250–60000) |
| `MIRROR_MAX_STEPS` | **Optional.** Newest tool steps rendered on the card, default `12` (1–100) |
| `MIRROR_INCLUDE_THINKING` | **Optional.** `on`/`off` (default `off`): also render the model's thinking blocks as progress lines |
| `MIRROR_IDLE_MS` | **Optional.** Session file silent this long = run over, default `90000` (backstop; long tool calls write nothing) |
| `MIRROR_STALE_MS` | **Optional.** Hard backstop: a pre-created card still running this long after its forward is finalized `done` with a note that the live mirror did not attach, default `600000` (10 min, 10000–86400000) |
| `MIRROR_BOT_CWD` | **Optional.** The Orca bot folder the webhook run executes in; its pi session directory is derived from it. Default `~/.orca/bots/gh` |
| `BRIDGE_ENV_FILE` | **Optional.** Path of the `.env` the bridge writes the captured chat id into; defaults to `./.env`, only needed when the env does not come from the working directory. The directory of this file is the instance dir for the connection lock and the LaunchAgent (§6) |
| `BRIDGE_LOCKS_FILE` | **Optional.** Connection-lock file; default `~/.orca-feishu-bridge/locks.json`. Machine-global on purpose (§6.1) |
| `BRIDGE_LOG_MAX_BYTES` | **Optional.** Rotate `<instance>/logs/bridge.log` on start once it passes this size (default 5 MiB, one generation kept as `bridge.log.1`) |
| `BRIDGE_NODE_BIN` | **Optional.** Node binary the LaunchAgent runs (default: the node that ran `service install`; pin it when using fnm/volta) |
| `BRIDGE_ENTRY` | **Optional.** Entry file the LaunchAgent runs (default: this repo's `src/index.ts`) |
| `BRIDGE_SERVICE_PATH` | **Optional.** `PATH` the LaunchAgent gets (default `~/.pi/agent/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, so `orca`/`ORCA_CLI` resolves) |
| `BRIDGE_LAUNCH_AGENTS_DIR` | **Optional, tests only.** Where plists are written (default `~/Library/LaunchAgents`) |

A `.env` that does not exist yet is seeded from `.env.example` and created with
mode `0600`. Placeholder values (`cli_xxx…`, `change-me…`, `<…>`) are treated as
unset, so an `.env.example` copy can never leak a fake secret into Orca.

### How `FEISHU_NOTIFY_CHAT_ID` fills itself

Start the bridge, then DM the bot (or @mention it in the group you want
notifications in). The bridge logs:

```json
{"ts":"…","event":"bridge.notify_chat_captured","chatId":"oc_…","chatType":"p2p","persisted":true,"note":"saved to .env; POST /notify without chat_id now lands here"}
```

and writes the id into `.env`, so the next start already knows it. A DM gives
you the owner DM (any DM, including `/help`); an @mention gives you that group,
and under `GROUP_POLICY=open` the first group message does too. `persisted:false`
means the env came from the process environment instead of a file — set
`FEISHU_NOTIFY_CHAT_ID` (or `BRIDGE_ENV_FILE`) yourself in that case.

## 3. What the bridge sends to Orca

On a group @mention (or any DM), the bridge POSTs JSON to `ORCA_WEBHOOK_URL`.
The shared secret travels in the body as `bridge_secret` (and, for
compatibility, in the header `X-Bridge-Secret: $BRIDGE_SECRET` — but Orca's
webhook filters cannot see credential-like headers, so rules must match the
body field):

```json
{
  "chat_id": "oc_xxx",
  "message_id": "om_xxx",
  "root_id": "om_thread_root_or_own_message_id",
  "sender_name": "Alice",
  "sender_open_id": "ou_xxx",
  "chat_type": "group",
  "bridge_secret": "<BRIDGE_SECRET>",
  "card_id": "738...",
  "mirrored": true,
  "text": "帮我看看这个报错",
  "quote": "（上一条被引用的消息，纯文本，最多 8000 字符）",
  "attachments": [
    {
      "kind": "image",
      "path": "/Users/me/orca-feishu-bridge/inbox/om_xxx/image-1.png",
      "name": "image-1.png",
      "bytes": 48213
    }
  ]
}
```

| Field | Always | Meaning |
| --- | --- | --- |
| `chat_id` | yes | Chat to answer in |
| `message_id` | yes | The @mention; `/reply` and `/card/create` target it |
| `root_id` | yes | Thread root; the automation's `subject-from=body.root_id` folds on it |
| `sender_name` / `sender_open_id` | yes | Who wrote it (`sender_name` falls back to the open_id without `contact:user.base:readonly`) |
| `chat_type` | yes | `group` or `p2p` |
| `bridge_secret` | yes | The shared secret; the automation's `where=` matches it (header-based filters don't work: Orca excludes credential-like headers from webhook filter paths) |
| `card_id` | only when the bridge pre-created the streaming card (the normal case) | Id of the 正在回复… card already posted in the thread; the run streams into it with `/card/update` + `/card/final` instead of calling `/card/create`. Absent when the pre-create failed — then the run creates its own card as before |
| `mirrored` | only when `card_id` is present, `MIRROR_RUN` is on **and** the run's session file was resolved before the forward | The bridge mirrors the run into that card itself (tool steps + assistant text, live from the session file). The prompt (§4) tells the run: do NOT POST `/card/update` or `/card/final` yourself, just answer normally. When no session file could be resolved the flag is absent and the run drives the card as before |
| `text` | yes | Message text with the bot's @mention removed; **empty** when the message is only an attachment |
| `quote` | only when the message quotes/replies to something | Plain text of the parent message, capped at 8000 chars (interactive cards are flattened to their text) |
| `attachments` | only when the message (or the quoted message) carries files | Images/files/zips already downloaded to disk |

`root_id` is Feishu's thread root when the message is a thread reply, else the
message id. Orca folds calls with the same `root_id` into one unfinished run, so
a follow-up in the same thread joins the run already working on it.

### The instant ack: emoji + card before the forward

The Orca run needs a cold start (new chat session + agent start + first model
turn + first tool call) — measured ~25s from the webhook to the run's first
`/card/create`. The bridge hides that gap instead of removing it:

1. **Emoji reaction** (~200ms, one API call): the moment a mention arrives the
   bridge reacts to it with `REACT_EMOJI` (default `Get`). When the run ends,
   `/card/final` with status `done` or a `/reply` removes that reaction and adds
   `DONE`; status `failed` adds `CRY`. Best effort: a reaction failure is logged
   (`feishu.reaction_failed`) and never blocks the mention or the answer.
2. **Streaming card**: the bridge creates the 正在回复… card itself, in the same
   thread, before forwarding (`card.created` now precedes `orca.forwarded`).
   Its id travels in the webhook body as `card_id`, and the automation prompt
   (§4) tells the run to stream into that card instead of creating a second
   one. If the pre-create fails it is logged (`bridge.card_precreate_failed`)
   and the mention is forwarded without `card_id` — the run falls back to
   `/card/create` exactly as before. The mention is never blocked or dropped.

### Live run mirror: tool steps in the running card

With `MIRROR_RUN=on` (the default) the card shows the run **while it works**:
a progress section with one short line per tool call
(`🔧 bash: rg reaction …`), newest last. Consecutive calls of the SAME tool
collapse into one line (`🔧 bash ×3: orca automations edit …`) carrying the
last call's hint; the step count in the panel title still counts real calls.
While the turn has steps the
running card shows **only the steps** — the assistant's answer is not streamed
piece by piece; it appears once, in the final style-A card (collapsed steps
panel + answer). A pure-text run (no steps at all) is the deliberate fallback:
its growing text keeps streaming, because otherwise the card would sit at
「正在回复…」 with nothing to show. Thinking blocks are skipped unless
`MIRROR_INCLUDE_THINKING=on`; system and user messages are **never** rendered
(they contain MEMORY and the webhook payload).

**Granularity is per model turn and per tool call, NOT per token.** pi appends
a message entry to its session file when the turn completes, so the card
advances in turns/steps — there is no token-by-token typewriter of the answer
(the CardKit streaming mode still animates whatever is pushed).

How it works (`src/run-mirror.ts`):

- The webhook run is a pi agent in the Orca bot folder (`MIRROR_BOT_CWD`,
  default `~/.orca/bots/gh`). pi writes an append-only JSONL session at
  `~/.pi/agent/sessions/--<cwd-with-slashes-as-dashes>--/<startTs>_<id>.jsonl`
  in real time. After forwarding, the bridge polls that directory every
  `MIRROR_POLL_MS` (default 1.5s) and tails the right file.
- **Picking the right file**: `orca automations runs --json` names the run
  (e.g. `Feishu: answer @mention run 4`), matched by the webhook event's
  subject (= the forwarded `message_id`); that title equals the session's
  `session_info.name`. When the automation reuses its chat, pi resumes the
  same session file, so every run title sharing the run's `chatSessionId` is
  accepted and only entries timestamped at/after the forward are rendered.
  pi actually names a session after its **chat's title**, so the run chat's
  title (`orca bot chats`) is accepted too: after `/new` rotates the
  automation into a fresh chat (§3.4) the session is named
  `Feishu: 新会话 …` — no run title equals it, the chat title does.
  A reused chat's file was **created long before the forward** and pi appends
  to the SAME file on resume, so file age (creation time or mtime) is never
  an attach criterion — the title match, scoped to the run's chat, picks the
  file (newest mtime first). A newer unrelated file (the bot's Home chat,
  another run) is ignored.
  A webhook run's `chatSessionId` is assigned **lazily** and can still be null
  when the run first appears in `automations runs`, so the discovery fallback
  re-fetches the run **every tick** and rebuilds the accepted titles when the
  `chatSessionId` appears. While it is absent, the automation's pinned chat
  title (`bot.chat`, the same source the resolver uses) is the deterministic
  fallback, under an **ordering guard**: the snapshot is read once, as early in
  discovery as possible, and its title is accepted **only when the read
  completed before the run's `createdAt`** — a run can repoint the automation
  only after it exists, so such a read cannot carry this run's mid-run `/new`
  repoint. A read completing at/after the run's creation (late first read,
  retry after a failure, slow CLI) is rejected
  (`bridge.mirror_pinned_chat_rejected`): no fallback rather than a
  possibly-wrong attach. **Limitation:** a *different* concurrent rotate run
  could repoint the automation between the forward and the snapshot read; that
  window is not closed here (the pre-forward resolver on the production path
  has the same exposure). Session names are accepted by **exact title equality
  only**, never by a `Feishu: 新会话 …` prefix — a freshly rotated stray chat's
  session shares that prefix and is another concurrent run's file. Note the
  shipped wiring always resolves a target pre-forward (`expected`), so this
  discovery path is **latent**, not production-live; the production-live fix
  here is the non-empty final body in `finish()`.
- **`mirrored:true` is only promised when it can be kept**: before the
  forward the bridge resolves the expected session file
  (`resolveMirrorTarget` — the automation **config** names the chat the next
  run resumes: `automations list` → `bot.chat.sessionId`/`title`. Right after
  `/new` the latest run still belongs to the OLD chat, so run history is only
  a fallback for older Orca without `bot.chat`; a renamed chat still matches
  via any run title of the pinned session id. The chat's title names the
  session file). Only when that file exists does the webhook carry
  `mirrored:true` and the mirror claim the card; otherwise no flag goes out
  and the run drives the card itself, exactly as before the mirror existed.
- **Why tail the file at all** — the supported read paths were checked first:
  `orca search --scope conversation --since` is snippet search over an async
  index (can lag, excludes tool output, no incremental cursor); `orca bot
  chats` only lists chat metadata (id/title/lastAsked/lastSaid — the mirror
  uses it for the chat title, not as a transcript); `orca agent read <chatSessionId>`
  gives tool entries without arguments/output, caps at 100 entries with no
  cursor, and several webhook runs share one chatSessionId. None is a live
  per-run transcript feed, so the session JSONL is the source.
- **One writer per card**: while the mirror is active it owns the card —
  `/card/update` calls from the API are ignored (`card.update_mirror_ignored`,
  answered `pushed:false`), and the webhook body carries `mirrored:true` so
  the prompt (§4) tells the run not to stream at all. An external
  `/card/final` or the stop button still wins: the mirror stands down.
- **Ending**: the run's status from `automations runs` is authoritative —
  completed → the card ends `done` with the last assistant text, failed →
  `failed` with the reason. Backstops: the session file stops growing for
  `MIRROR_IDLE_MS` (default 90s), or the card is finalized externally. The
  mention's ack reaction settles to DONE/CRY with the mirror's final.
- **Fallback**: if no session file matches within ~10s the bridge logs
  `bridge.mirror_unavailable`, releases the card (today's behaviour: the
  agent may drive it via `/card/update` + `/card/final` again) and keeps
  watching the run outcome, finalizing from the run's output snapshot if the
  card is still running when the run ends. The final body is never empty: a
  tool-only run has no output snapshot, so the card falls back to a neutral
  line naming the outcome. A card is never left saying
  正在回复… because of the mirror.
- **Hard backstop**: ANY pre-created card still running `MIRROR_STALE_MS`
  (default 10 min) after its forward is finalized `done` with a short note
  saying the live mirror did not attach (`bridge.card_stale_final`) — even
  if the mirror never attached, gave up, or the run never finalized. A card
  finalized earlier ends the watch without a repaint.
- **Limits**: at most `MIRROR_MAX_STEPS` (default 12) newest steps are shown
  (older ones collapse into `…(N earlier steps omitted)` — the marker counts
  real steps, never merged lines), each argument hint shows the command plus
  its first meaningful argument with long ids/paths collapsed to `…`, capped
  at 60 chars, and a pure-text fallback frame is fitted into the
  30KB CardKit limit. Unparseable lines are skipped;
  a partial last line mid-write is buffered until the next poll.

Log lines: `bridge.mirror_attached`, `bridge.mirror_final`,
`bridge.mirror_unavailable`, `bridge.mirror_fallback_final`,
`bridge.mirror_stopped`, `bridge.mirror_error`,
`bridge.mirror_expected` (the session file resolved before the forward),
`bridge.card_stale_final` (the hard backstop fired),
`bridge.mirror_chat_title_failed` (the chat-title lookup is best effort;
run-title matching still works without it),
`bridge.mirror_automation_chat_failed` (the pinned-chat lookup in the
discovery fallback is best effort too, retried only while a read can still be
ordered before the run),
`bridge.mirror_pinned_chat_rejected` (a pinned-chat read completed at/after the
run's creation, so its title is not accepted — the ordering guard).

### Attachments

Attachments are **not** inlined into the payload, they are downloaded into
`<repo>/inbox/<message_id>/` first (override the root with `BRIDGE_INBOX_DIR`):

```
inbox/
└── om_abc123/            # the message the attachment came from
    ├── image-1.png        # Feishu image_key has no name: numbered by position
    └── app_logs.zip       # original file name
```

- `kind` is `image`, `file` or `zip`. A zip is **not unpacked**: the payload only
  carries its path, and the agent decides what to extract (`unzip -l` first).
  Diagnostic log bundles are tens of MB, so inlining them would only be truncated.
- `path` is absolute, so the run reads it directly regardless of its cwd.
- The quoted message's attachments land in `inbox/<parent_message_id>/` and use
  the parent id for the download (the current id answers 404).
- A failed download is logged (`bridge.attachment_failed`) and skipped: it never
  costs you the message.

Replies the bot posts in Feishu arrive as bot events and are ignored; redelivered
events are filtered by message id.

### 3.1 Group policies: who may wake the automation

A DM is always a request. A group (and a group **thread** — Feishu reports
threads as `chat_type: group` too, so the decision is the same) only wakes the
automation when the policy says so:

| Situation | `GROUP_POLICY=mention` (default) | `GROUP_POLICY=open` |
| --- | --- | --- |
| DM (`p2p`) | ✅ always | ✅ always |
| Group message that @bot | ✅ `mentioned` | ✅ `open` |
| Group message with a `GROUP_KEYWORDS` hit | ✅ `keyword` | ✅ `open` |
| Reply to a message **the bridge sent**, `REPLY_TRIGGER=on` | ✅ `reply_to_bot` | ✅ `open` |
| Reply to a message a human wrote | ❌ `not_mentioned` | ✅ `open` |
| Plain group message, no @ / keyword | ❌ `not_mentioned` | ✅ `open` |
| `@所有人` only, no @bot | ❌ `not_mentioned` | ❌ `mention_all_only` |

The reason is logged on every message (`feishu.group_trigger` when accepted,
`feishu.ignored` with `reason` when dropped). Thread folding is untouched: an
accepted thread message still carries Feishu's `root_id`, so Orca joins it to
the run already working on that thread.

- **`open` needs the scope.** Feishu only delivers non-@ group messages when the
  app holds the sensitive `im:message.group_msg` scope (the QR flow asks for it
  and an admin approves it). Without it `open` silently degrades to `mention`,
  because the messages never arrive.
- **Keywords** are case-insensitive substrings on whitespace-collapsed text. They
  apply to the trigger only; the forwarded payload is unchanged. Interactive
  announcement cards are flattened for the match.
- **`REPLY_TRIGGER=on`** means only the first message of a thread needs the @:
  the bridge remembers every message id it sent (reply, `/notify`, streaming
  card) and treats a message whose `parent_id`/`root_id` is one of them as a
  continuation. The ids are persisted in `.bridge-state.json` next to `.env`
  (last 500, atomic tmp+rename; override with `BRIDGE_STATE_FILE`), so a restart
  does not forget the second half of a thread. It is gitignored and holds no
  secrets.

All three are fixed at start: change `.env` (or re-run setup with the flags) and
restart the bridge. `npm run setup -- --group-policy open --group-keywords "报警,告警" --reply-trigger on`.

### 3.2 Slash-command panel: `/help`, `/status`, `/sched`, `/model`, `/new`, `/chats`, `/where`

After the first start the bridge registers seven commands in the `/` dropdown
(API `application/v7/app_slash_commands`, scope
`application:app_slash_command:write` — the QR flow already requests it):

| Command | Answer |
| --- | --- |
| `/help` | a card describing what the bot can do: how to talk to it, the commands, attachments, how answers render |
| `/status` | bridge health: Feishu long-connection state + reconnect count, notify chat configured (and which), inbox path, group policy / keywords / reply-trigger |
| `/sched` | 定时任务 card: the automations named `Feishu sched:`, with pause/resume, delete and 改通知到这里 (§3.3) |
| `/model` | 回答模型 / 思考强度 card: a fixed preset list that rewrites the @mention automation (§3.4) |
| `/new` | 开新会话: forwards rotate=true to the @mention automation; the run rotates the chat it reuses, previous context is dropped (§3.4, owner only) |
| `/chats` | Orca 会话列表: the bot's chats newest-first, paged, one 接入这个话题 button per chat — binds this Feishu topic to that Orca session (`ROUTING=session`, §3.6; binding owner only) |
| `/where` | which Orca session this topic is bound to, as a small text answer (`ROUTING=session`, §3.6) |

`/sched` and `/model` shell out to the `orca` CLI; `/new` forwards a synthetic
rotate mention to the automation (the run does the CLI work); `/chats` shells
out to `orca bot chats` and stores bindings in `.bridge-state.json`; `/help`
and `/status` are answered entirely inside the bridge and never reach Orca.
`/status` reads the same snapshot `GET /health` serves, so the two cannot
disagree.

- The panel is discovery only: Feishu inserts the command text into the input
  box, the user sends it, and the bridge handles the resulting **text message**
  over the same long connection (identical to `pi-feishu-bridge`). There is no
  separate slash-command event in the SDK.
- Registration is idempotent and silent: list first, create what is missing,
  `PATCH` only a changed description, skip the rest. It runs once per process in
  the background, so a reconnect does not hammer the API.
- **Before the app is published** (or without the scope) the platform rejects the
  call; the bridge logs `feishu.slash_register_failed` with that hint and keeps
  running — typing `/help`, `/status`, `/sched`, `/model`, `/new`, `/chats` or
  `/where` still works
  as a plain message (only their card art needs the panel entry). Publish a
  version in the console, then restart the bridge to register the panel.
- Group policy still applies first: under `mention` a group `/help` needs the @
  (or `open`, or a keyword). An **unknown** `/command` is forwarded to Orca as
  ordinary text instead of being swallowed.
- Feishu has no ephemeral bot message API: the `/help` card is a normal reply in
  the thread (it only describes the bot and starts nothing), safe to delete.

### 3.3 定时任务：`/sched`（任务就是 Orca 自动化）

**Orca 是任务的主人。** 桥接不存任务、不存 cron：`/sched` 卡片读的是
`orca automations list --json`，按钮改的是 `orca automations edit` / `remove`，
所以 Orca 界面里的任务和这张卡片不会各说一套。桥接只认名字前缀：

```
Feishu sched:每日巡检
```

`/sched` 卡片列出这些自动化（名称、计划、启停、下次运行），每个任务三个按钮：

| 按钮 | 桥接实际执行 |
| --- | --- |
| 暂停 / 恢复 | `orca automations edit <id> --disabled` / `--enabled`（先 `show` 读当前状态） |
| 删除 | 先出「⚠️ 确认删除」，再点一下才 `orca automations remove <id>`（连运行历史一起删） |
| 改通知到这里 | `orca automations edit <id> --prompt <改写后>`：只换 `FEISHU_NOTIFY_CHAT=` 那一行 |

**新建任务没有表单**：在聊天里直接说要它什么时候做什么（「每天早上 9 点巡检
生产库，有异常发这里」），Orca 里的 agent 按下面的模板建一个
`Feishu sched:<名称>` 自动化。卡片上也写着这句话，所以不知道该点哪儿的人
不会去找按钮。

#### 任务 prompt 模板（飞书建的任务都用这一份）

```text
你是飞书机器人建的 Orca 定时任务「Feishu sched:每日巡检」。
每次运行做这件事：巡检生产库，有异常就报

结束后必须把结果发回飞书，步骤固定，只发一次：
1. 读 ~/github/orca-feishu-bridge/.env 里的 BRIDGE_SECRET 和 PORT（不要打印、也不要写进回答）。
2. 用 python3 或 jq 生成请求体临时文件（不要用 heredoc）：{"chat_id":"<最后一行 FEISHU_NOTIFY_CHAT= 的值>","text":"<结果 markdown>"}
3. curl -sS -X POST "http://127.0.0.1:$PORT/notify" -H "Authorization: Bearer $BRIDGE_SECRET" -H "Content-Type: application/json" --data-binary @<临时文件>（本地端口默认 19800）
4. curl 失败就把返回内容写进你的最终回答，不要静默丢弃；答案用对方使用的语言。

FEISHU_NOTIFY_CHAT=oc_xxx
```

要点：

- 模板**最后一行**是 `FEISHU_NOTIFY_CHAT=<会话 id>`，而且**整个 prompt 里会话 id
  只出现这一次**；`/notify` 那一步读的就是这一行。这样「改通知到这里」只需要
  按行替换，改完 prompt 的其余字节（任务内容、curl 步骤、你自己的补充）一个字
  都不动，重复点也不会越改越乱。
- 会话 id 是**创建任务的那个会话**：群里 @ 机器人建任务就发回群里，私聊就发
  回私聊；建完想知道/想改，点卡片上的「改通知到这里」即可。
- `BRIDGE_SECRET` 和 `PORT` 从 `.env` 读，模板里不落明文；`.env` 不在
  `~/github/orca-feishu-bridge` 时把第 1 步的路径换成实际路径（`src/sched-prompt.ts`
  的 `buildSchedPrompt` 生成的就是把路径填进去的同一份文本）。
- 建任务的命令形状（`--provider` 与 @mention 自动化用同一个 agent；也可以
  `--bot <名字>` 跑成某个 bot）：

```sh
set -a; . ./.env; set +a   # 只在需要 secret 时；定时任务本身不读它
orca automations create \
  --name "Feishu sched:每日巡检" \
  --trigger "0 9 * * *" \
  --provider pi \
  --prompt '<上面的模板>'
```

#### 谁能点按钮

- **读是开放的**：同会话里任何人 `/sched` 都能看列表（和 `/status` 一样，
  它只读本机 Orca 已有的自动化）。
- **写只有 owner**：`OWNER_OPEN_ID` 之外的人（以及没配置时所有人）点暂停、删除、
  改通知，桥接**不执行**，在会话里回 `只有 suveng 能操作`，并记一条
  `bridge.sched_denied`（含 `operator`、`action`、`ownerConfigured`，方便追责）。
- owner 的 open id 从日志里抄：任一人 @ 机器人的 `feishu.mention` 行有
  `senderOpenId`（`ou_…`，应用内 id，不是机密），然后
  `npm run setup -- --owner-open-id ou_xxx`。

#### 最近的运行结果

`orca automations list --json` 只给 `nextRunAt`，没有上次运行的成败/错误文本
（那要 `orca automations runs --id <id>`，每个任务一次调用）。所以卡片只显示
「下次」，不编造「上次 ✅/❌」；要查历史用 `orca automations runs`。

### 3.4 模型 / 思考强度：`/model`

`/model` 改的是**回答 @mention 的那一个自动化**（不是某个会话）：按钮走
`orca automations edit <id> --model <id> --effort <level>`，改完从下一次 @ 起生效。

- 作用对象是 `ORCA_MENTION_AUTOMATION_ID`（`orca automations list --json` 里的
  `Feishu: answer @mention` 的完整 UUID）：`npm run setup -- --mention-automation-id <uuid>`。
  没配就只能看，卡片会说明原因。
- 选项是**固定的一小串**，来自 `MODEL_PRESETS`（默认 low/medium/high）：

```
MODEL_PRESETS="低思考|effort=low,高思考|effort=high,Opus|model=claude-opus-4-6+effort=high"
```

  条目 `标签|flag=value+flag=value`，逗号或分号分隔，只认 `model` 和 `effort`
  （就是这张卡片能改的两个 flag）。默认不写任何 model id：模型 id 是
  provider 相关的，猜一个只会换来一条 CLI 报错。写错的 `MODEL_PRESETS` 是启动
  失败，不会悄悄退回默认值。
- 卡片显示的「当前」读自 `orca automations show <id> --json`（`bot.model` /
  `bot.effort`，没有就写「未设置，用 agent 自己的默认」）。
- `--model` / `--effort` 是 **bot 自动化** 的 flag（Orca 的 `automations edit
  --help` 写明：`--model`/`--effort` 只改 bot 自动化自己的 agent；project
  自动化用 `--provider`）。@mention 自动化本来就是 bot 自动化，所以可用；换到
  project 自动化上会被 CLI 拒绝，卡片把 CLI 的原话显示出来，不吞。

#### 新会话：`/new`（轮换 @mention 的共享会话）

@mention 自动化以 `--runs-in chat:<id>` 复用**同一个** Orca 会话：每条飞书消息
都续在同一个上下文里，越聊越长。`/new` 是从飞书侧重新开始的办法。

**桥接自己建不了 Orca 会话**：它是 LaunchAgent，没有 Orca 调用方身份（没有
终端、没有 `ORCA_AGENT_SESSION_ID`），`orca orchestration send` 会直接拒绝
（“Could not determine the calling terminal”），借一个终端句柄也会被当成
“另一个调用方”挡回来。所以轮换由**自动化的 run** 执行（它有自己的 Orca
身份），桥接只做两件事：

1. 拦下 `/new`（仅 owner，绝不作为普通文本转发）；
2. 组一条带 `rotate: true` 的合成 @mention payload，走和普通 @mention **完全
   相同**的转发路径发给自动化——emoji 回应、桥接预建的「正在回复…」卡片、
   webhook 转发都照常发生；payload 带着原消息的 `message_id` / `root_id`，
   卡片就挂在 /new 这条消息下面。`text` 说明主人要求开新会话，并附上
   `ORCA_BOT_NAME` 和 `ORCA_MENTION_AUTOMATION_ID` 的具体值。

run 收到 `rotate=true` 后按 prompt 的 rotate 分支（§4）执行两步：

1. `orca orchestration send --to bot:<ORCA_BOT_NAME> --chat new --type handoff
   --subject "Feishu: 新会话 <ISO8601>" --body "从飞书 /new 轮换出来的新会话。"`
   —— 建新会话（`--chat new` 的标题就是 subject）。
2. `orca bot chats --bot <ORCA_BOT_NAME> --json` —— 按刚才的 subject **精确匹配**
   出新会话 id（绝不拿“最新一条”，并发建的别的会话不会被认错），然后
   `orca automations edit <ORCA_MENTION_AUTOMATION_ID> --runs-in chat:<新 id>`
   把自动化指过去，下一次 @ 起生效。

- run 完成后把**新会话 id** 写进卡片；**任何一步失败**就在卡片里写明是哪一步、
  CLI 的原话，并说明 @mention **仍走原会话**（自动化未改动）。
- **仅 owner**（`OWNER_OPEN_ID`，和 /sched /model 的写按钮同一道门）：轮换的是
  大家共用的会话，非 owner 只会收到拒绝，什么都不会发生。
- **桥接从不自己改自动化**：run 的 edit 生效之前，@mention 一直在原会话里跑，
  坏的 `/new` 绝不会让 @mention 没人接。
- **不删任何东西**：旧会话原样保留，只是不再被指向。
- 需要 `ORCA_MENTION_AUTOMATION_ID`（没配就拒绝并说明）；bot 名来自
  `ORCA_BOT_NAME`（默认 `gh`，`npm run setup -- --bot-name <name>`）。两个值都由
  桥接写进 rotate 文本，prompt 里不用写死。
- 日志：转发成功 `bridge.new_chat_forwarded`，非 owner 拒绝
  `bridge.new_chat_denied`，配置/转发失败 `bridge.new_chat_failed`；轮换步骤
  本身的成败在 run 的卡片里。
- **live run mirror 跟着轮换走**（§3）：pi 的会话文件以**会话标题**命名，轮换后
  新会话里的运行不再叫「Feishu: answer @mention run N」；mirror 同时接受运行
  所在会话的标题（`orca bot chats`），所以 `/new` 之后进度镜像照常工作
  （rotate run 本身也在原会话里被镜像）。webhook run 的 `chatSessionId` 可能
  迟迟才赋值：发现期内 mirror **每个 tick** 都刷新 run 记录，拿不到时改用自动化
  pinned 会话标题（`bot.chat`）——但有**顺序护栏**：快照只读一次，且只有在这次读取
  完成于 run 的 `createdAt` **之前**时才接受（run 只能在存在之后才轮换自动化，所以
  更早的读取不可能带上本 run 的中途轮换）；读取完成于 run 创建之时/之后（首次读取
  偏晚、失败后重试、CLI 慢）一律拒绝（`bridge.mirror_pinned_chat_rejected`），宁可
  不降级也不贴错。**局限**：另一个并发的 rotate run 仍可能在 forward 与快照读取之间
  轮换自动化，这个窗口这里没有关闭（生产路径的 forward 前 resolver 同样存在）。只按
  **精确标题**匹配，绝不按「Feishu: 新会话」前缀猜。注意生产接线总是 forward 前就
  解析好目标（`expected`），所以这条 discovery 路径是**潜在**的、非生产生效；这里
  生产生效的修复是 `finish()` 的非空卡片正文。

### 3.5 和 pi-feishu-bridge 的差距（都点名）

pi 版的 `/sched`、`/model` 有自己的任务库和会话级模型；这里受
「Orca 是任务主人」的约束，差距是下面这些，**没有一项被当作已完成**：

1. **没有本地任务库**：pi 的 `schedule-store.json`、`once`/`every`/`cron` 解析
   在这里都没有。计划就是 Orca 的 preset/cron/RRULE；桥接只显示 Orca 存的东西
   （`list --json` 的 `rrule` 字段实际装着 cron 表达式，卡片按内容判断 cron 还是
   RRULE）。
2. **没有新建表单/`/sched add`**：新建是聊天请求（§3.3），不是卡片表单。
3. **没有「立即执行」按钮**：pi 有；`orca automations run <id>` 能做，P3 没接。
4. **没有上次运行成败**：见 §3.3 末尾，只有 `nextRunAt`，没有 ✅/❌ 和错误文本。
5. **`/model` 是全局的，不是按会话**：pi 改的是当前飞书会话的模型；这里改的
   是所有 @mention 共用的那一个自动化。
6. **选项是固定配置，不是运行时探测**：pi 的 `/thinking` 问运行时拿到模型真实
   的 thinking levels；这里用 `MODEL_PRESETS`，CLI 不认就报错。
7. **无法把 `--effort` 清回 agent 默认**：CLI 文档没有「清空」写法（`--model`
   也一样），所以没有「默认」按钮；想要回默认就在 Orca 里改。
8. **卡片是 card 1.0，原地重绘走的是 raw card 回调**：和 pi 的定时任务卡同形状，
   结构由测试固定，但没有在真实租户上验收过（停止按钮的 2.0 卡是验过的）。
9. **CLI 不可用时没有离线视图**：`/sched` 变成一句纯文本报错（含 CLI 原话），
   不会拿过期数据糊弄。
10. **写操作比 pi 严**：pi 的卡片按钮对会话里所有人开放；这里写了 owner gate
    （pi 没有这个限制，不是缺陷，是更严）。

### 3.6 会话路由（`ROUTING=session`）：一个飞书话题 = 一个 Orca 会话

默认模式（`ROUTING=webhook`）里，所有飞书消息都进同一个 @mention 自动化会话，
`/new` 轮换的也是那一个。会话路由模式把飞书当成 Orca 的移动客户端用：
**每个飞书话题绑定一条 Orca 会话，消息直接发进那条会话**，不再经过 webhook。

可行性已在桥的真实环境（launchd 进程环境：只有 PATH，没有任何
`ORCA_TERMINAL_HANDLE` / `ORCA_SESSION_ID` 身份变量）里验证过：

- `orca bot chats --bot <name> --json` 列出 bot 的会话（id/标题/最近活跃/最后说）；
- `orca agent read <orca_session_id> --json --limit N` 读会话历史，不需要调用者身份；
- `orca agent send <不存在的 id> probe --json` 报 `agent_unknown`（不是身份错误），
  证明 send 同样不需要调用者身份。`orca agent wait <request-id>` 等回合结束。

桥依旧**绝不**跑 `orca orchestration send`（orca-cli.ts 的护栏不变）：建会话
仍由自动化 run 完成（见下面「新建一条」）。

**怎么切换**：在 `.env` 里写 `ROUTING=session`，重启桥接。改回
`ROUTING=webhook`（或删掉这行）即回到原行为；@mention 自动化、`/new` 轮换、
run mirror 在两种模式下都照常工作（`/new` 和「新建一条」的合成 payload 永远
走 webhook，因为只有 run 有 Orca 身份）。可选调优：`SESSION_POLL_MS`
（agent read 轮询间隔，默认 1500）、`SESSION_TURN_TIMEOUT_MS`（单回合上限，
默认 30 分钟）。

**绑定**：`/chats` 列出 bot 的会话（按最近活跃排序，分页），每条一个
「接入这个话题」按钮（仅 owner）。绑定存在现有的 `.bridge-state.json` 里
（新增顶层键 `session_bindings`，旧键形状不变，旧版本桥接读这个文件不受影响；
写入和出站消息 id 共用同一个原子写者：tmp+rename）。会话键的选法：

- 私聊：`p2p:<chat_id>` —— 整个私聊就是一条会话（私聊没有话题）。
- 群话题：`topic:<chat_id>:<root_id>` —— root_id 用和 mention payload 相同的
  折叠（`root_id || parent_id || message_id`）：话题群的消息带 root_id；普通群
  的回复折叠 parent_id；顶层消息自己就是话题根。这样同一个话题里的后续消息
  永远命中同一个绑定，不同话题互不干扰。

`/where` 用一小段文本告诉你本话题绑的是哪条会话；解绑在 `/chats` 卡片上
（已绑定的那条显示「解除绑定」，仅 owner）。

**消息怎么流**：绑定话题里的消息 → 表情 ack + 「正在回复…」卡片（和 webhook
路径同样的即时表面）→ `orca agent send <sessionId> <文本>`（sender/引用/附件
路径折叠进一条文本）→ 每 `SESSION_POLL_MS` 轮询 `orca agent read <sessionId>
--json --limit 100`。`agent read` **没有游标**、条目也没有 id，桥自己做增量
去重：把上一次轮询的尾部和新列表按内容键对齐（最长重叠优先；流式文本增长
算原地更新，不算新条目；工具状态变化不产生新条目，每轮从最新窗口刷新），
只渲染本回合的新条目，不重刷历史；运行中的卡片在有工具步骤时**只显示步骤**
（回答不逐段流式，收尾卡一次性给出；纯文本回答没有步骤，则照旧流式增长，
否则卡片会一直停在「正在回复…」）；窗口不再对齐时按「发送回显锚点」重对齐
（见下面的边界段落）。
回合结束以 `orca agent wait <request-id>` 为准（send 返回的 receipt），然后
卡片收尾 done/failed、表情 settle——和 run mirror 的收尾一致。停止按钮依旧
有效（卡片被外部收尾时流式渲染立即退让）。同一会话的多个回合排 FIFO（agent
send 本来也会排队）；不同会话互不阻塞。

**未绑定的话题**：不会悄悄复用旧的共享会话，而是回一张提示卡：
「选一条已有会话」（原地展开 /chats 列表）或「新建一条」（仅 owner）。
新建复用 /new 的机制：桥转发一个 `new_session:true` + `bind_key` 的合成
mention 走 webhook，自动化 run 按 prompt 的 new_session 分支建新会话、读回
id、`POST /session/bind` 把绑定写回桥接（见 §4 模板与 HTTP endpoints）。
@mention 自动化本身不会被改指（那是 /new 的 rotate 分支）。

**边界（都点名）**：`agent read` 的工具条目只有名字+状态（没有参数/输出），
所以过程流只有 `🔧 工具名`（运行中/完成状态每次轮询刷新），没有 run mirror
那种参数提示；发送前先读基线，**基线两次都读不到就不发送**，卡片直接失败
收尾（否则第一次轮询会把整段历史当成本回合输出）。一次轮询最多 100 条；
窗口不再对齐时（压缩/重写/超过 100 条的爆发）触发重对齐（日志
`bridge.session_realigned`），边界只认**可证明的身份**，不认内容键（工具名、
短文本会在历史和回合之间撞键）。总原则：**宁可多渲染，也不丢回合内容、不误报
失败**——历史边界必须有**正面的续接证据**才接受，否则整窗当新内容保留。
「回合已开始」是**粘性的**：只要任何一次轮询见过回显、或已渲染过回合内容，
就再也不走「发送前」分支（上一轮窗口本身可能已是无回显的爆发窗口）。按下面
的顺序定边界：

1. **回显锚点**：首选**本回合发送的消息回显**，只接受最后一次回显之后的条目
   （历史和压缩摘要都在回显之前，回合自己的工具在回显之后）。
2. **回合尾部位置对齐**：回合已开始、回显不在当前窗口时，先拿新窗口的前缀和
   **已知回合尾部**按位置对齐（上一轮窗口有回显就用回显之后的尾部；上一轮也
   丢了回显就用累计渲染的 turnEntries 尾部），续上的部分就是边界，并保留已滑出
   窗口的回合文本。这一步在任何历史锚点**之前**。
3. **前置历史锚点（需续接证据）**：基线连续段只有作为**窗口的前缀**、且等于
   **基线的后缀**（历史在回合之前，允许前面垫一段压缩摘要）时才**候选**为历史；
   还必须有正面证据证明边界之后的条目续接本回合（与已渲染 turnEntries 尾部或
   上一轮回显后尾部按位置重叠，且重叠须**≥2 条或含非工具条目**——单个撞键
   工具名不算证据，N1），才接受这个边界、按重叠续接（不截断已滑出的
   回合文本）。**没有续接证据就退回爆发**（整窗保留）——所以回合内部恰好和基线
   撞键的连续工具对（如 `bash,read`，无论在基线头部还是尾部）不会把健康回合误判
   成历史边界、误报失败或静默截断（R7/R7c、A1/A1b/A3/A9b、N1）。边界后为空时，仅当
   窗口可证明全是历史（前面没有新内容、或该段就是整段基线）才按失败诚实收尾。
4. **发送前历史**：回显**从未**出现、也从未渲染过回合内容时，才认发送前历史，
   且同样只认**前置**的基线后缀连续段（不是「任意位置最长段」），并套用与回合已开始
   分支**同样的空尾护栏**（前面没有新内容、或该段就是整段基线才认历史）；发送前没有
   已渲染尾部可证明续接，所以**不允许摘要前缀**（只认 front.start===0 的前置段）——
   首次轮询就爆发、窗口末尾的撞键工具对是新内容，不是历史（A4/A4c、N3）。
5. **爆发**：以上都证明不了旧内容时，整窗视为上次轮询以来的新条目（>100 爆发），
   全部接受（A5/A5c 的连续爆发同样如此）。

**诚实失败**：若窗口可证明全是发送前历史、且其后没有任何回合内容，按失败
收尾并**立即停止等待**（不拖到回合超时），卡片提示去 Orca 里查看该会话。回显被
压缩掉、窗口又恰好等于一段基线后缀时，无法区分「回合被压缩掉了」和「回合工具恰好
撞键」，同样按失败诚实收尾——**宁可误报失败，也不猜**（不静默重放/截断）。

固有限制（条目没有 id，点名不夸大）：「100 条完全相同 + 窗口恰好滑动」无法区分
新旧，会丢几条新消息；历史与回显**同时**被重写（压缩把两者一起抹掉、只剩摘要+
回合尾部，且与基线/上一轮尾部都对不上）时，爆发锚点会把摘要一并当新内容接受，
摘要可能进入最终回答（R8）；爆发之后压缩又把部分历史重新推回窗口、且与已知回合
尾部对不上时，为了**不丢已渲染的回合文本**会整窗保留，重新出现的历史/摘要可能
**多渲染**进卡片（A6/A6b，可接受的「宁多勿丢」取舍）；重写后的内容与回合内容
完全相同时也无法证明归属。这些极端情况正常对话不会出现，但**不在「绝不重放」
的保证范围内**（保证的是「绝不丢回合内容、绝不把健康回合误报失败」）。
`agent wait` 的 receipt 丢失（unproven）按失败收尾并说明原因。

## 4. Create the Orca automation

The automation owns the webhook: `npm run setup` asks for its URL, so if it does
not exist yet, create it during setup (the command is printed right before the
URL prompt) or run `npm run setup` again afterwards. It only starts when the
body's `bridge_secret` matches the shared secret, and it folds same-thread
calls by `body.root_id`. The secret is read from `.env`, so it never has to be
pasted:

```sh
set -a; . ./.env; set +a

orca automations create \
  --bot <your-bot> \
  --name "Feishu: answer @mention" \
  --on "webhook.call where=\"body.bridge_secret = $BRIDGE_SECRET\" subject-from=body.root_id pick=body.chat_id,body.message_id,body.root_id,body.sender_name,body.text,body.quote,body.attachments,body.card_id,body.mirrored,body.rotate,body.new_session,body.bind_key" \
  --prompt '<see the prompt template below>'
```

Then click **Copy URL** on the new automation card; that is the URL setup asks
for (`npm run setup -- --orca-webhook '<url>'` if you already left setup).

Notes:

- Replace `<your-bot>` with the bot that should do the work (`orca bot list`).
  `--on` replaces `--trigger`; this automation has no schedule.
- `where="body.bridge_secret = $BRIDGE_SECRET"` is the auth filter (the
  printed command reads the secret from `.env`). Do **not** filter on
  `headers.x-bridge-secret`: Orca excludes credential-like headers from webhook
  filter paths (the rule would report "the call has no headers.x-bridge-secret"
  even though the bridge sends it), and the hooks.orca.dev relay may strip it
  too. The bridge still sends the header for compatibility, but the body field
  is the reliable path. Keep the `--on` value in double quotes inside the
  shell: it contains spaces.
- `subject-from=body.root_id` is what folds a thread into one run.
- `pick=` keeps the prompt small; every entry is a full path (`body.chat_id`,
  not `chat_id` — Orca rejects bare keys as not-a-path). The full body is also
  saved as a file in the bot's folder (`orca webhooks calls` lists calls).
  `body.quote` (only present when the message quotes another one) and
  `body.attachments` (only present when files came with it) are optional, so an
  automation that predates them still works — add them to `pick=` to hand the
  agent the quoted text and the local file paths. `body.card_id` is the
  pre-created streaming card (§3): add it to `pick=` too, or the run never
  sees the card the bridge already posted and creates a second one.
  `body.mirrored` (the live run mirror, §3) must be in `pick=` as well, or the
  run never learns the bridge is mirroring it and streams into the same card
  (the bridge ignores those updates, but the run wastes turns on them).
  `body.rotate` is `true` only on the synthetic `/new` payload (§3.4): add it
  to `pick=` so the run sees the flag and takes the prompt's rotate branch
  instead of answering the text as a question. `body.new_session` /
  `body.bind_key` are the session-routing 新建一条 payload (§3.6): add them too
  so the run can take the new_session branch and bind the fresh chat.
- To rotate the secret, edit the automation's `--on` rule and `BRIDGE_SECRET`
  together.
- `--results-to thread` is for Slack/GitHub/Linear threads and does **not** work
  for webhook runs; the Feishu reply is the answer surface.
- Note the automation's id (`orca automations list --json`) and give it to the
  `/model` card: `npm run setup -- --mention-automation-id <uuid>`. That is the
  one automation `/model` edits and `/new`'s rotate text names; without it
  `/model` only reports and `/new` refuses.

### Prompt template for the automation

```
You were woken by a Feishu @mention, forwarded by the orca-feishu-bridge.
The webhook body has chat_id, message_id, root_id, sender_name, text, and
optionally quote (text of the message it replies to), attachments
([{kind: image|file|zip, path, name, bytes}], files already on this machine),
card_id (the streaming reply card the bridge already posted in the thread
the moment the mention arrived), mirrored (true when the bridge mirrors this
run into that card itself), rotate (true only on the synthetic /new
payload), and new_session + bind_key (only on the synthetic 新建一条 payload
of session routing, §3.6).
Read the text, the sender and the quote; the message is what you were asked, so
do the work. For attachments, read the file at `path` (a zip stays zipped:
`unzip -l` it first and extract only what you need).

If the event body carries mirrored: true, the bridge is mirroring your run
into that card itself (tool steps + your text, live from your session file).
In that case do NOT POST /card/update or /card/final yourself — just do the
work and answer normally; the bridge finalizes the card when your run ends.
Everything below about /card/update and /card/final applies only when
mirrored is absent or false.

rotate 分支（/new）：如果事件带 rotate=true，这不是提问——主人要求开新会话。
text 里还会给出 ORCA_BOT_NAME 和 ORCA_MENTION_AUTOMATION_ID，以本条事件里的值
为准。不要把 text 当问题回答；用你自己的 Orca 身份，按顺序恰好执行下面两步，
然后把结果作为回答输出（中文）：

1. 建新会话（--chat new 的标题就是 subject；<ISO8601> 用当前 UTC 时间，
   形如 2026-11-24T08:00:00.000Z）：

   orca orchestration send --to bot:<ORCA_BOT_NAME> --chat new --type handoff \
     --subject "Feishu: 新会话 <ISO8601>" --body "从飞书 /new 轮换出来的新会话。"

2. 读回新会话 id：

   orca bot chats --bot <ORCA_BOT_NAME> --json

   找到标题与第 1 步 subject **完全相等**的会话（绝不拿“最新一条”，并发建的
   别的会话不能被认错），然后把自动化指过去：

   orca automations edit <ORCA_MENTION_AUTOMATION_ID> --runs-in chat:<新 id>

完成后把新会话 id 写进回答，例如「✅ 已开新会话：<新 id>，之前的上下文不再带入。」
任何一步失败：在回答里写明是哪一步失败、CLI 的原话，并说明 @mention 仍走原会话
（自动化未改动）。不要删除任何会话，旧会话原样保留。mirrored=true 时不要自己调
/card/*：回答文本就是卡片内容，桥接会渲染并收尾；否则进度与收尾卡片按下面的规则。

new_session 分支（会话路由的「新建一条」，§3.6）：如果事件带 new_session=true，
这也不是提问——主人要求为 bind_key 指定的飞书话题新建一条 Orca 会话并绑定。
text 里给出 ORCA_BOT_NAME、BIND_KEY、BRIDGE_PORT，以本条事件里的值为准。
用你自己的 Orca 身份，按顺序恰好执行下面三步，然后把结果作为回答输出（中文）：

1. 建新会话（与 rotate 分支第 1 步完全相同，--chat new 的标题就是 subject）：

   orca orchestration send --to bot:<ORCA_BOT_NAME> --chat new --type handoff \
     --subject "Feishu: 新会话 <ISO8601>" --body "从飞书话题新建出来的会话。"

2. 读回新会话 id（与 rotate 分支第 2 步相同，按 subject 完全相等匹配，绝不拿
   「最新一条」）：

   orca bot chats --bot <ORCA_BOT_NAME> --json

3. 把绑定写回桥接（BRIDGE_SECRET 从桥接 checkout 的 .env 读，不要打印它）：

   jq -n --arg key "<BIND_KEY>" --arg sid "<新 id>" --arg title "<新会话标题>" \
     '{key: $key, session_id: $sid, title: $title}' > /tmp/feishu-bind.json
   curl -sS -X POST http://127.0.0.1:<BRIDGE_PORT>/session/bind \
     -H "Authorization: Bearer <BRIDGE_SECRET>" \
     -H "Content-Type: application/json" --data-binary @/tmp/feishu-bind.json

完成后把新会话 id 写进回答，例如「✅ 已为本话题新建并绑定会话：<新 id>。」
任何一步失败：写明失败的步骤和 CLI/端点的原话。**不要**改 @mention 自动化
（这不是 /new 轮换），不要删除任何会话。mirrored=true 时同样不要自己调
/card/*：回答文本就是卡片内容。

Show progress while you work. The bridge already created the "正在回复…"
streaming card and passed its id as card_id, so do NOT call /card/create when
card_id is present — stream into that same card right away (before you start
reading files). Send the full text each time, not a delta; plain markdown,
code blocks and tables render:

  jq -n --arg card "<card_id>" --arg text "$PARTIAL_ANSWER" \
    '{card_id: $card, text: $text}' > /tmp/feishu-card-update.json
  curl -sS -X POST http://127.0.0.1:<PORT>/card/update \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" --data-binary @/tmp/feishu-card-update.json

If card_id is absent, or /card/update answers 404 (unknown card_id — the bridge
restarted and lost the card), create the card yourself once and use the
returned card_id for every later call:

  printf '%s' '{"chat_id":"<chat_id>","reply_to_message_id":"<message_id>"}' > /tmp/feishu-card.json
  curl -sS -X POST http://127.0.0.1:<PORT>/card/create \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" --data-binary @/tmp/feishu-card.json
  # -> {"ok":true,"card_id":"...","message_id":"..."}

When you are done, finish the card exactly once, with the full answer:

  jq -n --arg card "<card_id>" --arg text "$ANSWER" --arg status done \
    '{card_id: $card, text: $text, status: $status}' > /tmp/feishu-card-final.json
  curl -sS -X POST http://127.0.0.1:<PORT>/card/final \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" --data-binary @/tmp/feishu-card-final.json

status is done | failed | stopped. Always finalize the card (a card left
unfinished keeps saying 正在回复…). If /card/final answers 404, fall back to
/card/create and finalize the new card. If card creation fails too, fall back
to a single POST /reply with the same body shape as before:
  {"chat_id": "<chat_id>", "reply_to_message_id": "<message_id>", "text": "your answer"}

/reply renders markdown by itself: short answers go out as text, markdown-ish
ones as rich text, long/table/code ones as markdown cards; anything longer than
~6000 characters is split automatically. If a POST fails, say what the endpoint
returned instead of silently dropping the answer.

The card carries a 停止 (stop) button. Pressing it only repaints the card and
logs `bridge.stop_requested`; the run is NOT aborted, because the bridge never
learns your Orca run id. Do not claim you were stopped unless a later step of
yours actually observes it.

Also post the same answer with your normal final message so the Orca side keeps
a readable copy:
  orca bot reply --text "<your answer>"
(A webhook-started run has no Slack/GitHub/Linear thread, so `bot reply` may
have nothing to post into; the Feishu POST above is the answer that matters.)

Keep the answer in the language the person used.
```

## 5. Run it

```sh
npm start               # node --env-file-if-exists=.env src/index.ts
npm run dev             # same, with --watch
npm run setup -- --help # setup flags
npm run check            # tsc --noEmit
npm test                 # endpoints, card JSON, markdown, quotes, attachments, group policy, slash panel, sched/model cards, run mirror (fake session files/clock/card API), connection lock, LaunchAgent — no Feishu app, no real automation, no launchd
npm run service -- status # macOS autostart state of this checkout (§6)
```

`npm test` mocks the `orca` CLI (a stub runner plus one real spawn of a stub
script), so running it never creates, edits or removes an automation. It also
stubs `/bin/launchctl` (the plist is validated with the real, read-only
`plutil -lint`), so it never loads or unloads a LaunchAgent either.

The bridge listens on `127.0.0.1:$PORT` and holds one Feishu long connection.
Logs are JSON lines on stdout (and in `<checkout>/logs/bridge.log` under
autostart, §6).

## 6. Several bridges on one machine — and macOS autostart

### 6.1 One app id per instance: the connection lock

The Feishu long connection is **cluster mode**: several clients may connect with
the same app id, and the platform then hands each event to *one* of them. It does
not broadcast. So a second process running with the same `FEISHU_APP_ID` does not
get a copy of the events — the two clients **split** them, each silently missing
the other half, and a DM is answered by whichever connection the platform picked.
That is why §1 says to create a new app for this bridge, and why the bridge
refuses to start instead of quietly degrading.

At start the bridge takes a **machine-global lock**, keyed by `FEISHU_APP_ID`:

| | |
| --- | --- |
| file | `~/.orca-feishu-bridge/locks.json` (override `BRIDGE_LOCKS_FILE`) |
| entry | `{ "<appId>": { appId, pid, instanceDir, startedAt } }` — no secrets |
| instance | the directory the `.env` lives in, compared after `realpath` |

| Situation at start | What happens |
| --- | --- |
| app id free | acquire, log `bridge.lock_acquired` |
| lock owned by a **dead** pid | reclaim it (that crash does not need a manual `rm`), log `bridge.lock_reclaimed` with the stale pid |
| lock owned by **this same pid** | reuse it, log `bridge.lock_reused` — two copies of the module in one process are still one bridge |
| lock owned by a live pid **in this checkout** | log `bridge.lock_busy` and **exit 2**: stop that process first |
| lock owned by a live pid **in another checkout** | log `bridge.instance_foreign` and **exit 2** — 裸开保护: that `.env` belongs to the other checkout, start that one instead |

The refusal is one JSON line with the owner's pid and directory, plus a plain
sentence saying what to do — it never opens a second long connection. If
`BRIDGE_ENV_FILE` points at another checkout's `.env`, this instance *is* that
`.env`'s directory, so starting here is refused for the same reason (that is the
裸开保护 case: two checkouts, one config file).

Both errors are also what you see when a LaunchAgent (§6.2) is still running and
you start a second copy by hand — `service status` tells you which one holds it.

The lock is released on every exit path (SIGINT / SIGTERM / uncaught throw).
Paths are compared after `realpath`, so a checkout reached through a symlink is
the same instance (pi-feishu-bridge shipped this comparison as a string compare
and fixed it in its PR #2).

To run **two** bridges on one machine today: two checkouts, two `.env` files, two
Feishu apps (`FEISHU_APP_ID`), two `PORT`s, two automations. Each checkout keys
its own lock entry, so neither can start with the other's app id.

### 6.2 macOS autostart: one LaunchAgent per checkout

`npm start` needs a terminal, so a reboot silently ends the bridge. A LaunchAgent
starts the same entry at login and restarts it after a crash:

```sh
npm run service -- status      # installed? loaded by launchd? where is the log?
npm run service -- install     # write the plist, bootstrap it, start it now
npm run service -- uninstall   # unload and delete ONLY this checkout's plist
```

`node src/index.ts service status` and `npx orca-feishu-bridge service status` are
the same command; `--json` is available on all three.

| | |
| --- | --- |
| label | `com.suveng.orca-feishu-bridge.<8 hex of sha256(realpath(checkout))>` |
| plist | `~/Library/LaunchAgents/<label>.plist` |
| runs | `<node> --env-file-if-exists=<checkout>/.env <checkout>/src/index.ts` — the command `npm start` runs, with `WorkingDirectory` = the checkout |
| lifecycle | `RunAtLoad` (start at login) + `KeepAlive` (restart on exit, throttled to one spawn per 10 s) |
| logs | `<checkout>/logs/bridge.log` (stdout **and** stderr) |
| log rotation | on start, past 5 MB (`BRIDGE_LOG_MAX_BYTES`), copy-truncate to `bridge.log.1` — one generation |

- **install is idempotent**: reloading a running agent just refreshes the plist
  and `kickstart -k`s it; the plist is validated before it is written, so a
  broken spec never lands in `~/Library/LaunchAgents`.
- **uninstall is scoped**: it derives the same label from the checkout path, so
  it removes only this instance's plist even when several are installed.
- The log is rotated by **copy + truncate**, not rename: launchd opens
  `StandardOutPath` before node runs, so a rename would send the new run's logs
  into `bridge.log.1`.
- `BRIDGE_NODE_BIN` pins the node binary (the default is whatever `process.execPath`
  resolved to, which for fnm is a versioned path — rerun `install` after a node
  upgrade, or pin a stable path).

**This is an owner action.** Nothing in `npm test` (or in the CLI you run while
developing) loads or unloads launchd: install/uninstall go through an injectable
`launchctl` runner, tests stub it, and the plist is checked with `plutil -lint`
only. Enabling it on your machine is the single command above, once per checkout
and after `.env` is complete (§1). To stop it for a while:
`launchctl bootout gui/$UID/<label>`; bring it back with `npm run service -- install`.

### 6.3 Gaps against pi-feishu-bridge (named)

1. **No shared supervisor / registry.** pi registers workspaces in one JSON file
   behind a single supervisor label; here every checkout is an independent
   LaunchAgent. Adding a checkout = one more plist + one more `bootstrap`, and
   there is no single switch that turns autostart on for all instances at once.
2. **No TUI switch.** pi toggles autostart from its TUI (`/feishu autostart
   on|off`); here it is the `service` CLI, because the bridge has no TUI.
3. **Ownership is remembered only while the other bridge runs.** pi writes
   `owner-workspace.json` into the instance dir, so an *idle* foreign `.env` is
   still refused; here the check reads the connection lock, so a foreign `.env`
   with nobody running is accepted (and that instance then owns the lock).
4. **No override flag.** pi has `FEISHU_ALLOW_FOREIGN_WORKSPACE=1`; here the only
   way past the refusal is to stop the other instance or use a different app id.
5. **No heartbeat.** Liveness is `kill(pid, 0)` only (EPERM counts as alive), so
   a *recycled* pid could keep a dead owner's entry alive; pi additionally
   requires a heartbeat younger than 30 s. Recovery: delete that app id's entry
   from `~/.orca-feishu-bridge/locks.json`.
6. **Not verified on a real login session.** install/uninstall are generated and
   validated, and launchctl is mocked in tests — no LaunchAgent was bootstrapped
   on this machine by the test suite.
7. **Rotation is size-only, one generation.** No date-based naming, no
   compression, no retention policy.
8. **Registration is per checkout, not per workspace.** pi keys its registry by
   workspace root; here the key is the checkout path, which is the same thing for
   this bridge (the checkout *is* the instance).

## HTTP endpoints

All of them are bound to `127.0.0.1` and authenticated with
`Authorization: Bearer $BRIDGE_SECRET` (or `X-Bridge-Secret: $BRIDGE_SECRET`).

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/card/create` | Create the "正在回复…" streaming card in the thread the run answers |
| `POST` | `/card/update` | Stream the answer-so-far into that card |
| `POST` | `/card/final` | Close streaming and repaint: `done` / `failed` / `stopped` |
| `POST` | `/reply` | Answer in one call, markdown rendered (text / rich text / card) |
| `POST` | `/notify` | Push a message into a chat with no thread and no @mention |
| `POST` | `/session/bind` | Bind a Feishu conversation key to an Orca session id (session routing's 新建一条, §3.6) |
| `GET` | `/health` | Is the Feishu long connection up, is a notify chat configured |

### The reply card (`/card/*`)

A one-shot `/reply` is fine for short answers, but it leaves the user staring at
silence while the agent works. The card trio is the streaming path, the same
mechanism `pi-feishu-bridge` uses (Feishu **CardKit 2.0**).

**The bridge pre-creates the card on the mention itself** (§3): the 正在回复…
card lands in the thread immediately, its id travels to the run as `card_id`,
and the run only needs `/card/update` + `/card/final`. `/card/create` remains
for the fallback cases: no `card_id` in the event (pre-create failed), or a
`404 unknown card_id` after a bridge restart. A pre-created card is
indistinguishable from one created through the endpoint — same process map,
same stop button, same `/card/update` / `/card/final`.

With the live run mirror on (`MIRROR_RUN`, §3) the bridge owns the card while
it mirrors: `/card/update` from the API is answered `{"ok":true,"pushed":false}`
and logged as `card.update_mirror_ignored` instead of fighting the mirror over
the same element. `/card/final` from the API still wins (the mirror stands
down), so an older prompt that finalizes the card itself keeps working.

```sh
# 1) "正在回复…" card, created before any work starts
curl -sS -X POST http://127.0.0.1:19800/card/create \
  -H "Authorization: Bearer $BRIDGE_SECRET" -H "Content-Type: application/json" \
  -d '{"chat_id":"oc_xxx","reply_to_message_id":"om_xxx"}'
# {"ok":true,"card_id":"738...","message_id":"om_yyy"}

# 2) stream: send the FULL text each time, not a delta
curl -sS -X POST http://127.0.0.1:19800/card/update \
  -H "Authorization: Bearer $BRIDGE_SECRET" -H "Content-Type: application/json" \
  -d '{"card_id":"738...","text":"正在检查仓库…\n\n- [x] git status"}'
# {"ok":true,"card_id":"738...","chars":42,"pushed":true}

# 3) finish exactly once (done | failed | stopped)
curl -sS -X POST http://127.0.0.1:19800/card/final \
  -H "Authorization: Bearer $BRIDGE_SECRET" -H "Content-Type: application/json" \
  -d '{"card_id":"738...","text":"答案全文","status":"done"}'
# {"ok":true,"card_id":"738...","status":"done"}
```

- `card/create` builds the card entity (`cardkit/v1/cards`) and replies with it
  (`im/v1/messages/:id/reply`, `msg_type: interactive`) **in the same thread** as
  `reply_to_message_id`, so the card lands where the question was asked.
- `card/update` pushes the whole text into element `content`; CardKit's
  `streaming_mode` plus `print_frequency_ms`/`print_step` make the client print
  it like a typewriter. Identical text is not sent again (`pushed:false`).
- `card/final` pushes the last text, turns streaming off, then repaints the whole
  card so the header stops saying 回复中. `text` is optional (omit it to keep what
  was streamed); `status` is required.
- Markdown is rendered: headings, lists, tables, code fences stay intact. Local
  file/image links are downgraded to captions first (a card only accepts
  `image_key`, a local path makes the update fail), and a body over 30KB — the
  CardKit limit — is truncated with an explicit `…(truncated: N more characters)`
  marker.
- Cards live in this process's memory: a bridge restart makes the old card
  un-updatable (`404 unknown card_id`), which is why the automation should
  treat that answer as "create a new card via `/card/create`" and any other
  `/card/*` failure as "fall back to `/reply`".
- Errors: `400` bad body, `401` bad secret, `404` unknown card, `502` Feishu
  refused the call.

#### The stop button (and its one real gap)

Every running card carries a **停止** button. Pressing it calls back over the same
long connection (`card.action.trigger`); the bridge repaints the card as
已停止 and logs:

```json
{"event":"bridge.stop_requested","cardId":"738...","rootId":"om_thread_root","replyToMessageId":"om_xxx","chatId":"oc_xxx","operator":"ou_xxx","note":"card repainted; stopping the Orca run itself is not wired (the bridge has no run id)"}
```

**It does not stop the Orca run.** The run id is only known inside Orca, and the
automation prompt the bridge forwards has no channel to hand it back. The bridge
therefore stops at "the user's request is recorded and the card says 已停止"; the
run keeps going and its later `/card/update` calls fail with `card is stopped`.
Closing the gap needs a run-scoped id in the webhook payload (or an automation
that polls a stop flag) — not something this bridge can invent on its own.

Toggle it on in the console: **Events & Callbacks → Event Configuration** → add
`card.action.trigger` (long connection). Without that event the button renders
but the callback never arrives.

### `POST /reply`

```sh
curl -sS -X POST http://127.0.0.1:19800/reply \
  -H "Authorization: Bearer $BRIDGE_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"chat_id":"oc_xxx","reply_to_message_id":"om_xxx","text":"hello"}'
# {"ok":true,"message_id":"om_yyy"}
```

- `reply_to_message_id` is the Feishu message the run was woken by; the reply
  lands in its thread.
- `chat_id` is required so the caller always echoes the conversation it answers.
- Markdown is rendered, not shipped raw: a short answer stays a text message, a
  markdown-ish one becomes a Feishu `post` (rich text), and a long / table / code
  answer becomes one or more markdown cards (split so each stays under 30KB).
- Errors: `400` bad body, `401` bad secret, `502` Feishu rejected the reply.

### `POST /notify`

```sh
curl -sS -X POST http://127.0.0.1:19800/notify \
  -H "Authorization: Bearer $BRIDGE_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"text":"PR #123 merged (3 files)"}'
# {"ok":true,"chat_id":"oc_...","message_ids":["om_yyy"]}
```

- `text` (required): sent as Feishu plain text; longer than ~6000 characters is
  split into several messages, same chunking as `/reply`.
- `chat_id` (optional): target chat. Defaults to `FEISHU_NOTIFY_CHAT_ID`, which
  setup leaves empty until the bridge captures it from the first DM/@mention; with
  neither you get `400 … FEISHU_NOTIFY_CHAT_ID is not set`.
- Returns the created message ids so a caller can log what it delivered.
- Errors: `400` bad body / no target chat, `401` bad secret, `502` Feishu
  rejected the message (bot no longer in the chat, scope not published).

### `POST /session/bind`

Session routing (§3.6) 新建一条: the automation run creates a fresh Orca chat
and calls this to bind it to the Feishu conversation the button was pressed in.
The bridge cannot create chats itself (no Orca caller identity), so the run
does it and reports the id here. Same bearer auth as every mutating endpoint.

```sh
curl -sS -X POST http://127.0.0.1:19800/session/bind \
  -H "Authorization: Bearer $BRIDGE_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"key":"topic:oc_...:om_root","session_id":"<uuid>","title":"Feishu: 新会话 …"}'
# {"ok":true,"key":"topic:oc_...:om_root","session_id":"<uuid>"}
```

- `key` (required): the conversation key — `p2p:<chat_id>` for a DM,
  `topic:<chat_id>:<root_id>` for a group topic (§3.6). It rode in the webhook
  body as `bind_key`, baked into the button at render time.
- `session_id` (required): the fresh chat's Orca session UUID.
- `title` (optional): the chat title, shown by `/where` and the `/chats` card.
- The binding is persisted immediately to `.bridge-state.json` (atomic), so it
  survives a restart right after the button press.
- Errors: `400` bad key / session id, `401` bad secret, `501` session binding
  not wired, `502` the store rejected it.

### `GET /health`

```sh
curl -sS http://127.0.0.1:19800/health
# {"ok":true,"feishu_connected":true,"feishu_connection_state":"connected","feishu_reconnect_attempts":0,"notify_chat_configured":true}
```

`feishu_connected` turns `false` when the long connection drops
(`feishu_connection_state` is then `connecting`/`reconnecting`/`failed`).
`notify_chat_configured` mirrors `FEISHU_NOTIFY_CHAT_ID` (it flips to `true` the
moment the first DM/@mention is captured, no restart needed). Useful as the
pre-flight check of a notification automation: no point posting if the bridge
cannot deliver.

## Orca background wakes → Feishu

A wake (PR watch, reminder, scheduled run, worker report) has no incoming
@mention, so there is no thread to reply into — send it to `/notify` instead.
The target is `FEISHU_NOTIFY_CHAT_ID` — the owner DM, or the group where you first
@mentioned the bot (captured automatically) — so one chat can hold both bridges'
background noise and human conversations.

Curl an automation prompt should use — it reads the secret from `.env` and
never prints it:

```sh
# BRIDGE_ENV points at this repo's .env (chmod 600, holds BRIDGE_SECRET).
BRIDGE_ENV="$HOME/orca-feishu-bridge/.env"
MSG="PR #123 merged on main — 3 files, tests green"

# Build the body with jq so quotes/newlines survive.
jq -n --arg text "$MSG" '{text: $text}' > /tmp/feishu-notify.json

# Load PORT/BRIDGE_SECRET without echoing them.
set -a; . "$BRIDGE_ENV"; set +a

curl -sS -X POST "http://127.0.0.1:${PORT:-19800}/notify" \
  -H "Authorization: Bearer $BRIDGE_SECRET" \
  -H "Content-Type: application/json" \
  --data-binary @/tmp/feishu-notify.json
```

Notes for the automation prompt:

- Never `echo $BRIDGE_SECRET`, never inline the secret in a command that ends
  up in a transcript, and do not write it to a file.
- `set -a; . "$BRIDGE_ENV"; set +a` is enough — the values stay in the shell.
- To target a different chat for one message, add `"chat_id":"oc_..."` to the
  JSON object.
- Exit code is what matters: `{"ok":true,…}` = delivered; anything else, log
  the response body (it says why) instead of silently dropping the wake.

## End-to-end test

1. `npm run setup` → QR scan, generated secret, pasted automation URL; `.env` is
   complete without any hand-editing.
2. `npm start` → log line `bridge.started` (with `notifyChatConfigured`,
   `notifyChatPending:true` on a fresh install), then `feishu.connected`.
3. In a group with the bot, send `@<bot> 1+1 等于几` → bridge logs
   `bridge.notify_chat_captured` (first message: this group is now the notify
   chat), `feishu.mention`, `feishu.reaction_added` (the instant Get ack),
   `card.created` (the 正在回复… card, already visible in the thread), then
   `orca.forwarded` (HTTP 200, with `cardId`) → Orca run appears in the
   automation's run history.
4. The run POSTs `/reply` → bridge logs `reply.received` then `feishu.replied`,
   and the answer shows up in the Feishu thread under your message. A markdown
   answer arrives formatted (rich text or a card), not as raw `**`.
5. The streaming path: ask something slow → the thread shows the 回复中 card
   immediately (`card.created` before `orca.forwarded`), body updates as the
   run calls `/card/update` on the forwarded `card_id`, and the header turns
   回复 on `/card/final` (`card.final`); the Get reaction becomes DONE.
6. Reply to your own message with a quote → the forwarded payload carries
   `quote` (`feishu.quote_resolved`). Send a file or image → `inbox/<message_id>/`
   gets the file and the payload carries `attachments`
   (`bridge.attachment_saved`). Subscription `feishu.quote_resolved` is logged
   with the parent `message_id` — without `card_msg_content_type` a quoted
   CardKit 2.0 card would log `[Interactive Card]` instead of its text.
7. Press 停止 on a running card → the card repaints as 已停止 and the bridge logs
   `bridge.stop_requested` with `rootId` (the run itself keeps going, see above).
8. Reply again in the same thread: it should join the same run
   (`subject-from=body.root_id`) instead of starting a second one.
9. `curl` `/notify` (see above) → bridge logs `notify.received` then
   `feishu.sent`, and the message shows up in the chat with no thread.
10. Negative checks: a group message without the @mention does nothing; a call
    to the webhook without `X-Bridge-Secret` does not start a run; `POST /reply`,
    `/notify` or `/card/*` without the bearer returns 401; `/notify` without any
    text or target chat returns 400; `/card/final` with a status other than
    done/failed/stopped returns 400.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `bridge.failed missing required env` | `.env` not filled / not loaded |
| Setup prints no QR | network blocked or the platform rejected `registerApp`; re-run `npm run setup` |
| Setup says the extra permissions were not approved | sensitive scope refused or addons gray-scale off; it retried with default scopes — enable 「获取群组中所有消息」 by hand and republish |
| `feishu.ignored not_mentioned` | group message did not @ the bot (also a handy way to read the group's `chatId`) |
| No events at all | Event Configuration not on **long connection**, `im.message.receive_v1` not added, or the app version not published |
| Events arrive in only one of two bridges | same Feishu app id used by both; long connections split events |
| `feishu.forward_failed ... 404/401` | webhook URL wrong/rotated, or `X-Bridge-Secret` does not match the `--on` rule |
| `502` on `/reply` | Feishu refused the reply: check `im:message:send_as_bot`, and that the bot is still in the chat |
| `400 … FEISHU_NOTIFY_CHAT_ID is not set` | nobody has messaged the bot yet (the bridge captures the first DM/@mention), or pass `chat_id` in the `/notify` body |
| `bridge.notify_chat_captured … "persisted":false` | env came from the process, not from a file: set `FEISHU_NOTIFY_CHAT_ID` or point `BRIDGE_ENV_FILE` at the `.env` |
| Setup asked for a URL and there was no automation yet | it wrote everything else; create the automation, then `npm run setup -- --orca-webhook '<url>'` (no second scan) |
| `502` on `/notify` | bot not in that chat, or the version with `im:message:send_as_bot` was never published |
| `/health` says `feishu_connected:false` | long connection down (network, or another client stole the events); check `feishu_connection_state` |
| Card stays on 回复中 | the run never called `/card/final`; the card cannot finish itself. Re-run with the prompt from README §4 |
| `404 unknown card_id` | the bridge restarted (cards live in memory) or the card is older than 14 days; create a new card with `/card/create`, or fall back to `/reply` |
| `bridge.card_precreate_failed` | the instant card could not be created (Feishu refused); the mention is still forwarded without `card_id` and the run creates its own card |
| `feishu.reaction_failed` | the emoji ack/settle call failed (scope missing, message recalled, invalid emoji_type — Sad/NO answer 231001); best effort, the answer is unaffected |
| `502` on `/card/*` | Feishu refused the CardKit call: card JSON broke a limit (logged as `card.*_failed`), or the app lacks the card capability |
| 停止 does nothing | `card.action.trigger` was never added in Event Configuration, or the app version with it was not published |
| `bridge.stop_requested` logs but the run goes on | expected: the bridge has no Orca run id (see the stop-button section) |
| `/sched` or `/model` answers with `读不到 Orca…` | the `orca` CLI is not on the bridge's `PATH` (a GUI launch gets a short one): set `ORCA_CLI` to the app bundle binary |
| A `/sched` button says `只有 suveng 能操作` | `OWNER_OPEN_ID` is unset or does not match the presser; copy `senderOpenId` from a `feishu.mention` line and `npm run setup -- --owner-open-id ou_…` |
| `改通知到这里` says the prompt has no `FEISHU_NOTIFY_CHAT=` line | the automation was not created from the §3.3 template; add that one line and click again |
| `/model` shows `没配 ORCA_MENTION_AUTOMATION_ID` | pass the automation's full UUID: `npm run setup -- --mention-automation-id <uuid>` |
| `/new` answers `❌ /new …` | the bridge refused: `ORCA_MENTION_AUTOMATION_ID` unset, or the forward failed (`bridge.new_chat_failed`); the automation is untouched. A failing rotation step is reported by the run in the card (rotate branch, §4) — the automation still points at the old chat, mentions keep working |
| `bridge.sched_failed … invalid_argument` | Orca refused the flag (e.g. an effort level the agent does not support); the CLI's own sentence is what the card shows |
| `bridge.lock_busy` then exit 2 | another bridge started from **this checkout** holds the app id: stop it (Ctrl-C, or `npm run service -- uninstall`) or give this one a different `FEISHU_APP_ID` (§6.1) |
| `bridge.instance_foreign` then exit 2 | that `FEISHU_APP_ID` is already connected by **another checkout** (`ownerInstanceDir` in the log line): start the bridge there instead, or create a second Feishu app (§6.1) |
| `service install failed: Bootstrap failed …` | launchd refused the agent; the plist is written, so check `launchctl print gui/$UID/<label>` and the plist path `service status` prints |
| Autostart log `logs/bridge.log` stays empty | launchd has not run the agent (`npm run service -- status` → `loaded: no`), or the bridge is failing before it logs (see `bridge.failed`) |
| Payload has `text:""` | the message was an attachment with no words; use `attachments` |
| `bridge.attachment_failed` | the download expired or the scope is missing; the message is still forwarded, the attachment is not |

Notes:

- The QR flow requests `application:app_slash_command:write` and
  `im:message.group_msg` for parity with `pi-feishu-bridge`; this bridge only
  needs the @mention/DM path today, and answering non-@ group messages or slash
  commands is not implemented here yet.
