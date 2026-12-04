<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

**English** | [简体中文](README.zh-CN.md)

Read-only bridge that turns T3 Code MCP Events into a wake. `/setup` on Cloudflare Workers, and the Node CLI, deliver to **ntfy.sh, Discord, Slack, Feishu/Lark, Telegram, Grok Bot Routines, Cursor Automations, or any Bearer JSON webhook**. Node polls with `events/poll`. The Worker prefers SEP-3415 `events/subscribe` and falls back to poll. The optional `/mcp` proxy stays off unless you enable it.

**v0.8.0** adds setup-password lockout, a `*/25` cron as a second subscription renewal, multi-channel fan-out (up to 16 extra channels), `/setup` controls for mute, password change, failed-delivery retry, and sync now, and bot self-registration on the shared `/mcp` proxy. Deploy to Cloudflare stays zero-prompt: leave every secret and env var untouched.

**v0.9.0** turns `/mcp` into an MCP OAuth 2.1 server. Grok Bot and other OAuth clients add `https://<worker>.<subdomain>.workers.dev/mcp` and finish with **Connect / Approve** in the browser. There is no manual `Authorization` header. Each client token can be revoked on its own. Scripts and CLIs keep the static Bearer. Extra channels can also route by project id or a title prefix such as `[bot-alpha]`, so several bots can share one Worker with the proxy left off. Step 3 names the deny-list tools in plain language. The Companion template stays read-only.

**v0.9.1** adds secret-less channel pre-registration. A sub-bot calls `t3_wake_register_channel` without `webhookSecret` (`name`, `webhookUrl`, `fanOut: false`, optional `projectIds` or `titlePrefixes`). The call returns `needsSecret: true` and `setupUrl`. OAuth still connects `/mcp` with zero HTTP headers. Grok Bot's Secret sandbox blocks a bot from reading its Webhook Routine Bearer and passing it into an MCP tool argument, so this is not zero-paste automation. The person opens `https://<worker>.<subdomain>.workers.dev/setup` once, pastes only that secret into the **Needs secret / 待补密钥** box, and clicks **Save & Test**. A pending channel is skipped by fan-out and by project or title routing until the secret is saved. A later call without `webhookSecret` keeps a secret already saved. Most solo users only need one Companion Bot, or a 0-secret channel (ntfy.sh, Feishu, Discord, or Slack).

The repository is MIT. `package.json` keeps `"private": true`. Install from the GitHub repository URL.

### Two layers

