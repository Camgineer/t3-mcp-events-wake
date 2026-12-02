# Cloudflare Workers runtime

Optional runtime for the wake bridge. The Node CLI, systemd, launchd, and Docker processes stay on `events/poll`. This Worker prefers SEP-3415 `events/subscribe` and falls back to `events/poll`.

Grok Bot MCP still does not expose native MCP Events. This Worker is still the bridge. It does not call a Grok Bot API.

`wrangler` is not an npm dependency and there is no `npm` script for it. Run the Wrangler CLI from the repository root so it reads [`wrangler.toml`](../wrangler.toml), or use `npx wrangler`.

The Worker entry is [`src/cf/index.ts`](../src/cf/index.ts). It forwards every request to one Durable Object, `WakeBridgeDO`, named `default`. That object stores OAuth tokens, cursors, registrations, the inbox, the outbox, and the inbound signing secret in SQLite (`new_sqlite_classes`, migration `v1`). `compatibility_date` is `2026-01-15` with `nodejs_compat`. Leave those as they are.

The cron in `wrangler.toml` is `*/40 * * * *`. Each run POSTs `/admin/sync` on that object with `Authorization: Bearer <ADMIN_SECRET>`.

Unit tests build this object in-process against a SQLite shim. They do not deploy to Cloudflare and they do not prove that T3 can reach your Worker. After you deploy, confirm OAuth, a signed delivery or a poll tick, and one wake on your own account.

## 1. Non-secret variables

Edit `[vars]` in `wrangler.toml`. Values are strings. Do not put secrets in this file. The checked-in file uses placeholder hosts and a placeholder UUID. Replace them before you deploy.

`PUBLIC_BASE_URL` is the HTTPS origin of this Worker, with no path. A trailing slash is removed. Webhook subscribe, OAuth, and `reauthUrl` all use it. An `http://` value cannot start OAuth and cannot select webhook ingress.

```toml
[vars]
T3_MCP_URL = "https://mcp.example.invalid/t3"
PUBLIC_BASE_URL = "https://wake.example.invalid"
ENVIRONMENT_ID = "00000000-0000-4000-8000-000000000000"
GROK_BOT_WEBHOOK_URL = "https://hooks.example.invalid/routine"
INGRESS_MODE = "auto"
SUBSCRIPTION_TTL_MS = "3600000"
POLL_INTERVAL_MS = "3000"
MAX_SENDS_PER_HOUR = "60"
OUTBOX_MAX_ATTEMPTS = "5"
REAUTH_ALERT_ENABLED = "false"
RETENTION_DAYS = "30"
AUTO_UNREGISTER = "false"
```

URL precedence is `GROK_BOT_WEBHOOK_URL`, then `WEBHOOK_URL`. Secret precedence is `GROK_BOT_WEBHOOK_SECRET`, then `WEBHOOK_SECRET`. The Worker has no filesystem, so `*_SECRET_FILE` and `OAUTH_TOKEN_PATH` are not read. Tokens live in the Durable Object.

Booleans accept `1`, `true`, and `yes`. Any other string is false, including `"false"`.

