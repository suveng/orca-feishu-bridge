# orca-feishu-bridge

Feishu ↔ Orca bridge: @mention the bot in Feishu → wake an Orca agent via its
automation webhook → post the agent's answer back in the same Feishu thread.

```
Feishu group/DM ──WS long conn──► this bridge ──POST webhook──► Orca automation run
                                                                      │
Feishu thread ◄──im.message.reply── this bridge ◄──POST /reply────────┘
```

- **Node ≥ 22.18**, no build step (Node strips the TypeScript types).
- One process, three jobs: Feishu event listener, Orca webhook forwarder, local
  reply endpoint.
- No credentials in the repo: everything comes from env (`.env` is gitignored).

## 1. Create a NEW Feishu app

Use a **new, separate app** for this bridge. The Feishu long connection lets
several clients connect with the same app id, and the platform then splits
events between them — so sharing the app with `pi-feishu-bridge` means each
process sees only some of the messages.

1. Open <https://open.feishu.cn/app> (or <https://open.larksuite.com/app> for
   Lark) → **Create custom app**.
2. **Add features → Bot**: enable the bot capability.
3. **Permissions & Scopes** — add:
   - `im:message.receive_v1` (receive messages, the event subscription scope)
   - `im:message` + `im:message:send_as_bot` (reply as the bot)
   - `im:chat:readonly` (chat type lookup, optional but harmless)
   - `contact:user.base:readonly` — **optional**, only used to put the sender's
     display name in the payload. Without it the bridge falls back to the
     sender's `open_id`.
4. **Events & Callbacks → Event Configuration**: choose **long connection**
   (not the webhook URL mode), then add the event
   `im.message.receive_v1` (Receive messages).
5. **Version Management → Create version → Publish**, then have an admin
   approve it. The bot does nothing until the version is published.
6. Add the bot to a group (group settings → Bots → Add bot) or open a DM with
   it.

## 2. Configure the bridge

```sh
git clone https://github.com/suveng/orca-feishu-bridge.git
cd orca-feishu-bridge
npm install
cp .env.example .env
```

Fill `.env`:

| Variable | Meaning |
| --- | --- |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | Credentials of the **new** app (Credentials & Basic Info) |
| `FEISHU_DOMAIN` | `feishu` (default, open.feishu.cn) or `lark` (open.larksuite.com) |
| `ORCA_WEBHOOK_URL` | The automation's webhook URL (Orca UI → **Copy URL** on the automation card; no CLI prints it) |
| `BRIDGE_SECRET` | Long random string; sent to Orca as `X-Bridge-Secret`, required as bearer on `/reply` |
| `PORT` | Local reply port, default `19800`, bound to `127.0.0.1` |

Generate a secret with `openssl rand -hex 32`.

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
```

The bridge listens on `127.0.0.1:$PORT` (`GET /health`, `POST /reply`) and
holds one Feishu long connection. Logs are JSON lines on stdout.

## Reply endpoint

```sh
curl -sS -X POST http://127.0.0.1:19800/reply \
  -H "Authorization: Bearer $BRIDGE_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"chat_id":"oc_xxx","reply_to_message_id":"om_xxx","text":"hello"}'
# {"ok":true,"message_id":"om_yyy"}
```

- Auth: `Authorization: Bearer <BRIDGE_SECRET>` (or `X-Bridge-Secret: <secret>`).
- `reply_to_message_id` is the Feishu message the run was woken by; the reply
  lands in its thread.
- `chat_id` is required so the caller always echoes the conversation it answers.
- Errors: `400` bad body, `401` bad secret, `502` Feishu rejected the reply.

## End-to-end test

1. `npm start` → log line `bridge.started`, then `feishu.connected`.
2. Create the automation (step 4), put its URL in `.env`, restart the bridge.
3. In a group with the bot, send `@<bot> 1+1 等于几` → bridge logs
   `feishu.mention` + `orca.forwarded` (HTTP 200) → Orca run appears in the
   automation's run history.
4. The run POSTs `/reply` → bridge logs `reply.received` then `feishu.replied`,
   and the answer shows up in the Feishu thread under your message.
5. Reply again in the same thread: it should join the same run
   (`subject-from=body.root_id`) instead of starting a second one.
6. Negative checks: a group message without the @mention does nothing; a call
   to the webhook without `X-Bridge-Secret` does not start a run; `POST /reply`
   without the bearer returns 401.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `bridge.failed missing required env` | `.env` not filled / not loaded |
| `feishu.ignored not_mentioned` | group message did not @ the bot |
| No events at all | Event Configuration not on **long connection**, `im.message.receive_v1` not added, or the app version not published |
| Events arrive in only one of two bridges | same Feishu app id used by both; long connections split events |
| `feishu.forward_failed ... 404/401` | webhook URL wrong/rotated, or `X-Bridge-Secret` does not match the `--on` rule |
| `502` on `/reply` | Feishu refused the reply: check `im:message:send_as_bot`, and that the bot is still in the chat |
