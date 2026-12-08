# orca-feishu-bridge

Feishu ↔ Orca bridge: @mention the bot in Feishu → wake an Orca agent via its
automation webhook → post the agent's answer back in the same Feishu thread.
The same process can also push an Orca background wake (PR watch, reminder,
worker report) into Feishu without waiting for anybody to @mention the bot.
Group triggering is configurable (§3.1: @bot / keywords / reply-to-bot / every
message), and `/help` + `/status` are registered in the Feishu slash panel (§3.2).

```
Feishu group/DM ──WS long conn──► this bridge ──POST webhook──► Orca automation run
                                                                      │
Feishu thread ◄──im.message.reply── this bridge ◄──POST /reply────────┤
                                                                      │
Feishu thread ◄──cardkit update──── this bridge ◄──POST /card/*───────┘
                  ("正在回复…" card, streamed, with a 停止 button)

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
   card to work (without it the button renders but pressing it fails).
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
| `BRIDGE_STATE_FILE` | **Optional.** Where the outbound message ids are remembered for `REPLY_TRIGGER`; defaults to `.bridge-state.json` next to `.env` |
| `BRIDGE_INBOX_DIR` | **Optional.** Where attachments are downloaded: `<dir>/<message_id>/<name>`. Defaults to `<repo>/inbox` (gitignored) |
| `BRIDGE_ENV_FILE` | **Optional.** Path of the `.env` the bridge writes the captured chat id into; defaults to `./.env`, only needed when the env does not come from the working directory |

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

On a group @mention (or any DM), the bridge POSTs JSON to `ORCA_WEBHOOK_URL`
with the header `X-Bridge-Secret: $BRIDGE_SECRET`:

```json
{
  "chat_id": "oc_xxx",
  "message_id": "om_xxx",
  "root_id": "om_thread_root_or_own_message_id",
  "sender_name": "Alice",
  "sender_open_id": "ou_xxx",
  "chat_type": "group",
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
| `text` | yes | Message text with the bot's @mention removed; **empty** when the message is only an attachment |
| `quote` | only when the message quotes/replies to something | Plain text of the parent message, capped at 8000 chars (interactive cards are flattened to their text) |
| `attachments` | only when the message (or the quoted message) carries files | Images/files/zips already downloaded to disk |

`root_id` is Feishu's thread root when the message is a thread reply, else the
message id. Orca folds calls with the same `root_id` into one unfinished run, so
a follow-up in the same thread joins the run already working on it.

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

### 3.2 Slash-command panel: `/help` and `/status`

After the first start the bridge registers two commands in the `/` dropdown
(API `application/v7/app_slash_commands`, scope
`application:app_slash_command:write` — the QR flow already requests it):

| Command | Answer |
| --- | --- |
| `/help` | a card describing what the bot can do: how to talk to it, the commands, attachments, how answers render |
| `/status` | bridge health: Feishu long-connection state + reconnect count, notify chat configured (and which), inbox path, group policy / keywords / reply-trigger |

`/status` reads the same snapshot `GET /health` serves, so the two cannot
disagree. Both are answered by the bridge and **never reach Orca**.

- The panel is discovery only: Feishu inserts the command text into the input
  box, the user sends it, and the bridge handles the resulting **text message**
  over the same long connection (identical to `pi-feishu-bridge`). There is no
  separate slash-command event in the SDK.
- Registration is idempotent and silent: list first, create what is missing,
  `PATCH` only a changed description, skip the rest. It runs once per process in
  the background, so a reconnect does not hammer the API.
- **Before the app is published** (or without the scope) the platform rejects the
  call; the bridge logs `feishu.slash_register_failed` with that hint and keeps
  running — typing `/help` or `/status` still works as a plain message. Publish a
  version in the console, then restart the bridge to register the panel.
- Group policy still applies first: under `mention` a group `/help` needs the @
  (or `open`, or a keyword). An **unknown** `/command` is forwarded to Orca as
  ordinary text instead of being swallowed.
- Feishu has no ephemeral bot message API: the `/help` card is a normal reply in
  the thread (it only describes the bot and starts nothing), safe to delete.

## 4. Create the Orca automation

The automation owns the webhook: `npm run setup` asks for its URL, so if it does
not exist yet, create it during setup (the command is printed right before the
URL prompt) or run `npm run setup` again afterwards. It only starts when the
header matches the shared secret, and it folds same-thread calls by
`body.root_id`. The secret is read from `.env`, so it never has to be pasted:

```sh
set -a; . ./.env; set +a

orca automations create \
  --bot <your-bot> \
  --name "Feishu: answer @mention" \
  --on "webhook.call where=\"headers.x-bridge-secret = $BRIDGE_SECRET\" subject-from=body.root_id pick=body.chat_id,body.message_id,body.root_id,body.sender_name,body.text,body.quote,body.attachments" \
  --prompt '<see the prompt template below>'
```

Then click **Copy URL** on the new automation card; that is the URL setup asks
for (`npm run setup -- --orca-webhook '<url>'` if you already left setup).

Notes:

- Replace `<your-bot>` with the bot that should do the work (`orca bot list`).
  `--on` replaces `--trigger`; this automation has no schedule.
- `where="headers.x-bridge-secret = $BRIDGE_SECRET"` is the auth filter (the
  printed command reads the secret from `.env`). Keep the `--on` value in double
  quotes inside the shell: it contains spaces.
- `subject-from=body.root_id` is what folds a thread into one run.
- `pick=` keeps the prompt small; every entry is a full path (`body.chat_id`,
  not `chat_id` — Orca rejects bare keys as not-a-path). The full body is also
  saved as a file in the bot's folder (`orca webhooks calls` lists calls).
  `body.quote` (only present when the message quotes another one) and
  `body.attachments` (only present when files came with it) are optional, so an
  automation that predates them still works — add them to `pick=` to hand the
  agent the quoted text and the local file paths.
- To rotate the secret, edit the automation's `--on` rule and `BRIDGE_SECRET`
  together.
- `--results-to thread` is for Slack/GitHub/Linear threads and does **not** work
  for webhook runs; the Feishu reply is the answer surface.

### Prompt template for the automation

```
You were woken by a Feishu @mention, forwarded by the orca-feishu-bridge.
The webhook body has chat_id, message_id, root_id, sender_name, text, and
optionally quote (text of the message it replies to) and attachments
([{kind: image|file|zip, path, name, bytes}], files already on this machine).
Read the text, the sender and the quote; the message is what you were asked, so
do the work. For attachments, read the file at `path` (a zip stays zipped:
`unzip -l` it first and extract only what you need).

Show progress while you work. Right away, create a streaming reply card in the
thread (one call, before you start reading files):

  printf '%s' '{"chat_id":"<chat_id>","reply_to_message_id":"<message_id>"}' > /tmp/feishu-card.json
  curl -sS -X POST http://127.0.0.1:<PORT>/card/create \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" --data-binary @/tmp/feishu-card.json
  # -> {"ok":true,"card_id":"...","message_id":"..."}

Then push your answer into that card as it grows (send the full text each time,
not a delta; plain markdown, code blocks and tables render):

  jq -n --arg card "<card_id>" --arg text "$PARTIAL_ANSWER" \
    '{card_id: $card, text: $text}' > /tmp/feishu-card-update.json
  curl -sS -X POST http://127.0.0.1:<PORT>/card/update \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" --data-binary @/tmp/feishu-card-update.json

When you are done, finish the card exactly once, with the full answer:

  jq -n --arg card "<card_id>" --arg text "$ANSWER" --arg status done \
    '{card_id: $card, text: $text, status: $status}' > /tmp/feishu-card-final.json
  curl -sS -X POST http://127.0.0.1:<PORT>/card/final \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" --data-binary @/tmp/feishu-card-final.json

status is done | failed | stopped. Always finalize the card (a card left
unfinished keeps saying 正在回复…). If card/create fails, fall back to a single
POST /reply with the same body shape as before:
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
npm run check           # tsc --noEmit
npm test                # endpoints, card JSON, markdown, quotes, attachments, group policy, slash panel — no Feishu app needed
```

The bridge listens on `127.0.0.1:$PORT` and holds one Feishu long connection.
Logs are JSON lines on stdout.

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
| `GET` | `/health` | Is the Feishu long connection up, is a notify chat configured |

### The reply card (`/card/*`)

A one-shot `/reply` is fine for short answers, but it leaves the user staring at
silence while the agent works. The card trio is the streaming path, the same
mechanism `pi-feishu-bridge` uses (Feishu **CardKit 2.0**):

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
  un-updatable (`404 unknown card_id`), which is why the automation should treat
  any `/card/*` failure as "fall back to `/reply`".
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
   chat), `feishu.mention`, `orca.forwarded` (HTTP 200) → Orca run appears in the
   automation's run history.