| Variable | Default | Role |
| --- | --- | --- |
| `T3_MCP_URL` | empty | Streamable HTTP MCP URL |
| `PUBLIC_BASE_URL` | empty | HTTPS origin of this Worker |
| `ENVIRONMENT_ID` | empty | Copied onto wakes. Default `environmentId` for admin register and unregister |
| `GROK_BOT_WEBHOOK_URL` | empty | Default wake URL. Wins over `WEBHOOK_URL` |
| `WEBHOOK_URL` | empty | Generic wake URL |
| `INGRESS_MODE` | `auto` | `auto`, `webhook`, or `poll`. See below |
| `SUBSCRIPTION_TTL_MS` | `3600000` | `ttlMs` sent to `events/subscribe`. Positive integer |
| `POLL_INTERVAL_MS` | `3000` | Delay before the next poll alarm. `0` waits 1000 ms |
| `POLL_MAX_EVENTS` | `50` | Page size for `events/poll` |
| `MAX_SENDS_PER_HOUR` | `60` | Outbound cap |
| `OUTBOX_MAX_ATTEMPTS` | `5` | Attempts before an outbox row is `failed` |
| `WEBHOOK_TIMEOUT_MS` | `15000` | Outbound POST timeout |
| `REAUTH_ALERT_ENABLED` | false | POST `daemon.reauth_required` on HTTP 401 or 403 |
| `RETENTION_DAYS` | `30` | Delete accepted outbox rows, and matching inbox rows, older than this |
| `AUTO_UNREGISTER` | false | Same removal rule as the Node daemon |
| `INCLUDE_SUBAGENT_CHILDREN` | false | Keep subagent children |
| `WHITELIST_ENVIRONMENT_IDS` | empty | Comma list. Empty means registrations only |
| `WHITELIST_THREAD_IDS` | empty | Comma list |
| `WHITELIST_RUN_IDS` | empty | Comma list |
| `WORKFLOW_RUN_IDS` | empty | Optional poll and subscribe filter |
| `AUTO_ENROLL_PROJECT_IDS` | empty | Opt-in. Empty does not enroll every thread |
| `AUTO_ENROLL_TITLE_PREFIXES` | empty | Opt-in title prefixes |
| `AUTO_ENROLL_ENVIRONMENT_IDS` | empty | Opt-in environment ids |
| `WEBHOOK_TARGETS` | empty | JSON object of named targets. See below |
| `WEBHOOK_TARGET_BY_PROJECT` | empty | `projectId=target` pairs, comma-separated |
| `WEBHOOK_TARGET_BY_ENVIRONMENT` | empty | `environmentId=target` pairs |

Auto-enroll uses the same match rules as the Node daemon. The Worker waits 30 seconds between passes. That gap is not an environment variable.

`INGRESS_MODE` must be `auto`, `webhook`, or `poll`. Any other value throws when the Worker reads its config. `auto` and `webhook` select subscribe when both required event types advertise `webhook` and `PUBLIC_BASE_URL` is `https://`. Otherwise they poll. `poll` always polls.

## 2. Secrets

`wrangler secret put` prompts for the value. The commands below do not contain a secret.

```sh
wrangler secret put ADMIN_SECRET
wrangler secret put GROK_BOT_WEBHOOK_SECRET
```

Use `WEBHOOK_SECRET` instead of `GROK_BOT_WEBHOOK_SECRET` when the generic alias is the one you want. If both are set, the Grok name wins.

`ADMIN_SECRET` authorizes `/admin/*` and the bearer form of `/oauth/start`. It is also the HMAC key for `reauthUrl`. If it is empty, those routes return 401.

Named targets use `secretEnv`. An inline `secret` on a target is ignored, and a target whose secret is empty does not send.

```toml
# inside [vars]
WEBHOOK_TARGETS = "{\"alerts\":{\"url\":\"https://hooks.example.invalid/alerts\",\"secretEnv\":\"ALERTS_WEBHOOK_SECRET\"}}"
```

`urlEnv` works the same way for the URL: a non-empty variable wins over `url`. Target names match `^[A-Za-z0-9_-]{1,64}$`.

```sh
wrangler secret put ALERTS_WEBHOOK_SECRET
```

## 3. Deploy

```sh
wrangler deploy
```

Set `PUBLIC_BASE_URL` to the HTTPS origin Wrangler prints for this Worker, then deploy again if the first origin differed from the placeholder.

Your Cloudflare account has to allow a SQLite Durable Object and a cron trigger. This repository cannot check that.

## 4. First-time OAuth

`GET /oauth/start` needs `Authorization: Bearer <ADMIN_SECRET>` or a valid `reauthUrl` token. `PUBLIC_BASE_URL` must start with `https://`. The OAuth client metadata redirect URI is that origin plus `/oauth/callback`, for example `https://wake.example.invalid/oauth/callback`.

`Accept: application/json` returns the authorization URL. Any other accept value responds `302` to that URL.

```sh
curl -sS \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Accept: application/json" \
  "https://wake.example.invalid/oauth/start"
```

```json
{"authorizationUrl":"https://mcp.example.invalid/authorize?..."}
```

