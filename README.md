# orca-feishu-bridge

Feishu ↔ Orca bridge: @mention the bot in Feishu → wake an Orca agent via its
automation webhook → post the agent's answer back in the same Feishu thread.
The same process can also push an Orca background wake (PR watch, reminder,
worker report) into Feishu without waiting for anybody to @mention the bot.

```
Feishu group/DM ──WS long conn──► this bridge ──POST webhook──► Orca automation run
                                                                      │
Feishu thread ◄──im.message.reply── this bridge ◄──POST /reply────────┘

Feishu chat   ◄──im.v1.message.create── this bridge ◄──POST /notify─── Orca background wake
```

- **Node ≥ 22.18**, no build step (Node strips the TypeScript types).
- One process: Feishu event listener, Orca webhook forwarder, local HTTP
  endpoint (`/reply`, `/notify`, `/health`).
- No credentials in the repo: everything comes from env (`.env` is gitignored).

## 1. Create the Feishu app (QR, one command)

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

`npm run setup` prints a QR code in the terminal (and the URL behind it):

1. Scan it with Feishu/Lark (mobile app → **+** → scan), or open the URL on a
   machine where you are logged in.
2. The confirm page shows the app the platform will create **plus** the extra
   permissions this bridge asks for. Approve them:
   - `application:app_slash_command:write` — slash-command panel registration.
   - `im:message.group_msg` — **sensitive**: all messages in a group, not only
     the ones that @mention the bot. Feishu needs an admin to approve this on
     that page.
3. When the app exists, the credentials are written into `.env`:
   `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_DOMAIN` (feishu vs lark comes
   from the tenant the platform reports). Nothing else in `.env` is touched —
   `BRIDGE_SECRET`, `PORT`, `ORCA_WEBHOOK_URL` and `FEISHU_NOTIFY_CHAT_ID` keep
   their values (a missing `.env` is seeded from `.env.example`, mode `0600`).

If the tenant refuses the extra permissions (sensitive scope not approved, or
the platform has not enabled the additive-scope gray-scale), setup says so and
**retries with the platform default permissions** instead of failing — the app
still gets created. You can add 「获取群组中所有消息」 later in the developer
console (权限管理) and publish a new version.

What the QR flow cannot do for you — finish these in the developer console
(`npm run setup` prints the same list):

1. **Version Management → Create version → Publish**, then have an admin
   approve it. The bot does nothing until the version is published.
2. **Events & Callbacks → Event Configuration**: keep **long connection** (not
   the webhook URL mode) and add the event `im.message.receive_v1`.
3. **Add features → Bot**: enable the bot capability (the QR template usually
   does this; check it).
4. Add the bot to a group (group settings → Bots → Add bot) or open a DM with
   it.

<details>
<summary>Prefer to create the app by hand?</summary>

Open <https://open.feishu.cn/app> (or <https://open.larksuite.com/app> for
Lark) → **Create custom app**, then add the same scopes:

- `im:message.receive_v1` (receive messages, the event subscription scope)
- `im:message` + `im:message:send_as_bot` (reply as the bot)
- `im:chat:readonly` (chat type lookup, optional but harmless)
- `contact:user.base:readonly` — **optional**, only used to put the sender's
  display name in the payload. Without it the bridge falls back to the
  sender's `open_id`.

Then do the four console steps above and fill `FEISHU_APP_ID` /
`FEISHU_APP_SECRET` in `.env` yourself.
</details>

## 2. Configure the bridge

```sh
cp .env.example .env      # skip if `npm run setup` already wrote it
```

| Variable | Meaning |
| --- | --- |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | Credentials of the **new** app; `npm run setup` fills them |
| `FEISHU_DOMAIN` | `feishu` (default, open.feishu.cn) or `lark` (open.larksuite.com); setup fills it |
| `ORCA_WEBHOOK_URL` | The automation's webhook URL (Orca UI → **Copy URL** on the automation card; no CLI prints it) |
| `BRIDGE_SECRET` | Long random string; sent to Orca as `X-Bridge-Secret`, required as bearer on `/reply` and `/notify` |
| `PORT` | Local HTTP port, default `19800`, bound to `127.0.0.1` |
| `FEISHU_NOTIFY_CHAT_ID` | **Optional.** Where `POST /notify` lands when the body has no `chat_id`: an owner DM or a designated group (`oc_...`) |

Generate the secret with `openssl rand -hex 32`.

### Getting `FEISHU_NOTIFY_CHAT_ID`

The chat id is not shown in the Feishu client; take it from the bridge's own
log. Start the bridge, then in the chat you want notifications in either DM the
bot or @mention it once:

```
{"ts":"…","event":"feishu.mention","messageId":"om_…","chatId":"oc_…",…}
```

Copy `chatId` into `.env`. A group's id also shows up as
`feishu.ignored not_mentioned` with `chatId`, so a plain (non-@) message in the
group is enough once the bot is a member. DM the bot → the DM's
`chatId` is the "owner DM"; a group → that group gets the notifications.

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
  "text": "帮我看看这个报错"
}
```

`root_id` is Feishu's thread root when the message is a thread reply, else the
message id. Orca folds calls with the same `root_id` into one unfinished run, so
a follow-up in the same thread joins the run already working on it.

Replies the bot posts in Feishu arrive as bot events and are ignored; redelivered
events are filtered by message id.

## 4. Create the Orca automation

The automation owns the webhook, so create it first, then copy its URL into
`.env`. It only starts when the header matches the shared secret, and it folds
same-thread calls by `body.root_id`:

```sh
orca automations create \
  --bot <your-bot> \
  --name "Feishu: answer @mention" \
  --on 'webhook.call where="headers.x-bridge-secret = <BRIDGE_SECRET>" subject-from=body.root_id pick=body.chat_id,body.message_id,body.root_id,body.sender_name,body.text' \
  --prompt '<see the prompt template below>'