4. The run POSTs `/reply` → bridge logs `reply.received` then `feishu.replied`,
   and the answer shows up in the Feishu thread under your message. A markdown
   answer arrives formatted (rich text or a card), not as raw `**`.
5. The streaming path: ask something slow → the thread first shows a 回复中 card
   (`card.created`), body updates as the run calls `/card/update`, and the header
   turns 回复 on `/card/final` (`card.final`).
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
| `404 unknown card_id` | the bridge restarted (cards live in memory) or the card is older than 14 days; fall back to `/reply` |
| `502` on `/card/*` | Feishu refused the CardKit call: card JSON broke a limit (logged as `card.*_failed`), or the app lacks the card capability |
| 停止 does nothing | `card.action.trigger` was never added in Event Configuration, or the app version with it was not published |
| `bridge.stop_requested` logs but the run goes on | expected: the bridge has no Orca run id (see the stop-button section) |
| Payload has `text:""` | the message was an attachment with no words; use `attachments` |
| `bridge.attachment_failed` | the download expired or the scope is missing; the message is still forwarded, the attachment is not |

Notes:

- The QR flow requests `application:app_slash_command:write` and
  `im:message.group_msg` for parity with `pi-feishu-bridge`; this bridge only
  needs the @mention/DM path today, and answering non-@ group messages or slash
  commands is not implemented here yet.
