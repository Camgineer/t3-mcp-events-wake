# Cloudflare Workers runtime

## Fastest path (2 minutes, no API Token)

Browser login, then one command. This path does not use a Cloudflare API Token or an Account ID.

1. Log in. Wrangler opens a browser and stores the session. You do not pick token permissions or paste an Account ID.

   ```sh
   npx wrangler login
   ```

2. Deploy. On a terminal, omitted required values are prompted. `--yes` and `-y` never prompt. When `--t3-mcp-url`, `--public-base-url`, and `--environment-id` are already set, optional questions are skipped.

   ```sh
   npm start -- cf-init --deploy
   ```

   To write the config and read it before deploying:

   ```sh
   npm start -- cf-init
   ```

   That writes gitignored `wrangler.local.toml` with mode 0600. The command then prints `npx wrangler login` (already done), `npx wrangler deploy -c wrangler.local.toml`, and `npx wrangler secret put` lines for `ADMIN_SECRET`, `GROK_BOT_WEBHOOK_URL`, and `GROK_BOT_WEBHOOK_SECRET`.

`cf-init` sets `AUTO_ENROLL_ENVIRONMENT_IDS` to the environment id unless you pass `--no-auto-enroll`. A sync tick then enrolls threads in that environment, so a newly launched thread wakes without `POST /admin/register`. The checked-in `wrangler.toml` leaves the variable empty, which enrolls nothing.

`--deploy` runs `wrangler deploy -c wrangler.local.toml`, then pipes `ADMIN_SECRET`, `GROK_BOT_WEBHOOK_URL`, and `GROK_BOT_WEBHOOK_SECRET` to `wrangler secret put` on stdin. It writes `ADMIN_SECRET` to gitignored `.env.cf-local` with mode 0600, POSTs `/admin/ping` with `{}`, and prints the clickable authorization URL returned by `GET /oauth/start`. Open that URL and approve access. A failed ping still prints the URL and the command exits 1. With `--enable-mcp-proxy`, `.env.cf-local` also receives `MCP_PROXY_SECRET` and that secret is piped the same way. The webhook URL and secret are required for `--deploy`. They are prompted on a terminal, and they must be flags when you also pass `--yes`. `--t3-mcp-url`, `--public-base-url`, and `--environment-id` are the other required values. A complete required set skips optional questions. `--public-base-url` must be `https://`. A trailing slash is removed.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

The button imports this repository. You still fill the variables and secrets, then complete `/oauth/start`. It does not run `cf-init` and it does not turn on `AUTO_ENROLL_ENVIRONMENT_IDS` for you.

The sections below are the manual `wrangler.toml` and API Token path. Use them for CI and for a headless machine.

Optional runtime for the wake bridge. The Node CLI, systemd, launchd, and Docker processes stay on `events/poll`. This Worker prefers SEP-3415 `events/subscribe` and falls back to `events/poll`.

Grok Bot MCP still does not expose native MCP Events. This Worker is still the bridge. It does not call a Grok Bot API.

