# Agent-facing text inventory

Base commit `265bb338952803a2e07047d1567c5b4499589287`. Sizes are bytes. "Now" is the pruned tree on this branch (contract tests included). Classes:

- **(a)** restates code or types. Delete the prose.
- **(b)** enforceable by a check. Add the check, then delete the prose.
- **(c)** judgment a test cannot settle. Keep only if it is short.

The classification was applied while slimming the files. This document records that pass. It does not add new prose back.

Code comments were sampled (`src/cf/mcp-oauth-server.ts` notes that storage is injected so the file stays free of `node:` imports; `src/request-signal.ts` notes Node 22 timer behavior). Those are constraints, not narration, and were left in place. No mass comment edit. `src/` behavior is unchanged.

## File sizes

| File | Base | Now | Treatment |
| --- | ---: | ---: | --- |
| README.md | 14387 | 1561 | (a)(b) removed; (c) bullets kept |
| README.zh-CN.md | 21222 | 939 | translation of the English page, not a second source |
| SECURITY.md | 1004 | 569 | (c) reporting path and on-disk secrets kept |
| docs/protocol.md | 15953 | 1176 | (a)(b) removed; six judgment bullets kept |
| docs/node-cli.md | 26972 | 1771 | (a)(b) removed; host-only command judgment kept |
| docs/config-reference.generated.md | 0 | 3157 | (b) generated from `src/**/*.ts` |
| deploy/cloudflare.md | 70567 | 1794 | (a)(b) removed; setup judgment kept |
| deploy/node.env.example | 4472 | 1692 | assignments kept; narrative comments cut |
| config.example.json | 1277 | 1277 | unchanged; loader parses it |
| wrangler.toml | 2597 | 2597 | comments kept; see below |
| recipes/generic-webhook.md | 11501 | 1602 | field tables removed; receiver contract kept |
| recipes/grok-bot-notify-only.md | 8065 | 8065 | product prompt; `init` copies the text fence |
| recipes/grok-bot-assist.md | 4305 | 4305 | same |
| recipes/grok-bot-autopilot.md | 6273 | 6273 | same |
| recipes/grok-bot-companion-template.md | 30729 | 27740 | narrative table and checklist removed; skill fences kept |
| examples/systemd/t3-mcp-events-wake.service | 1159 | 1159 | unchanged; parsed by the contract test |
| examples/launchd/com.example.t3-mcp-events-wake.plist | 1678 | 1678 | unchanged |

## Checks that replaced prose

All of these live in `test/agent-text-contract.test.ts` unless another test is named. `scripts/config-reference.ts` generates the key table. `npm test` already globs `test/*.test.ts`, and `.github/workflows/ci.yml` runs `npm test` and `npm run typecheck`. No new production dependency.

| Check | Supersedes |
| --- | --- |
| Worker value-import graph has no `from "node:` | README / cloudflare claims that the Worker does not use Node builtins. Type-only imports are not followed (`src/auth-state.ts` imports `Store` as a type). Direct `src/cf/**` bans already exist in the suite. |
| `renderConfigReference` equals `docs/config-reference.generated.md` | Hand-written env tables in README, node-cli, cloudflare, and `deploy/node.env.example` |
| Active lines of `deploy/node.env.example` and `config.example.json` load through `loadConfig` | "These keys exist" lists. `test/wake.test.ts` already loads `config.example.json`. |
| Backtick env tokens in markdown are keys the parsers read, plus a fixed allowlist | Invented env names in docs and recipe prompts |
| Relative markdown links and heading anchors resolve | Broken cloudflare anchor `#8-optional-mcp-proxy-mode-enable_mcp_proxytrue` |
| `extractRoutinePrompt` on the three presets matches `/untrusted/i` | Safety sentences that `init` actually copies. Companion, when present, must still contain `t3-wake-setup`, `t3-wake-triage`, and `untrusted`. |
| Dedup strings, `outboxDelayMs` steps, cooldown cap 4096 | Protocol and generic-webhook tables. `src/domain.ts`, `src/webhook.ts`, `src/loop.ts` |
| `postWake` 404 one try non-retryable, 500 two tries retryable, 302 one try non-retryable | Status-class tables |
| `GET /` 302 `/setup`; unauthenticated `POST /admin/sync` 401; `POST /mcp` 404 while the proxy is off; unknown path 404; login `text/plain` 415; origin mismatch 403; `*.internal` host 404 `{error:"not found"}` | Route tables in cloudflare.md. `src/cf/worker-core.ts`, `src/cf/index.ts` |
| Launchd plist sets `T3_WAKE_SUPERVISED=launchd`; systemd example and `renderService` set `RestartPreventExitStatus=2` | node-cli service chapter. `test/v02.test.ts` and `test/reliability.test.ts` already require the rendered unit's exit-2 exclusion. |
| `test/v08-node-channels.test.ts` requires the comment lines `# WEBHOOK_KIND=bearer` and `# WEBHOOK_CHAT_ID=` and forbids them as active assignments | Those two lines stayed |