| Layer | Where it runs | What it does |
| --- | --- | --- |
| Control plane | Grok Bot, connected to T3 Code MCP | Drives work with `t3_thread_launch`, `t3_thread_send`, `t3_thread_wait`, and `t3_thread_read` |
| Async wake bridge (this repo) | Cloudflare Workers, Node, or Docker. See [Deployment](#deployment) | Reads MCP Events `2026-07-28` (`io.modelcontextprotocol/events`) and sends a wake when a turn ends, input is needed, or CI changes |

Grok Bot MCP does not yet expose native MCP Events. This repo does not call a private Grok Bot API. Field names, dedup, and the security model are in [docs/protocol.md](docs/protocol.md).

<a id="setup-quick-start"></a>

## 60-second `/setup` (Cloudflare Workers)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

> Tip: GitHub strips `target="_blank"` from README links. Hold **Cmd** (macOS) or **Ctrl** (Windows/Linux), or middle-click, to open Deploy to Cloudflare in a new tab.

![T3 Wake Bridge setup page after a successful connect and test wake](assets/setup-preview.svg)

No terminal, no Node, no `wrangler`, and no Cloudflare secrets. Leave every variable on the Deploy form untouched. Placeholders in [`wrangler.toml`](wrangler.toml) stay as published. `/setup` overrides them in the Worker. Routes and headers are in [deploy/cloudflare.md](deploy/cloudflare.md).

1. Click **Deploy to Cloudflare**. Do not fill secrets or env vars. Click Deploy.
2. Open `https://<your-worker>.workers.dev`. Cloudflare may leave you on the **Deployments** log. Open **Overview** or **Domains**, or copy the workers.dev URL from the end of the log. `GET /` returns `302` to `/setup`. On the first visit, create a setup password (8 or more characters, entered twice). The Worker stores a PBKDF2-SHA256 hash (100,000 iterations) in Durable Object SQLite. A second create returns `409`. The `t3_wake_session` cookie is `HttpOnly; Secure; SameSite=Strict` and lasts 12 hours. The page follows the browser language, and the **中文 / EN** toggle stores `wake-setup-lang`. Repeated bad passwords hit login lockout.
3. Finish the cards.
   - **Step 1.** Paste the T3 MCP URL (`https`, no userinfo). A path of `/` becomes `/mcp`. Leave **Watch all threads** checked. **Save & Connect T3**, then approve the T3 page. The Worker records `PUBLIC_BASE_URL` (it skips `.internal` and `.example.invalid`), reads the environment id, and negotiates `events/subscribe` or falls back to `events/poll`.
   - **Step 2.** Pick a channel and **Save & Send Test Wake**. The card says the test was accepted or shows the HTTP status. A bare ntfy topic becomes `https://ntfy.sh/<topic>`. Discord, Slack, and Feishu/Lark need only a URL. Telegram needs a bot token and chat id. Bearer strips a pasted `Bearer ` prefix. Multi-channel fan-out delivers that same wake to every channel you include.
   - **Banner.** When T3 is connected and a receiver is saved, the green **Setup complete!** banner is shown. New threads enroll on their first event while watch-all is on.
   - **Controls.** Mute, change password, retry a failed delivery, and sync now are on the same page.
   - **Step 3 (optional, collapsed).** Enable the `/mcp` proxy when a bot should call T3 through this Worker. On v0.9.0+, add `https://<worker>.<subdomain>.workers.dev/mcp` and click **Connect**, then approve with the setup password. No HTTP `Authorization` header. Revoke one OAuth client at a time. A static bearer remains for scripts and CLIs. **Rotate** replaces that bearer only. Recommend denying `pull_request_merge` and `t3_project_delete`. Leave `pull_request_create` allowed when bots should open PRs. On v0.9.1 a connected sub-bot calls `t3_wake_register_channel` without `webhookSecret`. The person pastes only the Webhook Secret into that card's **Needs secret / 待补密钥** field and clicks **Save & Test / 保存并测试**. The page posts `{ name, webhookSecret, test: true }` and strips a pasted `Authorization: Bearer ` prefix. Until then the channel stays pending and is skipped by fan-out and by project or title routing. A later call without `webhookSecret` keeps a saved secret. After the secret is saved, the bot calls `t3_wake_bind_thread` or switches to `/mcp/<name>`. `fanOut` defaults to false. The extra-channel cap is 16. Grok Bot cannot fill that secret: its Secret sandbox does not let a bot pass the Routine's encrypted Bearer into an MCP tool argument. One Companion Bot, or a 0-secret channel (ntfy.sh, Feishu, Discord, Slack), is enough for most solo users. With the proxy left off, Step 2 can still route an extra channel by project id (`proj-alpha`) or a title prefix (`[bot-alpha]`).
   - **Recent events.** The last 10 wakes and each delivery status. **Refresh** reloads them.

The Worker cron is `*/25 * * * *`. It renews the subscribe lease as a second timer beside the subscription itself.

`ADMIN_SECRET` is optional. Set it only to recover a forgotten setup password or to call `/admin/*` and `cf-init`.

Grok Bot users can share a companion from [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md). It stays read-only. Each person deploys their own Worker, creates their own password, and signs into their own T3.

<a id="webhook-receiver"></a>

## Receivers

`init` and `cf-init` still ask for a Bearer URL and secret. The Worker treats HTTP 200–299 as accepted. The Node CLI uses the same six kinds through `WEBHOOK_KIND` (`bearer`, `ntfy`, `discord`, `slack`, `feishu`, `telegram`) and `WEBHOOK_CHAT_ID`. See [docs/node-cli.md](docs/node-cli.md).

| Receiver | Where to copy the value |
| --- | --- |
| **ntfy.sh** | ntfy app topic name or `https://ntfy.sh/<topic>`. No signup. Token optional. |
| **Discord** | Channel → Integrations → Webhooks → copy the URL. No secret. |
| **Slack** | Incoming Webhooks → copy the URL. No secret. |
| **Feishu / Lark** | Group → Settings → Bots → Custom Bot → copy the URL. No secret. |
| **Telegram** | @BotFather token and the chat id. |
| **Cursor Automations** | Webhook trigger URL and Bearer secret from `https://cursor.com/automations`. |
| **Grok Bot Routines** | Webhook trigger URL and secret from the Routine. |
| **Any other Bearer JSON receiver** | `https` `POST` that accepts `Authorization: Bearer` and returns `2xx`. |

<a id="cli-path"></a>
<a id="configure"></a>
<a id="authorize"></a>
<a id="run"></a>

## CLI

Browser setup does not need this path.

```sh
npx wrangler login
npm start -- cf-init --deploy
```

`cf-init` without `--deploy` only writes gitignored `wrangler.local.toml` (mode 0600). `--deploy` pipes secrets to `wrangler secret put` on stdin, writes `.env.cf-local` (mode 0600), posts `/admin/ping`, and prints the `/oauth/start` URL. Node `init`, `doctor`, `service`, `register`, `replay`, `status`, systemd, launchd, Docker Compose, and [`deploy/node.env.example`](deploy/node.env.example) are in [docs/node-cli.md](docs/node-cli.md). Workers flags are also in [deploy/cloudflare.md](deploy/cloudflare.md).

| Path | Start |
| --- | --- |
| 60-second `/setup` | [Quick start](#setup-quick-start) |
| `cf-init --deploy` | [CLI](#cli-path) |
| Node CLI | [docs/node-cli.md](docs/node-cli.md) |
| Protocol | [docs/protocol.md](docs/protocol.md) |
| Notification channel | [Receivers](#webhook-receiver) |

Node.js 22.6 or newer. `npm install`, then:

```sh
npm start -- init --yes \
  --t3-mcp-url https://mcp.example.invalid/t3 \
  --webhook-url https://hooks.example.invalid/routine \
  --webhook-secret replace-with-secret \
  --environment-id 00000000-0000-4000-8000-000000000000 \
  --skip-auth
npm start -- auth
npm start -- doctor --ping
npm start -- run
```

`npm start -- service install --apply` writes a user systemd or launchd unit. `npm start -- status` prints cursor age and outbox counts without secrets. `npm start -- replay` retries failed deliveries. Set `WEBHOOK_KIND` when the receiver is not Bearer. The variable table, flag list, and unit files are in [docs/node-cli.md](docs/node-cli.md).

## Limitations

- This bridge does not replace `t3_thread_wait` for a caller that can block on the launching turn.
- A wake starts the Routine or Automation. It does not inject text into the chat that launched the thread.
- The daemon does not merge, approve, deploy, or write to T3. Opt-in recipes under [`recipes/`](recipes/) are the only write path.
- `/mcp` returns 404 until the proxy is enabled. OAuth sign-in and the static bearer both require that switch. Set `MCP_PROXY_DENY_TOOLS` when you turn it on.
- Node polls. The Worker subscribes, then polls if the server has no webhook delivery. Neither runtime calls `events/stream`.

## Recipes

The bridge only delivers. The routine prompt decides what happens next.

| Recipe | Tier | Writes |
| --- | --- | --- |
| [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) | Default, read-only | Report only |
| [recipes/grok-bot-assist.md](recipes/grok-bot-assist.md) | Assisted decision | A recommendation a person approves |
| [recipes/grok-bot-autopilot.md](recipes/grok-bot-autopilot.md) | Opt-in autonomy | Guardrailed merge and `t3_thread_send` |
| [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) | Shareable companion | Guides setup. Stays read-only |
| [recipes/generic-webhook.md](recipes/generic-webhook.md) | Any Bearer receiver | Defined by that receiver |

<a id="deployment"></a>

## Deployment

| Runtime | Guide | Ingress |
| --- | --- | --- |
| Cloudflare Workers + DO SQLite | [`wrangler.toml`](wrangler.toml), [deploy/cloudflare.md](deploy/cloudflare.md) | `events/subscribe`, `*/25` renewal, poll fallback. `/setup` included |
| Linux systemd | [docs/node-cli.md](docs/node-cli.md), [`examples/systemd/t3-mcp-events-wake.service`](examples/systemd/t3-mcp-events-wake.service) | `events/poll` |
| macOS launchd | [docs/node-cli.md](docs/node-cli.md), [`examples/launchd/com.example.t3-mcp-events-wake.plist`](examples/launchd/com.example.t3-mcp-events-wake.plist) | `events/poll` |
| Docker / PaaS | [`Dockerfile`](Dockerfile), [`docker-compose.yml`](docker-compose.yml), [docs/node-cli.md](docs/node-cli.md) | `events/poll` |

| Mode | Where | What the caller does |
| --- | --- | --- |
| Default read-only sidecar | Node, systemd, launchd, Docker, or the Worker ingress above | Keeps its own T3 MCP session. This repo reads events and posts a wake |
| Optional `/mcp` proxy | `https://<worker>.<subdomain>.workers.dev/mcp` on the Worker only | OAuth 2.1 **Connect**, or a static bearer for scripts. The Worker forwards with the stored T3 token, applies `MCP_PROXY_DENY_TOOLS`, appends `t3_wake_register_channel` and `t3_wake_bind_thread`, and can bind a thread from `t3_thread_launch`, `t3_thread_send`, or `t3_wake_bind_thread` |

The proxy returns 404 until it is enabled. Header and status details are in [deploy/cloudflare.md](deploy/cloudflare.md).

## Further reading

- [docs/node-cli.md](docs/node-cli.md) — `init`, `doctor`, `service`, `cf-init`, `register`, `replay`, `status`, env file, systemd, launchd, Docker Compose
- [docs/protocol.md](docs/protocol.md) — MCP Events `2026-07-28`, SEP-3415 `events/subscribe`, notice classes, webhook JSON, dedup, cooldown, security model
- [deploy/cloudflare.md](deploy/cloudflare.md) — Worker routes, secrets, and the optional proxy
- [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) — shareable Grok Bot companion

## Tests

```sh
npm test
npm run typecheck
```

`npm test` uses in-process mocks and does not open a live network connection. After you deploy, use **Save & Send Test Wake** on `/setup`.

## Security

See [SECURITY.md](SECURITY.md) and the security model in [docs/protocol.md](docs/protocol.md). Report vulnerabilities in private. Tokens, `.env`, webhook secrets, and SQLite files stay off git.
