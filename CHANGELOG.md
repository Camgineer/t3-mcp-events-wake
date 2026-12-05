# Changelog

Behavior notes per release. Setup and reference docs describe only the current behavior: [README.md](README.md), [deploy/cloudflare.md](deploy/cloudflare.md), and [docs/node-cli.md](docs/node-cli.md).

## v0.9.2

Pre-OSS hygiene, a public health check, registration clears, and Worker robustness.

- Removed the private `audit/` notes from the repository.
- `GET /healthz` returns `200` `{"ok":true}` with no auth and no config. Other methods are `404`.
- `POST /admin/register` clears a routing field when the body sends `null`. Omitting the field still keeps the stored value. Other writers still keep a stored value when they pass null.
- The Docker image includes `recipes/` so `init` can read the templates.
- Node `RETENTION_DAYS` is `1` to `3650`. Docs no longer say `/mcp` falls back to `ADMIN_SECRET`. `daemon.ping` covers Node `doctor --ping` and Worker test wakes. Background polling and sync do not send it.
- A whitespace-only setup password change is rejected. The OAuth consent page does not echo a wake secret back into the retry form. Expired `mcp_oauth_spent` rows are pruned, and deleting a client deletes its spent rows.
- The MCP client version is `0.9.2`. `cf-init` writes `workers_dev = true` and `preview_urls = false`.

## v0.9.1

Secret-less channel pre-registration, bot usability on the Worker, security hardening, and Node runtime reliability.

### Bot usability (Cloudflare Worker)

- Secret-less pre-registration. A bot calls `t3_wake_register_channel` without `webhookSecret`. The result has `needsSecret: true` and `setupUrl`. The person pastes only the secret into the **Needs secret / 待补密钥** card on `/setup` and clicks **Save & Test / 保存并测试**. A pending channel is skipped by fan-out and by project or title routing until the secret is saved. A later call without `webhookSecret` keeps a saved secret.
- The OAuth consent page has an optional section, **Where should this bot's wakes go?** Approving creates a wake channel owned by that OAuth client, named from the client's name. Threads that client launches over `/mcp` route to it automatically, with no `t3_wake_bind_thread` call. `/mcp/<name>` stays for scripts that use the static bearer. Grok Bot's Secret sandbox still stops a bot from passing its Routine's Bearer into a tool argument, so the person types the secret in the browser.
- New synthetic MCP tools `t3_wake_inbox`, `t3_wake_ack`, and `t3_wake_status`. An OAuth caller sees only the channels it owns. Inbox items are untrusted, so verify with `t3_thread_read`. Thread wakes through an extra channel carry `launchedBy` and any `chatId`, `conversationId`, `sessionId`, and `replyTo`.
- `/setup` has a **Bots** view with copy controls for the Environment ID and the bot MCP URL. **Revoke access** revokes tokens only and the client stays listed. **Delete bot** (`POST /setup/api/bots/delete`) removes the client and the channels it owns.
- One click for a solo Bot whose default channel already works. **Bots** shows **Use the default channel for this Bot / 让这个 Bot 使用默认通道** when that OAuth client owns no channel. `POST /setup/api/bots/adopt-default` copies kind, URL, secret, and chat context from the effective default channel onto one extra channel owned by that client (`fanOut: false`). The copy is a snapshot: changing the default channel later does not update it. The secret stays on the Worker. `t3_wake_status` for that caller returns `ownsChannel: false`, `defaultChannel` (`configured` and host only), and `nextSteps` that name the button. `t3_wake_inbox` returns an empty list and the same instruction.
- The send budget is counted per target. Failed attempts have a separate per-target hourly failure budget. A target that has used up either budget leaves its own rows pending and does not block other targets.
- `t3_thread_read` is no longer treated as an auto-register tool, so reads pass through without creating registrations.
- Companion write mode. The published prompt stays read-only until the operator changes the line `Write mode: off` to `on`. On allows `t3_thread_launch` and `t3_thread_send` only from a human message in that Bot's conversation, after one confirmation per action. A wake or a Routine run never writes. `pull_request_merge`, `pull_request_create`, and `t3_project_delete` stay denied. Threads launched over that Bot's `/mcp` connection route wakes back to it, and `t3_wake_inbox` is the catch-up list when the person returns.

### Security hardening (Cloudflare Worker)

- Optional `SETUP_CLAIM_CODE` must accompany the first setup password.
- Password change revokes every MCP OAuth grant, rotates the static proxy bearer when one exists, and bumps the session epoch. Logout bumps the epoch too, so a copied cookie stops working.
- The setup session cookie is signed with a key derived for the purpose `setup_session` and carries the epoch. Reauth links use their own purpose key.
- `ADMIN_SECRET` is not accepted as an `/mcp` proxy bearer, and the static proxy secret no longer falls back to it. A correct `ADMIN_SECRET` bypasses the login lock. Failed `/admin/*` bearers share the setup lockout.
- OAuth access tokens last 1 hour and are bound to the resource they were issued for. A spent refresh token revokes its token family. Dynamic client registration is rate limited, and a client with a live token is not evicted.
- A channel update that changes its kind or URL without a new secret drops the saved secret. OAuth proxy callers can change only channels they own.

### Node runtime reliability

- Webhooks do not follow redirects, and in-flight wakes are aborted on shutdown.
- Polling continues through session loss, drain stalls, and duplicate wakes.
- Numeric settings from the environment and the config file are range-checked.
- The single-instance lock is stolen only when stale. An unreadable OAuth token file is refused, not wiped. The registry and SQLite files are written with mode 0600.
- The generated launchd plist and the example plist set `T3_WAKE_SUPERVISED=launchd`, so a re-authorization stop exits 0 and does not loop. systemd keeps `RestartPreventExitStatus=2`.
- The reauth alert goes through the configured receiver kind.
- MCP URL secrets are redacted in logs, and `cf-init` pins the Wrangler version it runs.

### Code health

- `src/cf/worker-core.ts` is split into focused modules, and the setup API routes and their POST allow-list are one route table.
- Test files are named by feature instead of by release.
- CI runs on Node 22 and 24, bundles the Worker with a `wrangler deploy --dry-run` at the pinned Wrangler version, and runs `npm run lint` (Biome, correctness and suspicious rules only, no formatting).

## v0.9.0

- `/mcp` is an MCP OAuth 2.1 server (RFC 9728, RFC 8414, dynamic client registration, PKCE `S256`). Grok Bot and other OAuth clients add `https://<worker>.<subdomain>.workers.dev/mcp` and click **Connect**, with no hand-written `Authorization` header. Each client token can be revoked on its own. Scripts and CLIs keep the static bearer.
- Extra channels can route by `projectIds` or `titlePrefixes`, so several bots share one Worker with the proxy left off.
- Step 3 names the deny-list tools in plain language. The Companion template stays read-only.

## v0.8.0

- Setup-password login lockout.
- The `*/25` cron renews the subscription lease as a second timer beside the subscription itself.
- Multi-channel fan-out, with up to 16 extra channels.
- `/setup` controls to mute, change the password, retry a failed delivery, and sync now.
- Bot self-registration on the shared `/mcp` proxy.
- The Node CLI supports the same six receiver kinds as `/setup`.
