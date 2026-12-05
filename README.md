<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

**English** | [简体中文](README.zh-CN.md)

## What it is

A read-only bridge that turns T3 Code MCP Events into a wake. When a T3 thread finishes a turn, needs input or approval, or a watched pull request changes, the bridge POSTs a small untrusted JSON notice to the receiver you choose: **ntfy.sh, Discord, Slack, Feishu/Lark, Telegram, a Grok Bot Routine, Cursor Automations, or any Bearer JSON webhook**. The receiver then verifies the real state with `t3_thread_read`.

| Layer | Where it runs | What it does |
| --- | --- | --- |
| Control plane | Grok Bot (or any client) connected to T3 Code MCP | Drives work with `t3_thread_launch`, `t3_thread_send`, `t3_thread_wait`, and `t3_thread_read` |
| Wake bridge (this repo) | Cloudflare Worker, or a Node process (systemd, launchd, Docker) | Reads MCP Events `2026-07-28` (`io.modelcontextprotocol/events`) and sends a wake |

![Wake flow from a finished T3 Code thread through the Cloudflare Worker bridge to instant notifications](assets/wake-flow-preview.svg)

The Worker prefers SEP-3415 `events/subscribe` and falls back to `events/poll`. Node uses `events/poll`. Grok Bot MCP has no native MCP Events, and this repo calls no private Grok Bot API. The daemon never writes to T3. Field names, dedup, and the security model are in [docs/protocol.md](docs/protocol.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

<a id="setup-quick-start"></a>

## 60-second start (Cloudflare Worker)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

![T3 Wake Bridge setup page after a successful connect and test wake](assets/setup-preview.svg)

No terminal, no Node, no `wrangler`, and no Cloudflare secrets. Leave every variable on the Deploy form untouched.

1. Click **Deploy to Cloudflare**, change nothing, and click Deploy. If Cloudflare leaves you on the **Deployments** log, open **Overview** or **Domains** to find the `workers.dev` URL.
2. Open `https://<your-worker>.workers.dev`. It redirects to `/setup`. Create a setup password (8 or more characters). If the deployment sets `SETUP_CLAIM_CODE`, enter that code with the first password.
3. **Step 1.** Paste your T3 MCP URL, keep **Watch all threads** checked, click **Save & Connect T3**, and approve on the T3 page.
4. **Step 2.** Pick a receiver, then **Save & Send Test Wake**. The card says whether the test was accepted. ntfy needs only a topic, and Discord, Slack, and Feishu need only a URL.
5. Optional, **Step 3.** Turn on the `/mcp` proxy when a bot should connect through this Worker. In the bot, add `https://<worker>.<subdomain>.workers.dev/mcp` and click **Connect**. The consent page has an optional **Where should this bot's wakes go?** section: enter that bot's webhook there and approve. If Step 2 is already done and this bot owns no channel, open **Bots** and click **Use the default channel for this Bot**. That copies the default channel. Changing the default channel later does not update it. Threads the bot launches over `/mcp` wake that bot automatically. The **Bots** view on `/setup` lists each bot. **Revoke access** cuts its tokens and keeps it listed. **Delete bot** removes it and its channels.

`ADMIN_SECRET` is optional. Set it only to recover a forgotten setup password or to call `/admin/*` and `cf-init`. Routes, headers, and every `/setup` control are in [deploy/cloudflare.md](deploy/cloudflare.md).

## Choose your path

| Path | Pick it when | Start |
| --- | --- | --- |
| Cloudflare Worker + Grok Bot | You want no server to run and a Grok Bot to receive wakes | Deploy as above, then [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) for a guided setup bot (write mode off by default), or [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) for a plain routine |
| Node daemon | You prefer to run it yourself on Linux, macOS, or Docker | [docs/node-cli.md](docs/node-cli.md) |
| Generic webhook | Your receiver is ntfy, Discord, Slack, n8n, Cursor Automations, or your own HTTPS endpoint | [recipes/generic-webhook.md](recipes/generic-webhook.md) for the wake JSON, then pick the receiver kind on `/setup` or with `WEBHOOK_KIND` |

The Node path needs Node.js 22.6 or newer:

```sh
npm install
npm start -- init
npm start -- doctor --ping
npm start -- run
```

`init` writes an env file and can run the T3 authorization. `npm start -- service install --apply` installs a user systemd or launchd unit. A terminal deploy of the Worker is `npx wrangler login` then `npm start -- cf-init --deploy`. Flags and every command are in [docs/node-cli.md](docs/node-cli.md).

<a id="webhook-receiver"></a>

## Receivers

The Worker treats HTTP 200 through 299 as accepted and does not follow redirects. Bearer receivers get `Authorization: Bearer <secret>`. The other kinds get a short human-readable message.

| Receiver | Where to copy the value |
| --- | --- |
| **ntfy.sh** | ntfy app topic name or `https://ntfy.sh/<topic>`. No signup. Token optional |
| **Discord** | Channel, Integrations, Webhooks, copy the URL. No secret |
| **Slack** | Incoming Webhooks, copy the URL. No secret |
| **Feishu / Lark** | Group, Settings, Bots, Custom Bot, copy the URL. No secret |
| **Telegram** | @BotFather token and the chat id |
| **Cursor Automations** | Webhook trigger URL and Bearer secret from `https://cursor.com/automations` |
| **Grok Bot Routines** | Webhook trigger URL and secret from the Routine |
| **Any other Bearer JSON receiver** | `https` `POST` that accepts `Authorization: Bearer` and returns `2xx` |

## What the receiver does next

The bridge only delivers. The routine prompt decides what happens next.

| Recipe | Tier | Writes |
| --- | --- | --- |
| [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) | Default, read-only | Report only |
| [recipes/grok-bot-assist.md](recipes/grok-bot-assist.md) | Assisted decision | A recommendation a person approves |
| [recipes/grok-bot-autopilot.md](recipes/grok-bot-autopilot.md) | Opt-in autonomy | Guardrailed merge and `t3_thread_send` |
| [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) | Guided setup bot | Walks you through setup. Write mode off by default; a wake never writes |
| [recipes/generic-webhook.md](recipes/generic-webhook.md) | Any Bearer receiver | Defined by that receiver |

## Limitations

- The bridge does not replace `t3_thread_wait` for a caller that can block on the launching turn.
- A wake starts the Routine or Automation. It does not inject text into the chat that launched the thread.
- The daemon does not merge, approve, deploy, or write to T3. Writes live only in opt-in recipes. The Companion stays read-only until an operator changes its `Write mode: off` line to `on`, and a wake never writes.
- `/mcp` returns 404 until the proxy is enabled. Set `MCP_PROXY_DENY_TOOLS` when you turn it on.
- Wake JSON is untrusted. Verify with `t3_thread_read` before acting. A cloud routine cannot read the on-disk registry.

## Links

- [deploy/cloudflare.md](deploy/cloudflare.md): Worker routes, secrets, the `/setup` controls, and the optional `/mcp` proxy
- [docs/node-cli.md](docs/node-cli.md): `init`, `doctor`, `service`, `cf-init`, `register`, `replay`, `status`, the env file, systemd, launchd, Docker Compose
- [docs/protocol.md](docs/protocol.md): MCP Events, notice classes, webhook JSON, dedup, cooldown, security model
- [docs/config-reference.generated.md](docs/config-reference.generated.md): every setting the code reads
- [CHANGELOG.md](CHANGELOG.md): release notes
- [SECURITY.md](SECURITY.md): reporting a vulnerability. Tokens, `.env`, webhook secrets, and SQLite files stay off git

The repository is MIT. `package.json` keeps `"private": true`, so install from the GitHub repository URL.

```sh
npm test
npm run typecheck
```

`npm test` uses in-process mocks and does not open a live network connection. After you deploy, use **Save & Send Test Wake** on `/setup`.