Open `authorizationUrl` and approve access. The provider redirects the browser to `/oauth/callback`. A matching OAuth `state` finishes the code exchange, clears `auth_status`, runs one sync tick, and returns HTML `Signed in. You can close this tab.` A bad or missing `state` returns HTML `The sign-in request was rejected.` with status 400. The callback does not take `ADMIN_SECRET`.

A start request that finds an existing session returns HTML `Already signed in. You can close this tab.`

## 5. Admin HTTP API

Every admin route requires `Authorization: Bearer <ADMIN_SECRET>`. A missing or wrong token is `401` `{"error":"unauthorized"}`. Bodies are JSON, at most 64 KiB. The routes do not return the cursor string, the signing secret, webhook URLs, or webhook secrets.

### GET /admin/status

```sh
curl -sS \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  "https://wake.example.invalid/admin/status"
```

```json
{
  "schemaVersion": 1,
  "ingressMode": "auto",
  "activeIngress": "idle",
  "cursors": [{ "eventType": "thread.run_settled", "present": true, "ageMs": 0 }],
  "outbox": { "pending": 0, "sending": 0, "accepted": 0, "failed": 0 },
  "registrations": [],
  "auth": { "status": "unknown", "httpStatus": null, "at": null },
  "subscriptions": []
}
```

`activeIngress` is `idle` until a sync tick, then `webhook` or `poll`. `auth.status` is `ok`, `reauth_required`, or `unknown`. Each subscription row is `eventType`, `id`, `expiresAt`, and `updatedAt`.

### POST /admin/register

`threadId` is required. `environmentId` defaults to `ENVIRONMENT_ID`. Omit `runId` to watch the thread. Omitted routing fields keep the stored values. A present field, including `null`, replaces that value. Register clears a retired-thread mark.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"environmentId":"00000000-0000-4000-8000-000000000000","threadId":"00000000-0000-4000-8000-000000000010","projectId":"00000000-0000-4000-8000-000000000001","webhookTarget":"alerts"}' \
  "https://wake.example.invalid/admin/register"
```

`200` `{"ok":true}`. Missing `threadId` and `environmentId` is `400`. Register does not run a sync tick. After the first register, POST `/admin/sync` or wait for the 40-minute cron.

Optional fields: `runId`, `projectId`, `title`, `link`, `chatId`, `conversationId`, `sessionId`, `replyTo`, `webhookTarget`. `webhookTarget` is a name.

### POST /admin/unregister

Same identity fields. `404` `{"error":"registration not found"}` when the row is absent.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"environmentId":"00000000-0000-4000-8000-000000000000","threadId":"00000000-0000-4000-8000-000000000010"}' \
  "https://wake.example.invalid/admin/unregister"
```

### POST /admin/replay

Re-posts outbox rows in `failed`. The body must be a JSON object. `{}` uses the defaults. `limit` defaults to 20 and must be an integer from 1 to 100. `id` selects one row and must be a positive integer. `dryRun: true` does not POST.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"limit":20,"dryRun":true}' \
  "https://wake.example.invalid/admin/replay"
```

```json
{"items":[{"id":1,"target":"default","action":"dry-run"}],"stoppedForRateLimit":false}
```

`action` is `dry-run`, `accepted`, `failed`, or `unresolved`. `target` is the target name, or `default`. A real replay stops when `MAX_SENDS_PER_HOUR` is already reached and sets `stoppedForRateLimit` to true. It does not print secrets.

### POST /admin/sync

Runs one ingress tick. The body is ignored. The cron calls this route.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  "https://wake.example.invalid/admin/sync"
```

```json
{"ok":true,"ingress":"webhook","auth":"ok"}
```

`ingress` is `webhook`, `poll`, or `skipped`. `auth` is `ok` or `reauth_required`. HTTP 401 or 403 from T3 records reauth, returns this JSON with status 200, and does not throw. Other failures return `500` `{"error":"internal error"}`. A cron tick whose sync response is not OK throws `sync failed status=<code>`.

## 6. Ingress

`INGRESS_MODE=auto` (the default) calls `events/list`. It subscribes when all of these are true:

