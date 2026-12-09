# Cloudflare Workers runtime

<a id="fastest-path"></a>

## Fastest path: 60-second browser `/setup` (zero terminal, zero secrets)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

> Tip: GitHub strips `target="_blank"` from Markdown links. Hold **Cmd** (macOS) or **Ctrl** (Windows/Linux) — or middle-click — to open Deploy to Cloudflare in a new tab while keeping this guide open.

Click **Deploy to Cloudflare**. Leave every env var and every secret on that form untouched, then click Deploy. Open `https://<your-worker>.workers.dev`. `GET /` is `302` to `/setup`. On the first visit, create a setup password on the page. This path does not install Node, does not run Wrangler, and does not ask for a Cloudflare API Token, `ADMIN_SECRET`, `PUBLIC_BASE_URL`, or an environment UUID.

The button imports this repository. It does not run `cf-init`. Leave the placeholder `[vars]` in [`wrangler.toml`](../wrangler.toml) as they are. That file sets `workers_dev = true` and `preview_urls = false`, so the workers.dev hostname stays on, version preview URLs stay off, and `wrangler deploy` does not warn or fail on a PR preview migration. [`deploy/node.env.example`](node.env.example) stays under `deploy/` and is not copied to the repository root, so Deploy to Cloudflare has zero required prompts. `/setup` stores overrides in the Durable Object, and auto-discovery fills `PUBLIC_BASE_URL`, `ENVIRONMENT_ID`, and the machine label. With **Watch all threads** left on, the discovered environment is enrolled without writing `AUTO_ENROLL_ENVIRONMENT_IDS`.

1. **Deploy.** On the Cloudflare form, change nothing. Do not set `ADMIN_SECRET` or any other secret.
2. **Open `/setup` and create a password.** The first visit posts `POST /setup/api/bootstrap`. The page then shows the three-step card. When the optional `SETUP_CLAIM_CODE` variable is set, that first create also needs the claim code, and a wrong code is `401`. A later visit posts `POST /setup/api/login` with the same password. Five consecutive failures lock that route before PBKDF2: the wait starts at 60 seconds and doubles up to 900 seconds, and the response is HTTP `429` with `Retry-After` and `Cache-Control: no-store`. The session lasts 12 hours. The page follows the browser language and offers a **中文 / EN** toggle.
3. **Step 1. Connect T3 Code.** Paste the T3 MCP URL (`https`, no username or password). A path of `/` is rewritten to `/mcp`. **Watch all threads** starts checked. Click **Save & Connect T3** and approve the T3 consent screen. The tab returns to `/setup?oauth=ok`.
4. **Step 2. Connect notification channel.** Pick one of six presets: `ntfy`, `discord`, `slack`, `feishu`, `telegram`, or `bearer`. Click **Save & Send Test Wake**. The card reports whether the test wake was accepted. Named extra channels, up to 16, are saved on the same page with `POST /setup/api/channels`. Each extra channel may set `projectIds` (exact match, for example `proj-alpha`) and `titlePrefixes` (case-insensitive prefix, for example `[bot-alpha]`) so a wake can route there without binding every thread. Fan-out posts a default-channel wake to each configured extra channel saved with `fanOut: true`. A name saved there is also the `/mcp/<name>` route, with no edit to `WEBHOOK_TARGETS`. `POST /setup/api/channels/delete` removes one extra channel. ntfy, Discord, Slack, Feishu, and Telegram receive a best-effort human-readable title built from the thread title. Bearer still receives the wake JSON. A bot may also pre-register a Bearer or Telegram channel without the secret. That card shows **Needs secret / 待补密钥** until **Save & Test / 保存并测试** stores the one secret field. A pending card is not used for fan-out or for project and title routing.
5. **Step 3. Optional `/mcp` proxy.** The card is collapsed until you open it, or until the proxy is already enabled. Turn on **Enable /mcp proxy**. The proxy is an MCP OAuth 2.1 server: add `https://<worker>.<subdomain>.workers.dev/mcp` in the bot and click **Connect**. The browser opens the Worker's consent page. No `Authorization` header is involved. The card also shows a static bearer, once, for scripts and CLIs. **Rotate** replaces only that static bearer. Recommend denying `pull_request_merge` and `t3_project_delete`. Leave `pull_request_create` off the deny list when bots should open pull requests. Other names can be typed. Click **Save proxy**.
6. **Consent-page wake setup.** The consent page has an optional section, **Where should this bot's wakes go?** The person picks a kind (`bearer`, `ntfy`, `discord`, `slack`, `feishu`, or `telegram`), pastes the URL and, when the kind needs one, the secret or chat id, and may tick **Send a test wake**. Blank means access only. Approving saves a channel owned by that OAuth client (`ownerClientId`), named from the client's `client_name`, with `fanOut` off. The secret stays on the Worker and is not returned to the bot. Threads that client launches over `/mcp` route to that channel automatically, with no `t3_wake_bind_thread` call. This is the path to use for Grok Bot, whose Secret sandbox stops a bot from passing its Routine's Bearer into an MCP tool argument. `/mcp/<name>` stays for scripts that use the static bearer.
7. **Bots view.** `/setup` lists each connected OAuth client as a bot with its wake method, last wake, pending count, and **Send test**. It has copy controls for the **Environment ID** and the **Bot MCP URL**. When the default channel is already configured and a bot owns no channel, **Use the default channel for this Bot** copies that channel onto the bot (`POST /setup/api/bots/adopt-default`). The copy is a snapshot: changing the default channel later does not update it. No URL or secret is typed. **Revoke access** (`POST /setup/api/oauth/revoke`) revokes that client's access and refresh tokens only. The client stays listed and its channel is kept, so the bot can connect again. **Delete bot** (`POST /setup/api/bots/delete`) revokes the tokens, removes the client, and removes every channel it owns. Neither action rotates the static bearer.
8. **Recent events.** The same page lists the last 10 wakes and each delivery status. **Retry** on a failed row calls `POST /setup/api/events/retry`, which re-queues that outbox row and drains it.
9. **Controls.** **Pause** and **Resume** call `POST /setup/api/prefs` with `{ "muted": boolean }`. **Change password** calls `POST /setup/api/password`. It invalidates older setup sessions, revokes every MCP OAuth grant (bots must connect again), and rotates the static proxy bearer when one exists. **Sync Now** calls `POST /setup/api/sync`.

`ADMIN_SECRET` is optional. Set it in Cloudflare Settings only to sign in after a forgotten setup password, or when a CLI client calls `/admin/*` or you run `cf-init`. It is not accepted as an `/mcp` proxy bearer. The browser path does not need it. After the setup password exists, the 25-minute cron still syncs when `ADMIN_SECRET` is empty. A public `/admin/*` call does not.