```

Notes:

- Replace `<your-bot>` with the bot that should do the work (`orca bot list`).
  `--on` replaces `--trigger`; this automation has no schedule.
- `where="headers.x-bridge-secret = <secret>"` is the auth filter. Keep
  `--on` in single quotes: the value contains spaces.
- `subject-from=body.root_id` is what folds a thread into one run.
- `pick=` keeps the prompt small; every entry is a full path (`body.chat_id`,
  not `chat_id` — Orca rejects bare keys as not-a-path). The full body is also
  saved as a file in the bot's folder (`orca webhooks calls` lists calls).
- To rotate the secret, edit the automation's `--on` rule and `BRIDGE_SECRET`
  together.
- `--results-to thread` is for Slack/GitHub/Linear threads and does **not** work
  for webhook runs; the Feishu reply is the answer surface.

### Prompt template for the automation

```
You were woken by a Feishu @mention, forwarded by the orca-feishu-bridge.
The webhook body has chat_id, message_id, root_id, sender_name, text.
Read the text and its sender; the message is what you were asked, so do the work.

When you have the answer, post it back to Feishu. Write the answer to a file and
send it with a POST (never a heredoc):

  printf '%s' "$ANSWER" > /tmp/feishu-reply.json   # or build it with jq
  curl -sS -X POST http://127.0.0.1:<PORT>/reply \
    -H "Authorization: Bearer <BRIDGE_SECRET>" \
    -H "Content-Type: application/json" \
    --data-binary @/tmp/feishu-reply.json

with a body of the shape
  {"chat_id": "<chat_id from the payload>", "reply_to_message_id": "<message_id from the payload>", "text": "your answer"}

Use plain text or Feishu-flavored markdown; answers longer than ~6000
characters are split into several replies automatically. If the POST fails,
say what the endpoint returned instead of silently dropping the answer.

Also post the same answer with your normal final message so the Orca side keeps
a readable copy:
  orca bot reply --text "<your answer>"
(A webhook-started run has no Slack/GitHub/Linear thread, so `bot reply` may
have nothing to post into; the Feishu POST above is the answer that matters.)

Keep the answer in the language the person used.
```

## 5. Run it

```sh
npm start            # node --env-file-if-exists=.env src/index.ts
npm run dev          # same, with --watch
npm run check        # tsc --noEmit
npm test             # endpoint + .env-writing tests, no Feishu app needed
```

The bridge listens on `127.0.0.1:$PORT` and holds one Feishu long connection.
Logs are JSON lines on stdout.

## HTTP endpoints

All of them are bound to `127.0.0.1` and authenticated with
`Authorization: Bearer $BRIDGE_SECRET` (or `X-Bridge-Secret: $BRIDGE_SECRET`).

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/reply` | Answer inside the thread of the message that woke the run |
| `POST` | `/notify` | Push a message into a chat with no thread and no @mention |
| `GET` | `/health` | Is the Feishu long connection up, is a notify chat configured |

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
- `chat_id` (optional): target chat. Defaults to `FEISHU_NOTIFY_CHAT_ID`; with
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
`notify_chat_configured` mirrors `FEISHU_NOTIFY_CHAT_ID`. Useful as the
pre-flight check of a notification automation: no point posting if the bridge
cannot deliver.

## Orca background wakes → Feishu

A wake (PR watch, reminder, scheduled run, worker report) has no incoming
@mention, so there is no thread to reply into — send it to `/notify` instead.
The target is `FEISHU_NOTIFY_CHAT_ID` (owner DM or a dedicated group), so one
group can hold both bridges' background noise and human conversations.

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

1. `npm start` → log line `bridge.started` (with `notifyChatConfigured`), then
   `feishu.connected`.
2. Create the automation (step 4), put its URL in `.env`, restart the bridge.
3. In a group with the bot, send `@<bot> 1+1 等于几` → bridge logs
   `feishu.mention` + `orca.forwarded` (HTTP 200) → Orca run appears in the
   automation's run history.
4. The run POSTs `/reply` → bridge logs `reply.received` then `feishu.replied`,
   and the answer shows up in the Feishu thread under your message.
5. Reply again in the same thread: it should join the same run
   (`subject-from=body.root_id`) instead of starting a second one.
6. `curl` `/notify` (see above) → bridge logs `notify.received` then
   `feishu.sent`, and the message shows up in the chat with no thread.
7. Negative checks: a group message without the @mention does nothing; a call
   to the webhook without `X-Bridge-Secret` does not start a run; `POST /reply`
   or `POST /notify` without the bearer returns 401; `/notify` without any text
   or target chat returns 400.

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
| `400 … FEISHU_NOTIFY_CHAT_ID is not set` | set it in `.env`, or pass `chat_id` in the `/notify` body |
| `502` on `/notify` | bot not in that chat, or the version with `im:message:send_as_bot` was never published |
| `/health` says `feishu_connected:false` | long connection down (network, or another client stole the events); check `feishu_connection_state` |

Notes:

- The QR flow requests `application:app_slash_command:write` and
  `im:message.group_msg` for parity with `pi-feishu-bridge`; this bridge only
  needs the @mention/DM path today, and answering non-@ group messages or slash
  commands is not implemented here yet.