- `INGRESS_MODE` is `auto` or `webhook`
- `PUBLIC_BASE_URL` starts with `https://`
- both `thread.run_settled` and `thread.needs_input` advertise delivery `webhook`

`pr.watch_wake` is included in that subscribe call when it also advertises `webhook`. The Worker does not call `events/stream`. `events/unsubscribe` is recognized only as a header name. The client does not send it.

Each subscribe uses delivery mode `webhook`, URL `${PUBLIC_BASE_URL}/webhook`, the stored `whsec_` secret, the saved cursor, and `ttlMs` from `SUBSCRIPTION_TTL_MS` (default 60 minutes). The 40-minute cron calls `/admin/sync`, which subscribes again and refreshes that lease. Keep the cron shorter than `SUBSCRIPTION_TTL_MS`. A TTL under 40 minutes can expire between cron runs unless you also call `/admin/sync`.

The inbound secret is generated in the Durable Object (`whsec_` plus 32 random bytes) and sent to T3 as the subscription secret. It is not `ADMIN_SECRET` and it is not the outbound bearer secret.

`POST /webhook` verifies a Standard Webhooks signature: headers `webhook-id`, `webhook-timestamp`, and `webhook-signature` (`v1,<base64>`), HMAC-SHA256 over `<id>.<timestamp>.<raw body>`, tolerance 300 seconds. A bad signature is 401. The raw body limit is 256 KiB (`413`).

A verification body `{"type":"verification","challenge":"..."}` is echoed as `{"challenge":"..."}` with status 200. The echoed JSON must be at most 8 KiB. A larger echo is `400` `{"error":"challenge too large"}`.

When a live subscription row exists for the event name, header `x-mcp-subscription-id` must equal that subscription id.

A subscribe result with `truncated: true` reads each registered thread with `t3_thread_read` and enqueues snapshot wakes. A registration that has never been snapshotted gets the same catch-up on the first subscribe that is not truncated. If `t3_thread_read` is missing, that registration is skipped and ingress continues.

`INGRESS_MODE=poll`, a `PUBLIC_BASE_URL` that is not `https://`, or a server that does not advertise `webhook` for both required types, uses `events/poll` instead. One sync tick polls one page per selected type, then schedules a Durable Object alarm. The delay is `POLL_INTERVAL_MS`, or 1000 ms when that value is `0`. The alarm is armed only while at least one registration exists. The 40-minute cron still calls `/admin/sync`. Webhook ingress does not arm the poll alarm. Outbox retries arm an alarm at the next attempt time in either mode.

`INGRESS_MODE=webhook` uses the same choice as `auto`. It does not fail closed when the server only advertises poll.

## 7. reauthUrl

On HTTP 401 or 403 from T3, the Worker stores `auth_status=reauth_required`. When `REAUTH_ALERT_ENABLED` is true, and the default webhook URL and secret are set, it POSTs one `daemon.reauth_required` body to that default webhook. An accepted POST suppresses the next alert for 24 hours. A failed POST does not. The `hint` is `run npm start -- auth`.

When `PUBLIC_BASE_URL` is `https://` and `ADMIN_SECRET` is non-empty, the body also includes `reauthUrl`:

`https://wake.example.invalid/oauth/start?token=<payload>.<signature>`

`<payload>` is base64url JSON `{"purpose":"reauth","exp":<unix seconds>}`. `<signature>` is base64url HMAC-SHA256 of that payload. The HMAC key is the UTF-8 bytes of `ADMIN_SECRET`. The secret does not appear in the URL, the JSON, or the logs. The token lasts 900 seconds (15 minutes). `GET /oauth/start?token=...` accepts an unexpired token in place of the bearer header. A tampered or expired token is 401.

The Node `run` command can send the same alert. It never adds `reauthUrl`. Field details are in [recipes/generic-webhook.md](../recipes/generic-webhook.md).

## 8. What the tests do not prove

`npm test` exercises the Worker in-process. SQLite calls go through a shim, not a live Durable Object. Nothing in CI deploys this Worker or receives a live T3 outbound webhook. A green test run does not show that your account, route, OAuth app, or firewall accepts the handshake. Verify those after `wrangler deploy`.