Allowlist (not bridge config the parsers read): `ALERTS_WEBHOOK_SECRET`, `BRANCH_ALLOWLIST`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `ENVIRONMENT_ALLOWLIST`, `EXPECTED_HEAD_SHA`, `GROK_BOT_WEBHOOK_SECRET_ALERTS`, `PROJECT_ALLOWLIST`, `REPOSITORY_ALLOWLIST`, `REWORK_CAP`, `SECRET_FILE`. The alerts secret is a `secretEnv` example; the name is looked up dynamically (`env[name]`), so it is not in the static scan. Prompt placeholders and Wrangler credentials are not bridge keys.

## Statement groups

### README.md and README.zh-CN.md

| Section (base) | Class | Disposition |
| --- | --- | --- |
| Two layers / 双层架构 (poll vs subscribe, `/mcp` off) | (a) | Deleted. Code: `src/cf/worker-core.ts` route gate, `src/loop.ts` poll. One sentence remains in README because the product shape is the first thing a reader needs. |
| 60-second `/setup` steps, wrangler login, secret-filling walkthrough | (a)(b) | Deleted. Routes and status codes are pinned. Remaining judgment: leave Cloudflare secrets empty and open `/setup`. |
| Receivers table (ntfy, Discord, Slack, Feishu, Telegram, Grok) | (a) | Deleted. Channel code is `src/channels.ts`. |
| CLI command catalog | (a) | Deleted. Pointer to `docs/node-cli.md`. |
| Limitations: empty whitelist, cloud routine cannot read `REGISTRY_PATH`, untrusted wake, exit 2, admin vs MCP bearer, process does not merge | (c) | Kept, shortened, in both languages. |
| Recipes list and autopilot opt-in | (c) | Kept as one line. The prompt bodies stay in `recipes/`. |
| Deployment matrix and further reading | (a) | Deleted. Two links remain. |
| Tests / current status | (a) | Deleted. `npm test` is the status. |
| Chinese page repeating the English page | (a) | Replaced with the same facts in Chinese so the translation cannot drift into a second spec. |

### SECURITY.md

| Section | Class | Disposition |
| --- | --- | --- |
| Secrets on disk (0600, do not commit `.env` / tokens / `data/` / sqlite) | (c) | Kept. Mode 0600 is also what the writer does; the "do not commit" rule is not a test. |
| Webhook bodies `untrusted: true`; process does not merge, approve, or deploy | (c) | Kept. |
| Private advisory URL, no public issue, maintainer, what to include | (c) | Kept. This is a contact path, not a behavior. |

### docs/protocol.md

| Section | Class | Disposition |
| --- | --- | --- |
| MCP Events `2026-07-28`, SEP-3415, poll cursor | (a) | Deleted. `EVENTS_EXTENSION` and `PROTOCOL_REVISION` in `src/domain.ts`. |
| Notice taxonomy | (a) | Deleted. `src/notice.ts`. |
| Webhook JSON field tables and named-target precedence | (a)(b) | Deleted from this page. Precedence judgment that a receiver must apply is in `recipes/generic-webhook.md`. Loader: `src/config.ts`. |
| Idempotency, dedup strings, cooldown cap, rate limit | (b) | Pinned by the contract test. |
| Registration lifecycle | (a) | Deleted. `src/registration-state.ts`. |
| Snapshot and official settled share one inbox key; snapshot needs-input does not block a later official request | (c) | Kept. |
| Cooldown is in-memory, one hour, not the inbox; a cooled key returns to pending and is not posted | (c) | Kept. The 4096 cap is the test. |
| Second live `run` exits 1; `acquireInstanceLock` does not replace an unreadable lock; doctor may still call it stale | (c) | Kept. `src/lock.ts` refuses the steal. |
| 401/403 are not retried; exit 2; reauth alert at most one accepted POST per 24h and not an outbox row | (c) | Kept. Non-retry of 401 is also implied by the status-class test for 404/302 vs 500. |
| 200–299 means stored, not finished | (c) | Kept. |
| A `sending` row is claimed again after 300000 ms | (c) | Kept. The lease literal is still private in `src/loop.ts`, `src/store.ts`, `src/cf/sql-store.ts`, and `src/cf/worker-core.ts`. |

### docs/node-cli.md

