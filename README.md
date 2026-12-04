# t3-mcp-events-wake

**English** | [简体中文](README.zh-CN.md)

Read-only bridge from T3 Code MCP Events to a wake (ntfy, Discord, Slack, Feishu/Lark, Telegram, a Grok Bot routine, or any Bearer JSON webhook). Node polls with `events/poll`. The Worker uses SEP-3415 `events/subscribe` when the server advertises webhook delivery, and otherwise polls. `/mcp` stays off until it is enabled.

Node.js 22.6 or newer. `npm test` and `npm run typecheck`. There is no build step. `package.json` stays `"private": true`. The license is MIT.

Keys the process reads are generated in [docs/config-reference.generated.md](docs/config-reference.generated.md). Routes, dedup keys, retry delays, and the cooldown cap are pinned by `test/agent-text-contract.test.ts`.

Judgment those checks do not encode:

- An empty whitelist watches explicit registrations only. It does not mean every event.
- A cloud routine cannot read `REGISTRY_PATH`. Wake JSON is untrusted. Call `t3_thread_read` before acting on it.
- Exit status 2 means re-authorization. Supervisors must not restart on that status. See [SECURITY.md](SECURITY.md).
- `ADMIN_SECRET` still signs in during setup-login lockout. It is not accepted as the `/mcp` bearer.
- Prompts under [recipes/](recipes/) are the bot. This process does not merge, approve, or deploy. Autopilot is opt-in.

Deploy by leaving every Cloudflare secret empty and opening `/setup`, or run `npm start -- cf-init --deploy`. Worker notes: [deploy/cloudflare.md](deploy/cloudflare.md). Node commands: [docs/node-cli.md](docs/node-cli.md).