`/mcp` and `/mcp/:target` stay closed until `ENABLE_MCP_PROXY=true`. That optional proxy is [section 8](#8-optional-mcp-proxy-mode-enable_mcp_proxytrue). The default Worker only reads events and POSTs wakes.

`wrangler` is not an npm dependency and there is no `npm` script for it. Run the Wrangler CLI from the repository root so it reads [`wrangler.toml`](../wrangler.toml), or use `npx wrangler`.

The Worker entry is [`src/cf/index.ts`](../src/cf/index.ts). It forwards every request to one Durable Object, `WakeBridgeDO`, named `default`. That object stores OAuth tokens, cursors, registrations, the inbox, the outbox, and the inbound signing secret in SQLite (`new_sqlite_classes`, migration `v1`). `compatibility_date` is `2026-01-15` with `nodejs_compat`. Leave those as they are.

The cron in `wrangler.toml` is `*/40 * * * *`. Each run POSTs `/admin/sync` on that object with `Authorization: Bearer <ADMIN_SECRET>`.

Unit tests in `test/v03.test.ts`, `test/v04.test.ts`, and `test/v05.test.ts` build this object in-process against a SQLite shim. `npm test` does not open a live network connection. The tests do not deploy to Cloudflare and they do not prove that T3 can reach your Worker. After you deploy, call `POST /admin/ping`, finish `GET /oauth/start`, and confirm a signed delivery or a poll tick and one wake on your own account. Smoke-test the proxy on that same deployment only after you turn it on.

## 1. Non-secret variables

This is the manual template. The fastest path above writes gitignored `wrangler.local.toml` and does not edit the tracked file. Edit `[vars]` in `wrangler.toml` when you are deploying from CI or a headless machine. Values are strings. Do not put secrets in this file. The checked-in file uses placeholder hosts and a placeholder UUID. Replace them before you deploy.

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
# Placeholder. `cf-init` sets this to your environment id unless you pass --no-auto-enroll.
AUTO_ENROLL_ENVIRONMENT_IDS = ""
# Optional. "true", "1", or "yes" enables /mcp. Any other value, including "false", leaves those routes at 404.
ENABLE_MCP_PROXY = "false"
# Comma-separated tool names removed from tools/list and rejected on tools/call. Empty denies nothing.
MCP_PROXY_DENY_TOOLS = ""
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
| `AUTO_ENROLL_ENVIRONMENT_IDS` | empty | Opt-in environment ids. Empty enrolls nothing. `cf-init` writes your environment id here unless `--no-auto-enroll` is set |
| `WEBHOOK_TARGETS` | empty | JSON object of named targets. See below |
| `WEBHOOK_TARGET_BY_PROJECT` | empty | `projectId=target` pairs, comma-separated |
| `WEBHOOK_TARGET_BY_ENVIRONMENT` | empty | `environmentId=target` pairs |
| `ENABLE_MCP_PROXY` | false | `1`, `true`, or `yes` exposes `/mcp`. Any other string, including `"false"`, leaves `/mcp` and `/mcp/:target` at 404 |
| `MCP_PROXY_DENY_TOOLS` | empty | Comma-separated tool names. Empty denies nothing. See section 8 |

Auto-enroll uses the same match rules as the Node daemon. The Worker waits 30 seconds between passes. That gap is not an environment variable.

`AUTO_ENROLL_ENVIRONMENT_IDS` is why a `cf-init` deploy wakes a newly launched thread without `POST /admin/register`. `cf-init` writes that variable to the environment id by default. Pass `--no-auto-enroll` to omit it. The tracked `wrangler.toml` keeps the placeholder empty, so a manual deploy enrolls nothing until you set an id. On each sync the Worker calls `t3_thread_list` when any auto-enroll list is non-empty, and it registers a thread only when every non-empty list matches. An environment id matches exactly. The registration has no run id. A thread that is already registered is left as it is. The first sync runs when `/oauth/callback` finishes, when something POSTs `/admin/sync`, or when the 40-minute cron fires.

`INGRESS_MODE` must be `auto`, `webhook`, or `poll`. Any other value throws when the Worker reads its config. `auto` and `webhook` select subscribe when both required event types advertise `webhook` and `PUBLIC_BASE_URL` is `https://`. Otherwise they poll. `poll` always polls.

## 2. Secrets

`wrangler secret put` prompts for the value. The commands below do not contain a secret.

```sh
wrangler secret put ADMIN_SECRET
wrangler secret put GROK_BOT_WEBHOOK_SECRET
wrangler secret put MCP_PROXY_SECRET
```

Use `WEBHOOK_SECRET` instead of `GROK_BOT_WEBHOOK_SECRET` when the generic alias is the one you want. If both are set, the Grok name wins.

`ADMIN_SECRET` authorizes `/admin/*` and the bearer form of `/oauth/start`. It is also the HMAC key for `reauthUrl`. If it is empty, those routes return 401.

`MCP_PROXY_SECRET` is optional. When the proxy is enabled it is the bearer for `/mcp` and `/mcp/:target`. When that secret is unset, the proxy accepts `ADMIN_SECRET` instead. When both are empty, proxy routes fail closed with 401. Prefer a dedicated `MCP_PROXY_SECRET` so a proxy client is not also an admin client. Details are in section 8.

Named targets use `secretEnv`. An inline `secret` on a target is ignored, and a target whose secret is empty does not send.

```toml
# inside [vars]
WEBHOOK_TARGETS = "{\"alerts\":{\"url\":\"https://hooks.example.invalid/alerts\",\"secretEnv\":\"ALERTS_WEBHOOK_SECRET\"}}"
```

`urlEnv` works the same way for the URL: a non-empty variable wins over `url`. Target names match `^[A-Za-z0-9_-]{1,64}$`.

```sh
wrangler secret put ALERTS_WEBHOOK_SECRET
```

## 3. Manual deploy (CI and headless)

Use this path when `npx wrangler login` is not available. Create a Cloudflare API Token for Wrangler. Leave **TTL Start Date** blank. A start time plus a timezone offset can leave the token inactive until that clock catches up. Put the token in `CLOUDFLARE_API_TOKEN`. Set `CLOUDFLARE_ACCOUNT_ID` when the token can see more than one account. Edit the tracked `wrangler.toml` `[vars]`, or pass `-c` with your own config, then set the secrets from [section 2](#2-secrets).

```sh
wrangler deploy
```

Set `PUBLIC_BASE_URL` to the HTTPS origin Wrangler prints for this Worker, then deploy again if the first origin differed from the placeholder.

Your Cloudflare account has to allow a SQLite Durable Object and a cron trigger. This repository cannot check that. The manual template leaves `AUTO_ENROLL_ENVIRONMENT_IDS` empty. Set it to the environment id when new threads should wake without `POST /admin/register`.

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
  "subscriptions": [],
  "mcpProxyEnabled": false
}
```

`activeIngress` is `idle` until a sync tick, then `webhook` or `poll`. `auth.status` is `ok`, `reauth_required`, or `unknown`. Each subscription row is `eventType`, `id`, `expiresAt`, and `updatedAt`. `mcpProxyEnabled` is true only when `ENABLE_MCP_PROXY` is `1`, `true`, or `yes`.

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

### POST /admin/ping

Sends one `daemon.ping` wake. `cf-init --deploy` calls this with a body of `{}` after the secrets are stored. The route requires `Authorization: Bearer <ADMIN_SECRET>`. A missing bearer, a wrong bearer, or an empty `ADMIN_SECRET` is `401` `{"error":"unauthorized"}`.

An empty body, `{}`, a JSON object that omits `target`, and `{"target": null}` use the default webhook. The response `target` is `"default"`. `{"target":"<name>"}` uses that named target.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{}' \
  "https://wake.example.invalid/admin/ping"
```

`200` `{"ok":true,"target":"...","outcome":"accepted"}` when the receiver returns 200 through 299.

`400` `{"error":"invalid json"}` when the body is not a JSON object, including a body larger than 64 KiB. `400` `{"error":"target must be a string"}` when `target` is present and is not a non-empty string or `null`. `400` `{"error":"webhook target unresolved","target":"..."}` when the name is not configured, or when the default URL or secret is empty. `target` in that body is the name, or `"default"`.

`502` `{"ok":false,"target":"...","outcome":"failed"}` when delivery fails or the outbound POST throws. The response never includes the webhook URL or the bearer secret.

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

## 8. Optional MCP Proxy Mode (`ENABLE_MCP_PROXY=true`)

Default is off. `ENABLE_MCP_PROXY` must be `1`, `true`, or `yes`. The checked-in value is `"false"`, and an unset variable is the same. Until that flag is on, `/mcp` and every path under `/mcp/` return `404` `{"error":"not found"}`. The Worker does not check the bearer, look up a target, or contact T3.

This mode is separate from the read-only wake sidecar. The sidecar reads MCP Events and POSTs a wake. The proxy sits on the caller's MCP control path and forwards JSON-RPC to `T3_MCP_URL` with the OAuth access token stored in the Durable Object.

### Endpoints

| Route | Auto-registered `webhookTarget` |
| --- | --- |
| `https://<worker>/mcp` | null. Wakes for that thread use the default webhook URL and secret |
| `https://<worker>/mcp/:target` | the `:target` name. The name must be a key in `WEBHOOK_TARGETS` |

`:target` is one path segment matching `^[A-Za-z0-9_-]{1,64}$`, the same rule as a webhook target name. A suffix that fails that pattern, including an extra slash, is `404` `{"error":"not found"}` before the bearer check, because it is not a proxy route.

`GET`, `POST`, and `DELETE` are forwarded. Any other method is `405` `{"error":"method not allowed"}` with `Allow: GET, POST, DELETE`. The query string on the Worker URL is appended to `T3_MCP_URL`.

### Auth

Send `Authorization: Bearer <MCP_PROXY_SECRET>`. When `MCP_PROXY_SECRET` is unset, the proxy uses `ADMIN_SECRET`. When both are empty, every proxy request fails closed with `401` `{"error":"unauthorized"}` and `WWW-Authenticate: Bearer`, including a request that presents a bearer token.

A missing or wrong token is the same `401`. The check runs before named-target lookup, so an unauthenticated probe of `/mcp/<name>` cannot tell whether that name is configured. After a valid bearer, an unknown name that matches the pattern is `404` `{"error":"not found"}`. A configured name with an empty URL or secret still proxies; delivery of a later wake follows the usual unresolved-target rule and does not send.

The proxy drops inbound `Authorization` and `Cookie`, and the other hop-by-hop request headers, then sets `Authorization: Bearer` to the stored T3 OAuth access token. The caller token is not sent upstream. The response drops `Set-Cookie` and those hop-by-hop headers. A decoded JSON or rewritten `tools/list` body also drops `Content-Encoding`. A rewritten body drops `ETag`.

When the Durable Object has no stored access token, the proxy returns `503` `{"error":"upstream_unauthorized","hint":"complete /oauth/start first"}`. That response is sent before any upstream call. Finish [section 4](#4-first-time-oauth) first.

An upstream HTTP `401` or `403` is not forwarded. The Worker cancels that body, records `auth_status=reauth_required` with that status, and returns `502` `{"error":"upstream_reauth_required"}`. The response has no `WWW-Authenticate` header and no upstream body. Recording uses the same path as any other T3 `401` or `403`: when `REAUTH_ALERT_ENABLED` is true and the default webhook URL and secret are set, it POSTs one `daemon.reauth_required` wake. An accepted POST suppresses the next alert for 24 hours. A failed POST does not. With the flag left at its default, status is recorded and no alert is sent. A thrown upstream fetch returns `502` `{"error":"upstream_unavailable"}` and does not record reauth.

Checks run in this order: proxy enabled, bearer, target name, method, stored OAuth token, deny list, then upstream.

### Auto-registration

A successful `POST` `tools/call` for `t3_thread_launch` or `t3_thread_send` can register the thread. Other methods and other tools are forwarded only.

Auto-registration reads both `application/json` and `text/event-stream`. When the upstream response for that watched call is `text/event-stream`, the proxy calls `tee()` and returns one branch to the caller immediately. The other branch is inspected in `waitUntil`. The caller is not buffered on that path. Inspection stops after the first SSE `data:` payload that registers. An `application/json` response is read in full, then parsed.

A result with `isError: true` is skipped. So is a body that does not contain a thread id and an environment id. The thread id comes from `structuredContent`, from JSON embedded in `content[].text`, or from the call arguments. The environment id uses those same places and then falls back to `ENVIRONMENT_ID`. Parse failures are logged as `mcp proxy auto-register skipped` and are not returned to the caller.

A registration that is stored is thread-scoped: `runId` is null, so a later `t3_thread_send` on that thread and a `pr.watch_wake` for it still match. The upsert keeps a stored project id, title, link, or webhook target when the new call omits that field. `:target` sets `webhookTarget` to that name. `/mcp` leaves a stored target as it is. The write clears `retired_thread` for that environment id and thread id, the same clear that `POST /admin/register` performs.

The Worker then arms a Durable Object alarm 500 ms out only when no registration exists yet for that environment and thread, or the thread-scoped (`runId` null) webhook target changed, and one of these is already true: a stored subscription is still live, or the thread is new and `active_ingress` is `poll`. The alarm runs the same sync tick as `/admin/sync`. While webhook ingress is selected, that tick calls `events/subscribe` again and refreshes the live lease. While poll ingress is selected, it runs a poll pass. `POST /admin/register` does not arm this 500 ms alarm. A registration that does not meet the alarm rule waits for the 40-minute cron or for `POST /admin/sync`.

### Policy filtering

`MCP_PROXY_DENY_TOOLS` is a comma-separated list. Names are trimmed and empty pieces are dropped. An empty value denies nothing.

On `tools/list`, each denied name is removed from `result.tools` before the response is returned. That rewrite covers `application/json` and `text/event-stream`. The event-stream filter reads the whole upstream body, rewrites each `data:` JSON payload, and leaves other SSE lines in place. It does not use `tee()`.

On `tools/call`, a denied name is rejected before the Worker contacts T3. The HTTP status is `200`. The body is a JSON-RPC error:

```json
{"jsonrpc":"2.0","id":0,"error":{"code":-32003,"message":"tool disabled by proxy policy"}}
```

`id` is the caller id, or `null` when the request has none. A JSON-RPC batch that contains any denied `tools/call` is rejected the same way, as one array, and is not forwarded. Every call in that batch whose id is not null receives `-32003`, including calls that named an allowed tool. The deny check runs only after auth, target lookup, the method check, and the stored-token check. A request with no stored OAuth token is `503` even when the tool is denied.

### Security tradeoffs and operational caveats

The default sidecar stays read-only. It watches events and POSTs a wake. Callers that launch or reply keep their own T3 MCP session. Grok Bot recipes under `recipes/` are still the place that merges or sends follow-up work, and only after a person pastes a recipe and grants that connector the tools.

Proxy mode puts this Worker in the control path. A client that holds the proxy bearer can call the tools the stored T3 OAuth token can call, minus `MCP_PROXY_DENY_TOOLS`. Set a dedicated `MCP_PROXY_SECRET`. Falling back to `ADMIN_SECRET` means that same bearer also authorizes `/admin/*` and can mint `reauthUrl`. Set `MCP_PROXY_DENY_TOOLS` to the exact `tools/list` names of write and merge tools you want this client blocked from. Names must match the tool name, not a description.

Long-running SSE calls such as `t3_thread_wait` stay subject to Cloudflare Workers streaming and idle limits. Prefer the async wake path for a long run. The proxy does not extend those platform limits and does not replace the sidecar.

`npm test` covers this Worker and this proxy in-process: `test/v03.test.ts` for the runtime, `test/v04.test.ts` for the proxy. SQLite calls go through a shim, not a live Durable Object. Nothing in CI deploys the Worker or completes real T3 OAuth. Smoke-test a live Cloudflare deployment with a real T3 OAuth handshake after `wrangler deploy` before you point a client at `/mcp`.

## 9. What the tests do not prove

`npm test` exercises the Worker in-process. SQLite calls go through a shim, not a live Durable Object. Nothing in CI deploys this Worker or receives a live T3 outbound webhook. A green test run does not show that your account, route, OAuth app, or firewall accepts the handshake. Verify those after `wrangler deploy`. The proxy checks in section 8 have the same limit: `test/v04.test.ts` is not a live `/mcp` call.