| Section | Class | Disposition |
| --- | --- | --- |
| Requirements, receiver-kind matrix, configure key tables | (a)(b) | Deleted. Generated reference plus `loadConfig`. |
| False claim that `RETENTION_DAYS=0` prunes immediately | (a) | Deleted. `readBounded` minimum is 1. Code was not changed to match the old sentence. |
| False claim that the launchd example uses `RunAtLoad` false and `KeepAlive` false | (a) | Deleted. The plist sets `RunAtLoad` true and `KeepAlive`/`SuccessfulExit` false. |
| Authorize: 401/403 exits 2 and does not open a browser after the poll loop; terminal OAuth timeout exits 1; off a terminal, retries | (c) | Kept, short. |
| init / doctor / service / cf-init command essays | (a) | Deleted. `src/init.ts`, `src/doctor.ts`, `src/service.ts`, `src/cf-init.ts`. |
| register, status, replay essays | (c) | Two sentences kept: status does not print secrets or the raw cursor; replay does not use the outbox delay schedule. |
| Single-instance lock essay | (c) | The unreadable-lock sentence is on the protocol page. |
| systemd / launchd / Docker | (b)(c) | Exit 2 and `T3_WAKE_SUPERVISED=launchd` are checked. The "why" (KeepAlive must not loop, Docker `restart: "no"`) stays. |

### deploy/cloudflare.md

| Section | Class | Disposition |
| --- | --- | --- |
| Fastest path, CLI path, manual API token, wrangler var essays | (a)(b) | Deleted. Keys are generated. Remaining: deploy with secrets untouched, then `/setup`; cron `*/25` sits inside the 60-minute TTL. |
| Routes and security (cookie, PBKDF2, 409, 429, admin bypass) | (b)(c) | Status codes the contract test hits are not repeated as a table. Judgment kept: five failures then 429 before another PBKDF2; a correct password during the window stays 429; `ADMIN_SECRET` still signs in and is never the `/mcp` bearer. Matches `setupLogin` (admin check before `reserveLoginAttempt`) and `test/v08.test.ts`. |
| Channel kinds, extra channels, auto-discovery | (a)(c) | Cap 16 and "pending channel with no secret is skipped" kept. Kind catalogs deleted (`src/cf/channels.ts`, `MAX_EXTRA_CHANNELS`). |
| Admin HTTP API field tables | (a) | Deleted. Handlers in `src/cf/worker-core.ts`. |
| Ingress, reauthUrl conditions | (c) | reauthUrl rule moved to `recipes/generic-webhook.md` (Worker adds it only for https `PUBLIC_BASE_URL` with `ADMIN_SECRET` set; Node never adds it). |
| MCP proxy mode, OAuth server, policy, self-registration, tradeoffs | (a)(b) | Deleted. `/mcp` 404 while off is pinned. One sentence kept: with the proxy on and `MCP_PROXY_SECRET` unset, only MCP OAuth can call `/mcp`. `src/cf/mcp-proxy.ts` rejects the admin bearer. |
| What tests do not prove | (c) | Kept: `npm test` does not deploy and does not prove T3 can reach the Worker. |

### deploy/node.env.example, config.example.json, unit files

| Item | Class | Disposition |
| --- | --- | --- |
| Example assignments | (b) | Must parse. Narrative comments above each key deleted. |
| `# WEBHOOK_KIND=bearer` and `# WEBHOOK_CHAT_ID=` | (b) | Required by `test/v08-node-channels.test.ts`. Kept verbatim. |
| `GROK_BOT_WEBHOOK_SECRET_ALERTS` comment | (b) | Allowlisted dynamic `secretEnv` example. |
| config.example.json comments | (b) | File unchanged. `loadConfig` via `CONFIG_PATH` is in the contract test. |
| systemd `RestartPreventExitStatus=2`, launchd supervised env | (b) | Contract test. |
| wrangler.toml comments (workers.dev, preview URLs, cron, empty vars) | (c) | Left. `test/v08.test.ts` reads the structural lines, not the comments. Rewriting them would confound later ablation checkouts. |

### recipes/

| Item | Class | Disposition |
| --- | --- | --- |
| generic-webhook field encyclopedia | (a)(b) | Deleted. Dedup prefixes and status classes are pinned. |
| generic-webhook receiver contract (precedence, idempotency, retry, reauth is not an outbox row, minimal 202/401) | (c) | Kept. This is the contract a published receiver implements. |
| notify-only, assist, autopilot text fences | (c) | Unchanged. `src/init.ts` prints the first `text` fence. The contract test requires `untrusted` in that fence. Deleting the files would fail `npm test`. |
| Companion "How the One-Bot Flow Works" and "Pre-Publish Checklist" | (a) | Deleted. They restated the Worker flow. |
| Companion `t3-wake-setup` and `t3-wake-triage` fences, profile, routine prompt | (c) | Kept. Published bot skills. The contract test requires the skill names and `untrusted` when the file exists. |

## Not enforced

- Full prose inside the three preset fences and the companion skills. The only mechanical contract is the word `untrusted` (and the two skill names for the companion). Inventing more required phrases would freeze wording the product does not require.
- `HOME` is read in `src/service.ts` but has no underscore, so the key scanner skips it. It is not an agent-facing config key.
- Duplicate lease literal `300_000` in four TypeScript files. Centralizing it would change `src/`, which this audit does not do. The protocol page states the 300000 ms figure once.