Headers, status codes, channel kinds, and discovery rules are in [Browser `/setup`](#browser-setup). A shareable Grok Bot wrapper for this wizard is [recipes/grok-bot-companion-template.md](../recipes/grok-bot-companion-template.md).

<a id="cli-path"></a>

## CLI path (`npx wrangler login`, then `cf-init --deploy`)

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

`cf-init` sets `AUTO_ENROLL_ENVIRONMENT_IDS` to the environment id unless you pass `--no-auto-enroll`. A sync tick then enrolls threads in that environment, so a newly launched thread wakes without `POST /admin/register`. The checked-in `wrangler.toml` leaves the variable empty. A deploy that never opens `/setup` and never receives a `cf-init` enroll list enrolls nothing.

`--deploy` runs `wrangler deploy -c wrangler.local.toml`, then pipes `ADMIN_SECRET`, `GROK_BOT_WEBHOOK_URL`, and `GROK_BOT_WEBHOOK_SECRET` to `wrangler secret put` on stdin. It writes `ADMIN_SECRET` to gitignored `.env.cf-local` with mode 0600, POSTs `/admin/ping` with `{}`, and prints the clickable authorization URL returned by `GET /oauth/start`. Open that URL and approve access. A failed ping still prints the URL and the command exits 1. With `--enable-mcp-proxy`, `.env.cf-local` also receives `MCP_PROXY_SECRET` and that secret is piped the same way. The webhook URL and secret are required for `--deploy`. They are prompted on a terminal, and they must be flags when you also pass `--yes`. `--t3-mcp-url`, `--public-base-url`, and `--environment-id` are the other required values. A complete required set skips optional questions. `--public-base-url` must be `https://`. A trailing slash is removed.

## Manual API Token (CI and headless)

Use [section 3](#3-manual-deploy-ci-and-headless) when `npx wrangler login` is not available. Edit `[vars]` or pass `-c` with your own config, set the secrets from [section 2](#2-secrets), and deploy with `wrangler deploy`. Set `PUBLIC_BASE_URL` yourself on that path. The browser wizard is what records it for the button deploy.

Optional runtime for the wake bridge. The Node CLI, systemd, launchd, and Docker processes stay on `events/poll`. This Worker prefers SEP-3415 `events/subscribe` and falls back to `events/poll`.

Grok Bot MCP still does not expose native MCP Events. This Worker is still the bridge. It does not call a Grok Bot API.

`/mcp` and `/mcp/:target` stay closed until `ENABLE_MCP_PROXY=true`. That optional proxy is [section 8](#8-optional-mcp-proxy-mode-enable_mcp_proxytrue). The default Worker only reads events and POSTs wakes.

`wrangler` is not an npm dependency and there is no `npm` script for it. Run the Wrangler CLI from the repository root so it reads [`wrangler.toml`](../wrangler.toml), or use `npx wrangler`.

The Worker entry is [`src/cf/index.ts`](../src/cf/index.ts). It forwards every request to one Durable Object, `WakeBridgeDO`, named `default`. That object stores OAuth tokens, cursors, registrations, the inbox, the outbox, and the inbound signing secret in SQLite (`new_sqlite_classes`, migration `v1`). `compatibility_date` is `2026-01-15` with `nodejs_compat`. Leave those as they are.

The cron in `wrangler.toml` is `*/25 * * * *` (every 25 minutes). Two of those ticks fit inside the 60-minute subscription TTL, so one missed run still renews the lease before it expires. The same file sets `workers_dev = true` and `preview_urls = false`. Each cron run calls the Durable Object directly at `https://wake-bridge.internal/admin/sync`. The public Worker `fetch` handler returns `404` `{"error":"not found"}` for every hostname that ends in `.internal`, including `wake-bridge.internal` and a name such as `evil.example.internal`, and it does not forward those requests. When `ADMIN_SECRET` is set, the cron request carries `Authorization: Bearer <ADMIN_SECRET>`. When `ADMIN_SECRET` is empty and a setup password is already stored, that internal call runs the sync tick without the bearer and can return `200`. Before the password exists, the same cron fails closed. A public `POST /admin/sync` with no bearer stays `401`.

After you deploy, open `/setup` (or call `POST /admin/ping` and finish `GET /oauth/start`) and confirm a signed delivery or a poll tick and one wake on your own account. Section 9 lists what the automated tests do not prove.

<a id="browser-setup"></a>

## Browser `/setup`

`/setup` is a same-origin page served by `WakeBridgeDO`. The script creates nodes with `textContent` and `createTextNode`. It does not assign `innerHTML`. The HTML does not include `ADMIN_SECRET`.

### Routes and security

| Route | Behavior |
| --- | --- |
| `GET /` | `302` with `Location: /setup` |
| `GET /healthz` | `200` `{"ok":true}`. Public, before any auth check. The body is only that object. Headers are `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. The route does not read Durable Object state and does not return config or secrets. Any other method is `404` `{"error":"not found"}` |
| `GET /setup` | `200` `text/html; charset=utf-8`. Headers below. Signed-in or not, the document is the same shell. `data-setup-mode` is `bootstrap` until a setup password or `ADMIN_SECRET` exists, then `login`. `data-admin-configured` is `true` only when `ADMIN_SECRET` is non-empty |
| `POST /setup/api/bootstrap` | First-run password lock. When `SETUP_CLAIM_CODE` is set the body must also carry the matching `claimCode`, or the route is `401`. Success sets the session cookie. A repeat is `409` |
| `POST /setup/api/login` | Checks `{ "secret" }` against `ADMIN_SECRET` when that secret is set, then against the stored setup password. Five consecutive failures return `429` before PBKDF2. A correct `ADMIN_SECRET` signs in even during that wait. Success sets the session cookie |
| `POST /setup/api/logout` | Clears the cookie. A session is not required |
| `GET /setup/api/state` | Session or `Authorization: Bearer <ADMIN_SECRET>`. The JSON has no webhook URL, webhook bearer, proxy bearer, password hash, or session key. It includes `recentEvents`, `lastSyncAt`, and a safe `lastSyncError` |
| `POST /setup/api/t3` | Saves the T3 MCP URL and the watch-all flag. A path of `/` becomes `/mcp`. Returns `oauthStartUrl` |
| `POST /setup/api/webhook` | Saves one of the six channel kinds. `test: true` also sends a test wake |
| `POST /setup/api/channels` | Session required. Saves one named extra channel, up to 16, for fan-out, `/mcp/:target`, and optional `projectIds` / `titlePrefixes` routing. Does not edit `WEBHOOK_TARGETS` |
| `POST /setup/api/channels/delete` | Session required. Removes one extra channel saved by `POST /setup/api/channels` |
| `POST /setup/api/oauth/revoke` | Session required. Revokes the access and refresh tokens of one connected MCP OAuth client. The client and its channels stay. Does not rotate `MCP_PROXY_SECRET` |
| `POST /setup/api/bots/delete` | Session required. Body `{ "clientId" }`. Revokes that client's tokens, deletes the client, and deletes every extra channel it owns. `404` when the client is unknown |
| `POST /setup/api/bots/adopt-default` | Session required. Body `{ "clientId", "test"? }`. Copies the effective default channel (env or setup override, the same value delivery uses) into one extra channel owned by that OAuth client, with `fanOut: false`. `404` when the client is unknown, `409` when that client already owns a channel, `400` when the default channel is not configured or the 16-channel cap is full. The copy is a snapshot: changing the default channel later does not update it. Success is `{ "ok": true, "name", "ping"? }`. `test` defaults to true. The response never includes the webhook URL or secret |
| `POST /setup/api/prefs` | Session required. Body `{ "muted": boolean }`. `true` pauses notification delivery. `false` resumes it |
| `POST /setup/api/password` | Session required. Replaces the setup password, invalidates older setup sessions, revokes every MCP OAuth grant, and rotates the static proxy bearer when one exists |
| `POST /setup/api/events/retry` | Session required. Re-queues one failed Recent Events outbox row and drains it |
| `POST /setup/api/proxy` | Saves the proxy switch and deny list. Returns a new bearer once when it generates or rotates one |
| `POST /setup/api/sync` | Session required. Runs one sync tick (**Sync Now**). Records `lastSyncAt` and a safe `lastSyncError` |

Any other method or path under `/setup/api` is `404` `{"error":"not found"}`.

`GET /setup` sets:

- `Content-Security-Policy: default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
- `X-Content-Type-Options: nosniff`
- `Cache-Control: no-store`
- `Referrer-Policy: no-referrer`

Handler responses from `/setup/api/*`, including `200`, `400`, `401`, `404`, `409`, and `429`, set `Cache-Control: no-store`. The early `415` and `403` checks return before that header is added, so those two responses do not set `Cache-Control`.

Each `POST` to `/setup/api/bootstrap`, `/setup/api/login`, `/setup/api/logout`, `/setup/api/t3`, `/setup/api/webhook`, `/setup/api/channels`, `/setup/api/channels/delete`, `/setup/api/prefs`, `/setup/api/password`, `/setup/api/events/retry`, `/setup/api/proxy`, `/setup/api/sync`, `/setup/api/oauth/revoke`, `/setup/api/bots/delete`, and `/setup/api/bots/adopt-default` requires `Content-Type` to start with `application/json` (trimmed, compared case-insensitively). Anything else is `415` `{"error":"content type"}`. When the `Origin` header is present it must equal the origin of the request URL. A mismatch is `403` `{"error":"origin mismatch"}`. An absent `Origin` is allowed. JSON bodies are objects of at most 64 KiB. A larger body, invalid JSON, or a non-object is `400` `{"error":"invalid json"}`.

`POST /setup/api/bootstrap` is the first-run lock. The body is `{ "password" }`. The password must be 8 to 256 characters and must not be only whitespace. Any other password is `400` `{"error":"password must be at least 8 characters"}`. The Worker hashes it with Web Crypto PBKDF2-SHA256: a 16-byte random salt, 100,000 iterations, and 256 derived bits. The stored form is `pbkdf2_sha256$100000$<salt hex>$<hash hex>` in SQLite meta `setup:password_hash`. The same transaction writes a random 32-byte hex key to `setup:session_key`. When `SETUP_CLAIM_CODE` is non-empty, the body must include a `claimCode` that matches it (constant-time compare). A missing or wrong code is `401` `{"error":"invalid claim code"}` and nothing is stored, so a stranger who finds a fresh Worker URL cannot claim it. If a password hash is already stored, or `ADMIN_SECRET` is already set, the route returns `409` `{"error":"already initialized"}` and sets no cookie. Two overlapping creates: one commit wins, the other gets that `409`. Success is `200` `{"ok":true}` and the session cookie below. The page asks the operator to type the password twice. That check stays in the browser. The request body contains the password once.

`POST /setup/api/login` is `401` `{"error":"unauthorized"}` when setup is not initialized yet. Before it hashes a password, it checks the lockout window. Five consecutive failures start an exponential backoff of 60 seconds, then 120, 240, 480, and 900 seconds. Further failures stay at 900 seconds. While that window is open the route returns `429` and does not run PBKDF2. `ADMIN_SECRET` is compared first and is the recovery path: a correct `ADMIN_SECRET` signs in even while a lock is open, and a successful sign-in clears the lock. A wrong `ADMIN_SECRET` counts like any other wrong password:

```json
{"error":"too many failed attempts","retryAfterSec":60}
```

`retryAfterSec` is the remaining whole seconds, at least 1. The response sets `Retry-After` to that same number and `Cache-Control: no-store`. It sets no cookie. The first four failures in a row stay `401` `{"error":"unauthorized"}`. A correct setup password presented during the window is still `429`. A successful sign-in clears the failure count and the lock.

The route accepts either secret. When `ADMIN_SECRET` is non-empty, the presented value and `ADMIN_SECRET` are hashed with SHA-256 and compared in constant time first. If that does not match, the Worker applies the lock window above and checks the presented value against the stored PBKDF2 hash. A miss is `401` and sets no cookie. `ADMIN_SECRET` is the forgot-password override: it signs the operator in without replacing the stored password hash. Success is `200` `{"ok":true}` and:

```http
Set-Cookie: t3_wake_session=<payload>.<signature>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200
```

`<payload>` is base64url JSON `{"purpose":"setup_session","exp":<unix seconds>,"epoch":<integer>}`. `<signature>` is base64url HMAC-SHA256 of that payload. The HMAC key is not a raw secret. It is derived as hex HMAC-SHA256 of a base secret with the purpose string `setup_session`. The base secret is the random SQLite `setup:session_key` written at bootstrap. Only when no setup password is stored does `ADMIN_SECRET` act as the base secret. The `epoch` must equal the Worker's current session epoch. Logout and **Change password** bump that epoch, so every older cookie stops working even before it expires. A cookie minted under another base secret has to be created again by signing in. The raw password is not a cookie field. The cookie lasts 12 hours (43200 seconds). Logout is `200` `{"ok":true}` with the same cookie attributes and `Max-Age=0`.

The page language starts from the browser. `navigator.language` that starts with `zh` selects 简体中文. Any other language selects English. A stored `wake-setup-lang` of `zh` or `en` wins over the browser. The **中文 / EN** button toggles the language and writes that key.

`GET /setup/api/state` is `401` `{"error":"unauthorized"}` without a valid `t3_wake_session` cookie or `Authorization: Bearer <ADMIN_SECRET>`. `200` returns `authenticated`, `t3McpUrl`, `publicBaseUrl`, `environmentId`, `environmentLabel`, `autoEnrollAll`, `webhookConfigured`, `webhookKind`, `webhookChatIdSet`, `webhookSecretSet`, `mcpProxyEnabled`, `mcpProxySecretSet`, `mcpProxyDenyTools`, `activeIngress`, `auth`, `subscriptions` (`eventType`, `id`, `expiresAt`, `updatedAt`), `outbox`, `registrationCount`, `recentEvents`, `muted`, `extraChannels`, `oauthClients`, `bots` (per bot: `name`, `ownerClientId`, `configured`, `needsSecret`, `host`, `pendingWakes`, `lastWakeAt`, `lastDeliveryStatus`), `lastSyncAt`, and `lastSyncError`. It omits `webhookUrl`, `webhookSecret`, the proxy bearer, the password hash, and `setup:session_key`.

`lastSyncAt` is the ISO-8601 time of the last sync tick, or `null` before the first tick. `lastSyncError` is `null` after a successful tick. A T3 HTTP 401 or 403 stores `reauth_required`. Any other thrown failure stores `sync_failed`. Any other stored string, including exception text, a secret, or a URL, is returned as `null`. `GET /admin/status` returns the same two fields. `POST /setup/api/sync` (**Sync Now**) runs one ingress tick and writes them. So does `POST /admin/sync` and the 25-minute cron.

`recentEvents` is the last 10 outbox rows, newest id first. Each item is `id`, `eventType`, `status`, `attempts`, `target`, `createdAt`, `updatedAt`, `title`, `link`, `noticeClass`, and `outcome`. `link` is present only for an `https` URL with no userinfo. The panel title is **Recent events**. An empty list says there are no events yet. `accepted` and `failed` are the delivery statuses the card highlights. **Refresh** calls `GET /setup/api/state` again. **Retry** on a `failed` row calls `POST /setup/api/events/retry` with that outbox `id`. The Worker re-queues the row and drains it on that request. The call does not create a new event id. The list and the retry response do not include a webhook URL or a bearer.

`POST /setup/api/t3` is `401` without a session. `t3McpUrl` must be `https` with an empty username and password, or the status is `400` `{"error":"t3McpUrl must be https"}`. A path of `/` is rewritten to `/mcp` before the value is stored (`https://mcp.example.invalid/` becomes `https://mcp.example.invalid/mcp`). A path that is already set, including `/mcp` or `/t3`, is kept. When the stored URL differs from the trimmed input, the JSON also includes `t3McpUrl`. `autoEnrollAll` must be a boolean when it is present (`400` otherwise). `environmentId`, when present and not null or `""`, must be a UUID. Success is `200` `{"ok":true,"oauthStartUrl":"/oauth/start"}`. The page then navigates to `/oauth/start`. A checked **Watch all threads** box stores auto-enroll as on. An unchecked box stores it off.

`POST /setup/api/webhook` is `401` without a session. `kind`, when present, must be one of `bearer`, `ntfy`, `discord`, `slack`, `feishu`, or `telegram`. Anything else is `400` `{"error":"invalid kind"}`. An omitted `kind` keeps the saved kind, or `bearer` when none is saved. Without `test: true` the body is `200` `{"ok":true}`. With `test: true` the Worker sends one test wake to the saved channel and returns `200` `{"ok":true,"ping":{"outcome":"accepted"}}` or `200` `{"ok":true,"ping":{"outcome":"failed"}}`. A failed ping stays `200`. The response and the logs omit the webhook URL and the bearer. **Save & Send Test Wake** always sends `test: true`.

### Channel kinds and input fixing

| `kind` | What the card collects | What a delivery sends |
| --- | --- | --- |
| `ntfy` | A bare topic or an `https` topic URL. A token is optional | `POST` text to that URL. A token, when saved, is `Authorization: Bearer <token>` |
| `discord` | One Webhook URL. No secret | JSON `{"content":"..."}` |
| `slack` | One Incoming Webhook URL. No secret | JSON `{"text":"..."}` |
| `feishu` | One custom-bot Webhook URL. No secret | JSON `{"msg_type":"text","content":{"text":"..."}}` |
| `telegram` | Bot token and chat ID. No URL | `POST` JSON to `https://api.telegram.org/bot<token>/sendMessage` |
| `bearer` | Webhook URL and Bearer secret | The wake JSON with `Authorization: Bearer <secret>`, same contract as the Node runtime |

A bare ntfy topic that matches `^[A-Za-z0-9_-]{1,64}$` is stored as `https://ntfy.sh/<topic>`. Any other ntfy value must be `https` with no username or password. Discord, Slack, Feishu/Lark, and the Bearer URL use that same `https` rule. A secret field is trimmed, and one leading `Bearer ` prefix is removed before it is stored. That strip applies to the Bearer secret, an optional ntfy token, and a Telegram bot token.

Switching kind does not reuse the previous channel. A change to `discord`, `slack`, `feishu`, or `ntfy` without a new URL is `400`, and the old Bearer URL is not posted. A change to `telegram` without a new bot token is `400`, and the old Bearer secret is not used as the token. After a successful switch away from `bearer`, the saved channel secret is only the value just submitted. An ntfy save with no token stores an empty secret. Delivery for a non-`bearer` kind reads that saved secret and saved URL. It does not read `env.GROK_BOT_WEBHOOK_SECRET` or `WEBHOOK_SECRET`. Those env secrets stay on the `bearer` kind, which still uses the effective webhook URL and secret. A named `WEBHOOK_TARGETS` entry is a separate path and is not this default channel. `POST /setup/api/channels` stores up to 16 more named channels in the Durable Object. Those names are not written into `WEBHOOK_TARGETS`.

ntfy, Discord, Slack, Feishu, and Telegram do not receive the raw wake JSON. The Worker builds a short human-readable title and text from the event. A non-empty thread title on the registration is used. An empty title falls back to `Thread`. That step is best-effort: a missing title does not drop the wake. Titles are collapsed to a single line and cut at 140 characters. ntfy sends the text as `text/plain` with a `Title` header. Discord, Slack, and Feishu send the text in their usual JSON body. Telegram sends it to `sendMessage`. Bearer still posts the wake JSON. A default-channel delivery also posts that same wake to each extra channel whose `fanOut` flag is true.

### Extra channels, pause, password, retry, and sync

These routes need a valid `t3_wake_session` cookie or `Authorization: Bearer <ADMIN_SECRET>`. A missing session is `401` `{"error":"unauthorized"}`. They use the same JSON and `Origin` checks as the other `/setup/api` posts.

`POST /setup/api/channels` saves one named extra channel. The name matches `^[A-Za-z0-9._-]{1,64}$`. At most 16 extra channels are stored. The default Step 2 channel does not count toward that 16. Each saved name is a valid `/mcp/:target`. Fan-out includes it only when `fanOut` is true. The operator does not edit `WEBHOOK_TARGETS` for that name. `POST /setup/api/channels/delete` removes one of those names.

`projectIds` and `titlePrefixes` are optional on that same post and on `t3_wake_register_channel`. Each value is a string array, or one string split on commas and newlines. At most 16 entries, and each entry is at most 128 characters. Empty pieces are dropped. Duplicates are dropped. An omitted field keeps the stored list. `projectIds` matches the wake project id exactly after trim (for example `proj-alpha`). `titlePrefixes` matches the start of the thread title and ignores case (for example `[bot-alpha]`). The first configured extra channel in list order wins. A project id wins over a title prefix.

A wake chooses a target in this order and then stops:

1. An explicit thread binding. `webhookTarget` comes from `/mcp/:target`, from `t3_wake_bind_thread`, from `POST /admin/register`, or, for a thread an OAuth client launches or sends to over `/mcp`, from the channel that client owns. That last case needs no explicit bind. A thread already bound to another target keeps it.
2. Extra-channel `projectIds` (exact), then extra-channel `titlePrefixes` (case-insensitive).
3. `WEBHOOK_TARGET_BY_PROJECT`, then `WEBHOOK_TARGET_BY_ENVIRONMENT`.
4. The default Step 2 channel. Extra channels with `fanOut: true` that are configured also receive that wake. A pending channel (`configured: false`), including a secret-less pre-registration whose secret is not saved yet, is skipped by this fan-out and by the project id and title prefix match above. A named target does not fan out.

`POST /setup/api/oauth/revoke` needs the same session. It revokes the access and refresh tokens of one OAuth client shown under Step 3 **Connected OAuth clients** or in the Bots view. The client and its channels stay listed, so the bot can connect again. `POST /setup/api/bots/delete` goes further: it also deletes the client and every channel that client owns. Rotating the static proxy bearer calls neither route.

`POST /setup/api/prefs` takes `{ "muted": boolean }`. `muted: true` pauses notification delivery. `muted: false` resumes it. A non-boolean `muted` is `400`.

`POST /setup/api/password` replaces the setup password. The new password uses the same 8 to 256 character rule as bootstrap, including rejection of a whitespace-only password, and is hashed with the same PBKDF2-SHA256 parameters. Success invalidates setup sessions minted before this call (new session key and a bumped epoch), revokes every MCP OAuth grant, and rotates the static proxy bearer when a dedicated one exists. A rotated bearer is returned once as `generatedSecret`. The response sets a new `t3_wake_session` cookie. `ADMIN_SECRET` is unchanged. It remains the forgot-password override. Bots must click **Connect** again.

`POST /setup/api/events/retry` names one failed outbox `id` from Recent Events. The Worker re-queues that row and drains it. It does not mint a new event id and does not return a webhook URL or a bearer.

`POST /setup/api/sync` runs one ingress tick, the same work as `POST /admin/sync`. The page button is **Sync Now**. The tick records `lastSyncAt` and the safe `lastSyncError` described under `GET /setup/api/state`.

`POST /setup/api/proxy` is `401` without a session. `enableMcpProxy` must be a boolean. `denyTools`, when present, must be an array of strings. Names are trimmed, empties dropped, and duplicates removed. `rotateSecret`, when present, must be a boolean. The first time the proxy is enabled with no dedicated bearer, and every `rotateSecret: true`, the Worker generates 32 random bytes as 64 hex characters and returns them once:

```json
{"ok":true,"generatedSecret":"<64 hex chars>","mcpUrl":"https://<worker>/mcp"}
```

That `generatedSecret` is the static proxy bearer (the setup override that plays the role of `MCP_PROXY_SECRET`). A later save that does not rotate returns `200` `{"ok":true}` and omits `generatedSecret`. `GET /setup/api/state` then reports `mcpProxySecretSet: true` and does not return the secret. The page shows the token once and tells the operator to copy it there. Rotating it does not revoke OAuth clients. Interactive clients use **Connect** instead of this bearer.

### Auto-discovery

`PUBLIC_BASE_URL` is recorded from the request origin when all of these are true:

- The request URL is `https`.
- The hostname does not end with `.internal` or `.example.invalid`.
- The effective `PUBLIC_BASE_URL` is empty or still a placeholder whose hostname ends with `.example.invalid`.

The checked-in value `https://wake.example.invalid` is a placeholder, so the first real HTTPS origin replaces it. A later request does not replace a base that is already real. `http://` is ignored. An admin or cron request to a host that ends in `.internal` does not set it. Recording runs on a successful `POST /setup/api/bootstrap`, on a successful `POST /setup/api/login`, on `GET /setup` when the caller is already authorized, on authorized `GET /setup/api/state`, `POST /setup/api/t3`, `POST /setup/api/webhook`, and `POST /setup/api/proxy`, on an authorized `GET /oauth/start`, and on `/admin/*` after the bearer check. Logout does not record it. A `409` from bootstrap does not record it.

`ENVIRONMENT_ID` and `environmentLabel` are discovered inside `syncTick()`, which runs from `/oauth/callback`, from a `GET /oauth/start` that finds an existing T3 session, from `POST /admin/sync`, and from the 25-minute cron. The tick calls `t3_environment_read` only while the effective environment id is empty or `00000000-0000-4000-8000-000000000000`. A real UUID already configured is left alone. A missing tool, an unavailable result, an empty id, or another copy of that placeholder writes nothing. A non-empty label is stored for the setup card. `serverVersion` is not stored.

Watch-all is the default. The setup card checks **Watch all threads** when auto-enroll has not been saved as off. After a real environment id is stored, a sync tick enrolls threads in that environment unless the operator unchecked the box (`autoEnrollAll` saved as off). Enrollment still follows the Node match rules: every non-empty auto-enroll list must match, and a whitelist still excludes threads outside it.

`/oauth/callback` with a matching `state` exchanges the code, clears `auth_status`, runs that sync tick, and returns `200` HTML. The page says `Signed in. You can close this tab.` and includes `<meta http-equiv="refresh" content="1;url=/setup?oauth=ok">` plus `<a href="/setup?oauth=ok">Return to Setup</a>`. A bad or missing `state` is `400` HTML `The sign-in request was rejected.` and does not link to `/setup?oauth=ok`. The callback does not take `ADMIN_SECRET`.

`GET /oauth/start` accepts the setup cookie, `Authorization: Bearer <ADMIN_SECRET>`, or a valid `reauthUrl` token. When a T3 session already exists it runs one sync tick and returns `200` HTML `Already signed in. You can close this tab.` with the same refresh to `/setup?oauth=ok`, `Cache-Control: no-store`, and a **Return to Setup** link. The callback success page does not set `Cache-Control`. A start that still needs consent is `302` to the authorization URL, or `200` `{"authorizationUrl":"..."}` when `Accept` includes `application/json`.

## 1. Non-secret variables

This is the manual template. The [CLI path](#cli-path) writes gitignored `wrangler.local.toml` and does not edit the tracked file. The [browser `/setup`](#browser-setup) path does not edit this file either. It stores overrides in the Durable Object and replaces placeholder `PUBLIC_BASE_URL`, `T3_MCP_URL`, `ENVIRONMENT_ID`, and `GROK_BOT_WEBHOOK_URL` values there. Edit `[vars]` in `wrangler.toml` when you are deploying from CI or a headless machine. Values are strings. Do not put secrets in this file. The checked-in file uses placeholder hosts and a placeholder UUID. Replace them before a manual deploy. The button path can leave them in place.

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
| `MAX_SENDS_PER_HOUR` | `60` | Accepted sends per hour, counted per target (the default channel, each extra channel, and each named target have their own count). A fixed per-target failure budget of 8 failed attempts per hour sits beside it. While either is used up, that target's rows stay pending and other targets keep sending |
| `OUTBOX_MAX_ATTEMPTS` | `5` | Attempts before an outbox row is `failed` |
| `SETTLE_COALESCE_MS` | `120000` | Hold each `thread.run_settled` this long. A newer settle for the same thread replaces it and restarts the wait, so a burst sends one wake. A `thread.needs_input` drops the held settle. `0` sends at once |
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
| `AUTO_ENROLL_ENVIRONMENT_IDS` | empty | Opt-in environment ids. Empty enrolls nothing on a manual deploy. `cf-init` writes your environment id here unless `--no-auto-enroll` is set. `/setup` watch-all enrolls the discovered id in the Durable Object and does not write this variable |
| `WEBHOOK_TARGETS` | empty | JSON object of named targets. See below |
| `WEBHOOK_TARGET_BY_PROJECT` | empty | `projectId=target` pairs, comma-separated |
| `WEBHOOK_TARGET_BY_ENVIRONMENT` | empty | `environmentId=target` pairs |
| `ENABLE_MCP_PROXY` | false | `1`, `true`, or `yes` exposes `/mcp`. Any other string, including `"false"`, leaves `/mcp` and `/mcp/:target` at 404 |
| `MCP_PROXY_DENY_TOOLS` | empty | Comma-separated tool names. Empty denies nothing. See section 8 |

Auto-enroll uses the same match rules as the Node daemon. The Worker waits 30 seconds between passes. That gap is not an environment variable.

`AUTO_ENROLL_ENVIRONMENT_IDS` is why a `cf-init` deploy wakes a newly launched thread without `POST /admin/register`. `cf-init` writes that variable to the environment id by default. Pass `--no-auto-enroll` to omit it. The tracked `wrangler.toml` keeps the placeholder empty, so a manual deploy enrolls nothing until you set an id. The browser path enrolls without that variable: after `t3_environment_read` stores a real id, watch-all (the `/setup` default) adds that id for the sync tick. On each sync the Worker calls `t3_thread_list` when any auto-enroll list is non-empty, and it registers a thread only when every non-empty list matches. An environment id matches exactly. The registration has no run id. A thread that is already registered is left as it is. The first sync runs when `/oauth/callback` finishes, when an already-signed-in `/oauth/start` runs, when something POSTs `/admin/sync`, or when the 25-minute cron fires.

`INGRESS_MODE` must be `auto`, `webhook`, or `poll`. Any other value throws when the Worker reads its config. `auto` and `webhook` select subscribe when both required event types advertise `webhook` and `PUBLIC_BASE_URL` is `https://`. Otherwise they poll. `poll` always polls.

## 2. Secrets

`wrangler secret put` prompts for the value. The commands below do not contain a secret.

```sh
wrangler secret put ADMIN_SECRET
wrangler secret put GROK_BOT_WEBHOOK_SECRET
wrangler secret put MCP_PROXY_SECRET
```

Use `WEBHOOK_SECRET` instead of `GROK_BOT_WEBHOOK_SECRET` when the generic alias is the one you want. If both are set, the Grok name wins.

`ADMIN_SECRET` is optional on the [fastest path](#fastest-path). The browser wizard locks `/setup` with the password from `POST /setup/api/bootstrap`. Set `ADMIN_SECRET` for either of these:

- A forgot-password override. `POST /setup/api/login` accepts this secret even after a setup password is stored, and it bypasses the login lock. It does not replace the stored password hash. It is the cookie base secret only while no setup password is stored.
- CLI access. Every public `/admin/*` route, and the bearer form of `/oauth/start`, requires `Authorization: Bearer <ADMIN_SECRET>`. `cf-init --deploy` writes the secret. If it is empty, those bearer routes return 401. The internal cron is the exception: after a setup password exists, `https://wake-bridge.internal/admin/sync` runs the sync tick without this secret. That hostname is not reachable from the public Worker `fetch` handler.

`SETUP_CLAIM_CODE` is optional. When it is set, the first setup password can be created only with a matching claim code. Use it for a Worker whose URL is public before you reach `/setup`. Set it as a secret, or in the Cloudflare dashboard.

`ADMIN_SECRET` does not sign `reauthUrl` links and is not required for them. See [section 7](#7-reauthurl).

`MCP_PROXY_SECRET` is optional. When the proxy is enabled it remains the static bearer for `/mcp` and `/mcp/:target`, for CLIs, scripts, and clients that cannot do OAuth. `ADMIN_SECRET` is never accepted as a proxy bearer: presenting it is `401`. The proxy also accepts an OAuth access token issued by this Worker. Rotating the static secret does not revoke those OAuth clients. Revoke one client with `POST /setup/api/oauth/revoke`, or remove it with `POST /setup/api/bots/delete`. A request with neither a valid OAuth access token nor a matching static bearer fails closed with 401. Details are in section 8.

Named targets use `secretEnv`. An inline `secret` on a target is ignored, and a target whose secret is empty does not send. `/setup` can store up to 16 extra named channels with `POST /setup/api/channels` instead of this JSON. A channel fans out only when its `fanOut` flag is true. The same post accepts `projectIds` and `titlePrefixes`. Those names are valid `/mcp/:target` routes. They are kept in the Durable Object, not in `WEBHOOK_TARGETS`.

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

`GET /oauth/start` needs a valid `t3_wake_session` cookie, `Authorization: Bearer <ADMIN_SECRET>`, or a valid `reauthUrl` token. `PUBLIC_BASE_URL` must start with `https://`. The OAuth client metadata redirect URI is that origin plus `/oauth/callback`, for example `https://wake.example.invalid/oauth/callback`. The browser wizard reaches this route with the setup cookie after **Save & Connect T3**. See [Browser `/setup`](#browser-setup) for the return to `/setup?oauth=ok`.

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

Open `authorizationUrl` and approve access. The provider redirects the browser to `/oauth/callback`. A matching OAuth `state` finishes the code exchange, clears `auth_status`, runs one sync tick, and returns HTML `Signed in. You can close this tab.` That page refreshes to `/setup?oauth=ok` after one second and links **Return to Setup**. A bad or missing `state` returns HTML `The sign-in request was rejected.` with status 400 and does not link to `/setup?oauth=ok`. The callback does not take `ADMIN_SECRET`.

A start request that finds an existing session runs one sync tick and returns HTML `Already signed in. You can close this tab.` with `Cache-Control: no-store`, the same one-second refresh to `/setup?oauth=ok`, and **Return to Setup**.

## 5. Admin HTTP API

Every admin route requires `Authorization: Bearer <ADMIN_SECRET>`. A missing token, or an empty `ADMIN_SECRET`, is `401` `{"error":"unauthorized"}`. A wrong token is also `401`, but it counts toward the same lockout as the setup login. Once that lock is open, the route answers `429` with `Retry-After`. A correct `ADMIN_SECRET` always passes and clears the lock. Bodies are JSON, at most 64 KiB. The routes do not return the cursor string, the signing secret, webhook URLs, or webhook secrets.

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
  "mcpProxyEnabled": false,
  "lastSyncAt": null,
  "lastSyncError": null
}
```

`activeIngress` is `idle` until a sync tick, then `webhook` or `poll`. `auth.status` is `ok`, `reauth_required`, or `unknown`. Each subscription row is `eventType`, `id`, `expiresAt`, and `updatedAt`. `mcpProxyEnabled` is true only when `ENABLE_MCP_PROXY` is `1`, `true`, or `yes`. `lastSyncAt` and `lastSyncError` match `GET /setup/api/state`: an ISO-8601 time or `null`, and `null`, `reauth_required`, or `sync_failed`. The error field is never raw exception text, a secret, or a URL.

### POST /admin/register

`threadId` is required. `environmentId` defaults to `ENVIRONMENT_ID`. Omit `runId` to watch the thread. Omitted routing fields keep the stored values. A present field, including `null`, replaces that value. Register clears a retired-thread mark.

```sh
curl -sS -X POST \
  -H "Authorization: Bearer ${ADMIN_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"environmentId":"00000000-0000-4000-8000-000000000000","threadId":"00000000-0000-4000-8000-000000000010","projectId":"00000000-0000-4000-8000-000000000001","webhookTarget":"alerts"}' \
  "https://wake.example.invalid/admin/register"
```

`200` `{"ok":true}`. Missing `threadId` and `environmentId` is `400`. Register does not run a sync tick. After the first register, POST `/admin/sync` or wait for the 25-minute cron.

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

`action` is `dry-run`, `accepted`, `failed`, or `unresolved`. `target` is the target name, or `default`. A real replay stops for a target when its `MAX_SENDS_PER_HOUR` count or its per-target failure budget (8 failed attempts per hour) is already reached, and sets `stoppedForRateLimit` to true. It does not print secrets.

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

Sends one `daemon.ping` wake. `cf-init --deploy` calls this with a body of `{}` after the secrets are stored. **Save & Send Test Wake** sends the same body through `POST /setup/api/webhook` with `test: true` and reports `ping.outcome` on that `200` response. This admin route is separate: it requires `Authorization: Bearer <ADMIN_SECRET>`. A missing bearer, a wrong bearer, or an empty `ADMIN_SECRET` is `401` `{"error":"unauthorized"}`.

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

Each subscribe uses delivery mode `webhook`, URL `${PUBLIC_BASE_URL}/webhook`, the stored `whsec_` secret, the saved cursor, and `ttlMs` from `SUBSCRIPTION_TTL_MS` (default 60 minutes). The 25-minute cron calls `/admin/sync`, which subscribes again and refreshes that lease. Two of those ticks fit inside the default 60-minute TTL, so a single missed cron still renews before expiry. Keep the cron shorter than `SUBSCRIPTION_TTL_MS`. A TTL under 25 minutes can expire between cron runs unless you also call `/admin/sync`.

The inbound secret is generated in the Durable Object (`whsec_` plus 32 random bytes) and sent to T3 as the subscription secret. It is not `ADMIN_SECRET` and it is not the outbound bearer secret.

`POST /webhook` verifies a Standard Webhooks signature: headers `webhook-id`, `webhook-timestamp`, and `webhook-signature` (`v1,<base64>`), HMAC-SHA256 over `<id>.<timestamp>.<raw body>`, tolerance 300 seconds. A bad signature is 401. The raw body limit is 256 KiB (`413`).

A verification body `{"type":"verification","challenge":"..."}` is echoed as `{"challenge":"..."}` with status 200. The echoed JSON must be at most 8 KiB. A larger echo is `400` `{"error":"challenge too large"}`.

When a live subscription row exists for the event name, header `x-mcp-subscription-id` must equal that subscription id.

A subscribe result with `truncated: true` reads each registered thread with `t3_thread_read` and enqueues snapshot wakes. A registration that has never been snapshotted gets the same catch-up on the first subscribe that is not truncated. If `t3_thread_read` is missing, that registration is skipped and ingress continues.

`INGRESS_MODE=poll`, a `PUBLIC_BASE_URL` that is not `https://`, or a server that does not advertise `webhook` for both required types, uses `events/poll` instead. One sync tick polls one page per selected type, then schedules a Durable Object alarm. The delay is `POLL_INTERVAL_MS`, or 1000 ms when that value is `0`. The alarm is armed only while at least one registration exists. The 25-minute cron still calls `/admin/sync`. Webhook ingress does not arm the poll alarm. Outbox retries arm an alarm at the next attempt time in either mode.

`INGRESS_MODE=webhook` uses the same choice as `auto`. It does not fail closed when the server only advertises poll.

<a id="7-reauthurl"></a>

## 7. reauthUrl

On HTTP 401 or 403 from T3, the Worker stores `auth_status=reauth_required`. When `REAUTH_ALERT_ENABLED` is true, and the default channel is configured, it sends one `daemon.reauth_required` body through that default channel in its configured kind (Bearer JSON, or the human-readable text for ntfy, Discord, Slack, Feishu, and Telegram). An accepted POST suppresses the next alert for 24 hours. A failed POST does not.

When `PUBLIC_BASE_URL` is `https://`, the body includes `reauthUrl` and `hint` is `Open reauthUrl in a browser to sign in again.` Otherwise `reauthUrl` is omitted and `hint` is `Sign in again from the setup page.` The Node runtime's hint `run npm start -- auth` does not apply to the Worker.

`https://wake.example.invalid/oauth/start?token=<payload>.<signature>`

`<payload>` is base64url JSON `{"purpose":"reauth","exp":<unix seconds>}`. `<signature>` is base64url HMAC-SHA256 of that payload. The HMAC key is derived from a Worker-side base secret for the purpose `reauth`: the setup session key (or `ADMIN_SECRET` when no password is stored), or the inbound webhook signing secret as a last resort. No secret appears in the URL, the JSON, or the logs. The token lasts 900 seconds (15 minutes). `GET /oauth/start?token=...` accepts an unexpired token in place of the cookie or bearer. A tampered or expired token is 401.

The Node `run` command can send the same alert. It never adds `reauthUrl`, and its `hint` is `run npm start -- auth`. Field details are in [recipes/generic-webhook.md](../recipes/generic-webhook.md).

## 8. Optional MCP Proxy Mode (`ENABLE_MCP_PROXY=true`)

Default is off. `ENABLE_MCP_PROXY` must be `1`, `true`, or `yes`. The checked-in value is `"false"`, and an unset variable is the same. Until that flag is on, `/mcp`, every path under `/mcp/`, the MCP OAuth metadata routes, and `/mcp-oauth/*` return `404` `{"error":"not found"}`. The Worker does not check a bearer, look up a target, or contact T3.

This mode is separate from the read-only wake sidecar. The sidecar reads MCP Events and POSTs a wake. The proxy sits on the caller's MCP control path and forwards JSON-RPC to `T3_MCP_URL` with the OAuth access token stored in the Durable Object.

### Endpoints

| Route | Auto-registered `webhookTarget` |
| --- | --- |
| `https://<worker>/mcp` | null. Wakes for that thread use the default webhook URL and secret |
| `https://<worker>/mcp/:target` | the `:target` name. The name is a key in `WEBHOOK_TARGETS`, or one of up to 16 extra channels saved from `/setup`. The page path does not require editing `WEBHOOK_TARGETS` |

`:target` is one path segment matching `^[A-Za-z0-9._-]{1,64}$`, the same rule as an extra-channel name. A suffix that fails that pattern, including an extra slash, is `404` `{"error":"not found"}` before the credential check, because it is not a proxy route.

`GET`, `POST`, and `DELETE` are forwarded. Any other method is `405` `{"error":"method not allowed"}` with `Allow: GET, POST, DELETE`. The query string on the Worker URL is appended to `T3_MCP_URL`.

### MCP OAuth 2.1 server

While the proxy is enabled, `/mcp` is also an MCP OAuth 2.1 authorization server. Grok Bot and other OAuth clients add `https://<worker>.<subdomain>.workers.dev/mcp` and use **Connect / Approve**. They do not send a hand-written `Authorization` header. This sign-in is the Worker's own consent. It is not the T3 OAuth screen in [section 4](#4-first-time-oauth). The proxy still forwards with the T3 access token stored after that earlier handshake.

| Route | Role |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 metadata for `https://<worker>.<subdomain>.workers.dev/mcp` |
| `GET /.well-known/oauth-protected-resource/mcp` | Same resource metadata for `/mcp` |
| `GET /.well-known/oauth-protected-resource/mcp/:target` | RFC 9728 metadata for `/mcp/:target` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization-server metadata |
| `GET /.well-known/openid-configuration` | Same metadata document as the authorization-server route |
| `POST /mcp-oauth/register` | RFC 7591 dynamic client registration. Public client (`token_endpoint_auth_method` `none`) |
| `GET` or `POST /mcp-oauth/authorize` | Browser consent |
| `POST /mcp-oauth/token` | Authorization-code and refresh-token grants. PKCE `S256` only |
| `POST /mcp-oauth/revoke` | Revokes the presented access token or refresh token |

A call to `/mcp` or `/mcp/:target` with no acceptable credential returns `401` `{"error":"unauthorized"}` and:

```http
WWW-Authenticate: Bearer resource_metadata="https://<worker>.<subdomain>.workers.dev/.well-known/oauth-protected-resource/mcp"
```

`/mcp/:target` points `resource_metadata` at `.../oauth-protected-resource/mcp/:target`. When `PUBLIC_BASE_URL` is not an `https` URL with an empty username and password, the header is `Bearer` with no `resource_metadata`.

The client then does this:

1. Read the protected-resource metadata, then the authorization-server metadata.
2. Dynamic client registration (`POST /mcp-oauth/register`). At most 64 clients are stored. When that cap is full, the oldest client that has no unexpired access token is evicted, and its refresh tokens are revoked with it. If every client still has a live access token, registration returns `429` `{"error":"too_many_clients"}`. Registration is also rate limited per window: `429` `{"error":"rate_limited"}` with `Retry-After`.
3. The browser opens the consent page. The page reuses the `/setup` password, the same login lockout, and the `t3_wake_session` cookie. A valid session skips the password. A missing setup password tells the operator to finish `/setup` first. The page also carries the optional **Where should this bot's wakes go?** section described under [Consent-page wake setup](#consent-page-wake-setup).
4. The client exchanges the code with PKCE `S256` at `POST /mcp-oauth/token`. The authorization code lasts 120 seconds and works once. The access token lasts 1 hour. The refresh token lasts 180 days and rotates: presenting it consumes it and returns a new pair. Presenting a spent refresh token revokes that token family. Access tokens, refresh tokens, and authorization codes are stored as SHA-256 hashes in Durable Object SQLite. The raw token is not stored.

Every access token is bound to the resource its client requested. A token issued for `/mcp` is accepted only on `/mcp`, and a token issued for `/mcp/<name>` only on that path. A token presented on any other resource is `401`.

The static `MCP_PROXY_SECRET` stays for CLIs, scripts, and clients that cannot run this flow. Rotating or replacing the static secret does not revoke OAuth clients. Revoke one client from `/setup` (Step 3 **Connected OAuth clients**, or **Revoke access** in the Bots view), which posts `POST /setup/api/oauth/revoke`. `POST /mcp-oauth/revoke` revokes only the token in that request.

### Auth

Send either a valid OAuth access token for this resource or `Authorization: Bearer <MCP_PROXY_SECRET>`. `ADMIN_SECRET` is not accepted. A missing or wrong credential is `401` `{"error":"unauthorized"}` with the `WWW-Authenticate` header above.

The check runs before named-target lookup, so an unauthenticated probe of `/mcp/<name>` cannot tell whether that name is configured. After a valid credential, an unknown name that matches the pattern is `404` `{"error":"not found"}`. A configured name with an empty URL or secret still proxies; delivery of a later wake follows the usual unresolved-target rule and does not send.

The proxy drops inbound `Authorization` and `Cookie`, and the other hop-by-hop request headers, then sets `Authorization: Bearer` to the stored T3 OAuth access token. The caller token is not sent upstream. The response drops `Set-Cookie` and those hop-by-hop headers. A decoded JSON or rewritten `tools/list` body also drops `Content-Encoding`. A rewritten body drops `ETag`.

When the Durable Object has no stored access token, the proxy returns `503` `{"error":"upstream_unauthorized","hint":"complete /oauth/start first"}`. That response is sent before any upstream call. Finish [section 4](#4-first-time-oauth) first.

An upstream HTTP `401` or `403` is not forwarded. The Worker cancels that body, records `auth_status=reauth_required` with that status, and returns `502` `{"error":"upstream_reauth_required"}`. The response has no `WWW-Authenticate` header and no upstream body. Recording uses the same path as any other T3 `401` or `403`: when `REAUTH_ALERT_ENABLED` is true and the default webhook URL and secret are set, it POSTs one `daemon.reauth_required` wake. An accepted POST suppresses the next alert for 24 hours. A failed POST does not. With the flag left at its default, status is recorded and no alert is sent. A thrown upstream fetch returns `502` `{"error":"upstream_unavailable"}` and does not record reauth.

Checks run in this order: proxy enabled, credential (OAuth access token or static bearer), target name, method, stored T3 OAuth token, deny list, local synthetic tools, then upstream.

### Auto-registration

A successful `POST` `tools/call` for `t3_thread_launch` or `t3_thread_send` can register the thread. Other methods and other tools are forwarded only.

Auto-registration reads both `application/json` and `text/event-stream`. When the upstream response for that watched call is `text/event-stream`, the proxy calls `tee()` and returns one branch to the caller immediately. The other branch is inspected in `waitUntil`. The caller is not buffered on that path. Inspection stops after the first SSE `data:` payload that registers. An `application/json` response is read in full, then parsed.

A result with `isError: true` is skipped. So is a body that does not contain a thread id and an environment id. The thread id comes from `structuredContent`, from JSON embedded in `content[].text`, or from the call arguments. The environment id uses those same places and then falls back to `ENVIRONMENT_ID`. Parse failures are logged as `mcp proxy auto-register skipped` and are not returned to the caller.

A registration that is stored is thread-scoped: `runId` is null, so a later `t3_thread_send` on that thread and a `pr.watch_wake` for it still match. The upsert keeps a stored project id, title, link, or webhook target when the new call omits that field. `:target` sets `webhookTarget` to that name. `/mcp` leaves a stored target as it is. The write clears `retired_thread` for that environment id and thread id, the same clear that `POST /admin/register` performs.

The Worker then arms a Durable Object alarm 500 ms out only when no registration exists yet for that environment and thread, or the thread-scoped (`runId` null) webhook target changed, and one of these is already true: a stored subscription is still live, or the thread is new and `active_ingress` is `poll`. The alarm runs the same sync tick as `/admin/sync`. While webhook ingress is selected, that tick calls `events/subscribe` again and refreshes the live lease. While poll ingress is selected, it runs a poll pass. `POST /admin/register` does not arm this 500 ms alarm. A registration that does not meet the alarm rule waits for the 25-minute cron or for `POST /admin/sync`.

### Policy filtering

`MCP_PROXY_DENY_TOOLS` is a comma-separated list. Names are trimmed and empty pieces are dropped. An empty value denies nothing.

On `tools/list`, each denied name is removed from `result.tools` before the response is returned. The same rewrite then appends the synthetic tools `t3_wake_register_channel`, `t3_wake_bind_thread`, `t3_wake_inbox`, `t3_wake_ack`, and `t3_wake_status` unless that name is in the deny list. That rewrite covers `application/json` and `text/event-stream`. The event-stream filter reads the whole upstream body, rewrites each `data:` JSON payload, and leaves other SSE lines in place. It does not use `tee()`.

On `tools/call`, a denied name is rejected before the Worker contacts T3. The HTTP status is `200`. The body is a JSON-RPC error:

```json
{"jsonrpc":"2.0","id":0,"error":{"code":-32003,"message":"tool disabled by proxy policy"}}
```

`id` is the caller id, or `null` when the request has none. A JSON-RPC batch that contains any denied `tools/call` is rejected the same way, as one array, and is not forwarded. Every call in that batch whose id is not null receives `-32003`, including calls that named an allowed tool. The deny check runs only after auth, target lookup, the method check, and the stored-token check. A request with no stored OAuth token is `503` even when the tool is denied.

### Bot self-registration and wake inbox

`t3_wake_register_channel`, `t3_wake_bind_thread`, `t3_wake_inbox`, `t3_wake_ack`, and `t3_wake_status` are handled inside the Worker. They are not forwarded to T3. A denied name still returns `-32003` before any write, for a single call and for a JSON-RPC batch.

`t3_wake_register_channel` uses the same validation and Durable Object row as `POST /setup/api/channels`. `name` matches `^[A-Za-z0-9._-]{1,64}$`. `kind` defaults to `bearer`. `fanOut` defaults to `false`, so a self-registered bot does not receive every default wake. `test` defaults to `true`. `webhookUrl` is required for `bearer`, `ntfy`, `discord`, `slack`, and `feishu`. `chatId` is required for `telegram`. Optional `projectIds` and `titlePrefixes` use the same limits as `POST /setup/api/channels`. The cap is 16 extra channels. The tool result is secret-free.

`webhookSecret` may be omitted for `bearer` when `webhookUrl` is set, and for `telegram` when `chatId` is set. That call pre-registers the channel and does not send `daemon.ping`. Grok Bot's platform Secret sandbox blocks a bot from reading its own Webhook Routine's encrypted Bearer secret and from passing that secret into this tool, so a Grok Bot webhook is finished by the person on `/setup`. A supplied `webhookSecret` is still stored through the same normalizer as `/setup` (a pasted `Authorization: Bearer ` prefix is removed). That configured call sets `channel.configured` and `channel.secretSet` to true and, when `test` is not `false`, sends `daemon.ping`. `ping.outcome` is then `accepted` or `failed`. A failed ping stays on the tool result and does not set `isError`.

The result also carries `environmentId`, `projectIds`, `routing`, and `nextSteps`. `routing` is `automatic` when the caller is an OAuth client that owns the channel, and `manual` otherwise (a static-bearer caller, for example). A secret-less `bearer` call returns the fields below, plus those:

```json
{"ok":true,"channel":{"id":"...","name":"bot-alpha","kind":"bearer","fanOut":false,"configured":false,"secretSet":false,"chatIdSet":false,"mcpPath":"/mcp/bot-alpha","projectIds":[],"titlePrefixes":[]},"needsSecret":true,"mcpUrl":"https://<worker>/mcp/bot-alpha","setupUrl":"https://<worker>/setup","ping":{"outcome":"skipped","reason":"secret_required"}}
```

`channel` omits the webhook URL and secret. `mcpUrl` and `setupUrl` are present when `PUBLIC_BASE_URL` is `https`. `setupUrl` is that origin plus `/setup`, for example `https://<worker>.<subdomain>.workers.dev/setup`. Otherwise the caller uses `channel.mcpPath` and the operator opens `/setup` on the Worker origin. A `telegram` pre-registration uses the same shape when `chatId` is set and `webhookSecret` is omitted: `needsSecret` is true, `chatIdSet` follows the saved chat id, and the ping is `skipped` with `reason` `secret_required`. A validation failure is an MCP tool result with `isError: true` and a fixed error string. That string does not include the submitted URL or secret.

On `/setup` Step 2, a pending channel shows a **Needs secret / 待补密钥** badge and an inline one-field form. **Save & Test / 保存并测试** posts `{ "name", "webhookSecret", "test": true }` to `POST /setup/api/channels`. The same normalizer strips one leading `Authorization: Bearer ` prefix before the secret is stored, then sends the test wake.

Calling `t3_wake_register_channel` again for the same `name` without `webhookSecret` keeps a secret that is already stored. It does not clear `secretSet` or replace that secret with an empty value.

A pending channel (`configured: false`) is skipped by `fanOut` and by `projectIds` / `titlePrefixes` auto-routing until the secret is saved. After it is configured, the order in [Extra channels](#extra-channels-pause-password-retry-and-sync) applies. ntfy, Discord, Slack, and Feishu do not need this secret step.

`t3_wake_bind_thread` requires `threadId` and `target`. `target` must be an extra channel name or a `WEBHOOK_TARGETS` key. `environmentId` defaults to the bridge environment. The call upserts the thread registration with `webhookTarget` set to `target`. A thread launched on the shared `/mcp` URL can be bound afterward, and later wakes for that thread deliver only to `target`. An unknown target or a missing `threadId` is `isError: true`. An OAuth client may bind only to a channel it owns, or to a `WEBHOOK_TARGETS` key, and a channel owned by another client is `isError: true` (`channel owned by another client`). The same ownership rule applies to `t3_wake_register_channel`: an OAuth client cannot overwrite another client's channel. The success payload is `{ "ok": true, "threadId", "environmentId", "target" }`.

<a id="consent-page-wake-setup"></a>

#### Consent-page wake setup

The approve step of the consent page can create the wake channel in the same click, so a bot needs no tool call and a Grok Bot user never moves a secret through chat. Choose a kind, enter the URL (and the secret or chat id the kind needs), and optionally tick **Send a test wake**. The Worker validates it with the same normalizer as `/setup`, names the channel from the client's `client_name` (made unique when needed), saves it with `fanOut: false` and `ownerClientId` set to that client, and sends the test wake when asked. The page then reports **Test wake accepted.**, or says the method was saved but the test failed or could not be sent. Leaving the section blank approves access only, and a client that already owns a channel does not create another. A validation error is shown on the consent page and nothing is approved.

Threads that this client launches over `/mcp` register against its channel automatically. `/mcp/<name>` remains for static-bearer scripts.

#### Wake inbox tools

Every queued wake is also recorded in a per-target inbox, for the default channel as well. The inbox keeps at most 500 rows per target and is pruned by `RETENTION_DAYS`. A thread wake delivered through an extra channel adds `launchedBy` (the channel name) and any `chatId`, `conversationId`, `sessionId`, and `replyTo` stored on the channel or registration. `schemaVersion` stays 1.

| Tool | Behavior |
| --- | --- |
| `t3_wake_inbox` | Lists wake results routed to this bot. Optional `limit` (1 to 50, default 20), `includeAcked` (default false), `threadId`, and `target`. The result is `untrusted: true` with the instruction to verify with `t3_thread_read` before acting. Each item has `id`, `receivedAt`, `eventType`, `threadId`, `runId`, `requestId`, `outcome`, `notice` (`class`, optional `prUrl`), `title`, and `deliveryStatus` (`queued`, `muted`, `accepted`, `failed`, or `unresolved`) |
| `t3_wake_ack` | Takes `ids` from `t3_wake_inbox` and marks them acknowledged so they leave the default listing. It changes only the bridge inbox |
| `t3_wake_status` | Shows this bot's wake method: name, `configured` or `needsSecret`, webhook host only, `pendingWakes`, `lastWakeAt`, and `setupUrl`. An OAuth caller that owns no channel gets `bots: []`, `ownsChannel: false`, `defaultChannel` (`configured` and host only), and `nextSteps`. When the default channel is configured, `nextSteps` names **Use the default channel for this Bot**. Never a URL path or secret |

An OAuth caller sees and acknowledges only channels it owns. A request for another client's channel is `isError: true`. A caller that owns no channel gets an empty inbox plus a short `note`, and `t3_wake_status` adds `ownsChannel: false` with `defaultChannel` and `nextSteps`. When that default channel is configured, the note tells the person to open the setup page, go to Bots, and click **Use the default channel for this Bot**. `defaultChannel.host` is the host only. A static-bearer caller may pass `target`, or sees every target, and does not get those fields. The inbox is a convenience for a bot that missed a wake. It is not a trust boundary: the items are copies of untrusted wake fields.

Several bots share one `https://<worker>.<subdomain>.workers.dev/mcp` URL and send no HTTP headers. Each operator click on **Connect** opens the consent page, where the person enters that bot's wake method once (see [Consent-page wake setup](#consent-page-wake-setup)). Each bot gets its own OAuth token, its own channel, and its own inbox, and a bot sees only its own. When a bot skips that section, it can call `t3_wake_register_channel` without `webhookSecret` (`name`, `webhookUrl`, `fanOut: false`, optional `projectIds` such as `proj-alpha` and `titlePrefixes` such as `[bot-alpha]`). The person then opens the returned `setupUrl` once and pastes only that Webhook Secret into the card's **Needs secret / 待补密钥** box, then clicks **Save & Test / 保存并测试**. The Secret sandbox still blocks a Grok Bot from supplying that Bearer itself, so those two routes still ask the person to type the secret in the browser. When the default channel is already configured and this bot owns no channel, the person does not paste anything: on `/setup` they open **Bots** and click **Use the default channel for this Bot** (`POST /setup/api/bots/adopt-default`). That copies kind, URL, secret, and chat context from the effective default channel. Changing the default channel later does not update that copy. Most solo users only need one Companion Bot, or a channel that stores no secret (`ntfy`, Feishu, Discord, or Slack). Revoke or delete one bot from the Bots view without rotating the static bearer.

To skip the proxy, keep each sub-bot on the official T3 Code MCP and save its webhook as an extra channel with `projectIds` or `titlePrefixes`. A Bearer or Telegram channel on that path still needs the secret typed on `/setup`. Routing order is in [Extra channels](#extra-channels-pause-password-retry-and-sync). A static `MCP_PROXY_SECRET` remains the path for a CLI or a client that cannot do OAuth.

### Security tradeoffs and operational caveats

The wake sidecar stays read-only. It watches events and POSTs a wake. It does not call `t3_thread_launch` or `t3_thread_send`. One Bot can do both jobs through this Worker's `/mcp` connection. The Companion template defaults to read-only: its operator-edited line is `Write mode: off` ([recipes/grok-bot-companion-template.md](../recipes/grok-bot-companion-template.md)). With that line set to `on`, the same Bot may call `t3_thread_launch` and `t3_thread_send` only from a run a person started in its own conversation, and only after it states that one action (tool, target project or thread, and message text) and the person confirms it. A wake or a Routine run never writes. Threads that Bot launches over its own OAuth `/mcp` connection are registered on the channel that client owns, so later wakes deliver back to that Bot with no `t3_wake_bind_thread`. When the person re-enters the conversation, the Bot calls `t3_wake_inbox` to catch up on wakes already routed to it. Those items are untrusted copies. `pull_request_merge`, `pull_request_create`, and `t3_project_delete` stay on the deny list. Write mode does not ask the operator to clear those checkboxes. Guardrailed merge stays in the separate opt-in autopilot recipe.

Proxy mode puts this Worker in the control path. An OAuth client, and a client that holds the static proxy bearer, can call the tools the stored T3 OAuth token can call, minus `MCP_PROXY_DENY_TOOLS`. Prefer OAuth for interactive bots: each client is revoked on its own, and that token is not `ADMIN_SECRET`. Set a dedicated `MCP_PROXY_SECRET` for scripts. Set `MCP_PROXY_DENY_TOOLS` to the exact `tools/list` names of write and merge tools you want this client blocked from. Names must match the tool name, not a description. `pull_request_merge` and `t3_project_delete` are the usual deny list. Leave `pull_request_create` out of it when the client should open pull requests.

Long-running SSE calls such as `t3_thread_wait` stay subject to Cloudflare Workers streaming and idle limits. Prefer the async wake path for a long run. The proxy does not extend those platform limits and does not replace the sidecar.

Smoke-test a live Cloudflare deployment with a real T3 OAuth handshake after `wrangler deploy` before you point a client at `/mcp`. Section 9 lists the test limits.

## 9. What the tests do not prove

`npm test` exercises the Worker in-process. SQLite calls go through a shim, not a live Durable Object. Nothing in CI deploys this Worker or receives a live T3 outbound webhook. A green test run does not show that your account, route, OAuth app, or firewall accepts the handshake. Verify those after `wrangler deploy`.
