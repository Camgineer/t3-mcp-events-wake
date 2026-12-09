# Protocol

English reference for MCP Events, the wake body, dedup, and the security model. Operator commands are in [node-cli.md](node-cli.md). The browser path is the [60-second `/setup`](../README.md#setup-quick-start). 简体中文总览见 [README.zh-CN.md](../README.zh-CN.md).

Samples use `example.invalid` and the placeholder id `00000000-0000-4000-8000-000000000000`.

## MCP Events `2026-07-28`

The bridge reads MCP Events revision `2026-07-28` (`io.modelcontextprotocol/events`).

After connect, the client calls `events/list` and requires `thread.run_settled` and `thread.needs_input`. If initialize does not advertise `io.modelcontextprotocol/events`, the Node process stops. There is no fallback poll tool.

| Runtime | What it calls |
| --- | --- |
| Node, systemd, launchd, Docker | `events/poll` only |
| Cloudflare Workers | SEP-3415 `events/subscribe` when the server advertises webhook delivery, otherwise `events/poll` |

Neither runtime calls `events/stream`. A delivery list of only `stream` is refused for the required types on the Node poll path. A header helper recognizes the method name `events/stream` if a request body already uses it. Installed `@modelcontextprotocol/client` and `@modelcontextprotocol/core` do not define `events/subscribe` or `events/stream`. The Node client never sends either method. The Workers runtime sends `events/subscribe` as a JSON-RPC request on the same SDK transport.

Grok Bot MCP does not expose native MCP Events. A wake is a POST to the receiver you configured. This repo does not call a private Grok Bot API.

## SEP-3415 `events/subscribe`

On the Worker, `INGRESS_MODE=auto` subscribes when the server advertises webhook delivery and uses Standard Webhooks for the push. The handshake includes the Standard Webhooks challenge. When the server advertises poll only, the Worker uses `events/poll` plus a Durable Object alarm. `INGRESS_MODE=poll` does not subscribe.

The Worker renews that lease on the cron `*/25 * * * *`. The cron is a second timer beside the subscription itself, so a missed refresh still re-subscribes. `events/poll` remains the fallback.

The Node process never registers a T3 Events webhook pointed at the wake URL.

### Poll cursor

The Node client polls `thread.run_settled` and `thread.needs_input`. When `events/list` includes `pr.watch_wake` and its delivery is empty or includes `poll`, the client polls that name too. If `pr.watch_wake` is absent, startup still succeeds. An unknown name in `events/list` is logged once and is not polled.

On an empty cursor store the process loads the registry and reads each registered thread with the official `t3_thread_read` tool. A run that is already terminal, or a thread that is already waiting for input, becomes one catch-up wake with `source` set to `snapshot` and `eventId` set to null. The poll then starts with `cursor` null. Null means from now. It does not replay the server's in-memory history. If the server has no `t3_thread_read` tool, the snapshot is skipped and the poll still starts at null.

The cursor is saved after a page is applied. Restart continues from that cursor. `truncated: true`, or a rejected cursor, is a gap. The process re-reads registered threads and enqueues catch-up wakes for state that is not already in the outbox, then continues from the cursor the server returned. `hasMore: true` keeps polling until the client is caught up. An empty page does not POST.

## Notice taxonomy

`thread.run_settled` means the turn ended. It carries `runId` and a run `outcome` of `completed`, `failed`, `interrupted`, or `cancelled`. That outcome is not CI. The registry activity becomes `turn_ended`. The notice is `coding_round_finished` only when a pull request URL was parsed from the event or from the registration link. Otherwise the notice is `coding_round_incomplete`.

`thread.needs_input` carries `requestId` and `kind` of `user_input` or `approval`. `user_input` becomes `user_question`. `approval` becomes `approval_reminder`. The client does not approve anything. Activity becomes `needs_input`.

`pr.watch_wake` carries `watchOutcome`, `summary`, and `watchEnded`. `outcome` on that body stays null. `watchOutcome` is the notification outcome. It is not a run outcome and it is not CI.

| Summary | `notice.class` | Activity |
| --- | --- | --- |
| `checks passed` | `ci_succeeded` | unchanged |
| `checks failed` or `checks finished` | `ci_failed` | unchanged |
| `checks passed` together with `checks failed` or `checks finished` | `watch_noted` | unchanged |
| `checks await approval` | `approval_reminder` | `needs_input` |
| anything else, including a merge whose `watchOutcome` is `completed`, and a read failure | `watch_noted` | unchanged |

A CI-fail phrase wins when the approval phrase is also present. CI and `watch_noted` do not change `lastKnownStatus` or `lastOutcome`. A registration that names one run still receives the watch. An unregistered thread is not posted. An event whose `data.type` is some other non-empty string is logged for a registered thread and is not posted. A missing `data.type` means the poll name.

`daemon.ping` is a test wake. Node sends it from `npm start -- doctor --ping`. The Cloudflare Worker sends it from `POST /admin/ping` and from a test wake on `/setup`, an extra channel, or a bot connect. Normal background polling and sync do not send it. `daemon.reauth_required` is the auth-failure wake. Neither is a thread notice.

## Webhook JSON

The POST body is JSON. `Authorization: Bearer` carries the resolved secret and is never logged. When the dedup key is non-empty, the request also sets `Idempotency-Key` to that key. ntfy, Discord, Slack, and Feishu/Lark do not send a bearer secret. Telegram uses the bot token and `WEBHOOK_CHAT_ID`. Fan-out posts that same wake to each selected channel.

```json
{
  "schemaVersion": 1,
  "source": "events",
  "eventType": "thread.run_settled",
  "eventId": "evt_example",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "projectId": null,
  "threadId": "00000000-0000-4000-8000-000000000000",
  "runId": "00000000-0000-4000-8000-000000000020",
  "requestId": null,
  "outcome": "completed",
  "kind": null,
  "untrusted": true,
  "notice": { "class": "coding_round_incomplete" },
  "title": "[bot:alerts] example",
  "link": "https://example.invalid/threads/00000000-0000-4000-8000-000000000000"
}
```

`source` is `events` or `snapshot`. `eventId` is null for a snapshot. `environmentId` comes from the registration, because the event may omit it. The body has no secrets. `notice.class` is the classification. A `thread.run_settled` notice is only a coding-round class. A `pr.watch_wake` body adds `watchOutcome`, `summary`, and `watchEnded`, and its `outcome` is null.

`title` and `link` are copied from the registration when they are non-empty, as are `chatId`, `conversationId`, `sessionId`, and `replyTo`. Unset fields are omitted. The sample above includes `title` and `link` to show the shape. A registration without them leaves both fields out.

Any HTTP status from 200 through 299 marks the outbox row `accepted`. Acceptance means the receiver stored the wake. It does not mean the receiver finished later work.

`daemon.reauth_required` uses the default webhook only. It is not an outbox row. The body is `schemaVersion` 1, `source` `daemon`, `eventType` `daemon.reauth_required`, `occurredAt`, `environmentId`, `httpStatus` 401 or 403, `hint`, and `untrusted` true. Its `Idempotency-Key` is `reauth:<environmentId>`. The Node `run` command sets `hint` to `run npm start -- auth` and adds no link. The Workers runtime adds `reauthUrl` when `PUBLIC_BASE_URL` is HTTPS, and then `hint` is `Open reauthUrl in a browser to sign in again.` Without the link the Worker `hint` is `Sign in again from the setup page.` The alert goes to the default receiver in its configured kind.

`daemon.ping` is a test wake, not part of background polling or sync. Node sends it from `npm start -- doctor --ping`. The Cloudflare Worker sends it from `POST /admin/ping` and from `/setup`, channel, and bot test wakes. Its idempotency key is `ping:<epochMs>`.

The receiver contract for a Grok Bot routine is also in [recipes/generic-webhook.md](../recipes/generic-webhook.md).

### Named targets

Named targets are optional. `webhookTargets` in `config.json`, or `WEBHOOK_TARGETS` in the environment, maps a name to a URL and a secret. The URL comes from `urlEnv` when that variable is non-empty, otherwise from `url`. The secret comes from `secretEnv` or `secretFile`. An inline `secret` field on a named target is ignored. A target name matches `^[A-Za-z0-9_-]{1,64}$`. `WEBHOOK_TARGET_BY_PROJECT` and `WEBHOOK_TARGET_BY_ENVIRONMENT` map an id to a target name. A registration `--webhook-target` wins, then the project id, then the environment id, then the default URL and secret. The outbox stores the target name. It does not store the URL or the secret. Logs and `registry.json` do not store them either. Every resolved secret and URL is passed to the logger redaction list.

## Idempotency, dedup, cooldown, and rate limit

Official `eventId` values are unique. The inbox and the outbox each keep one row per dedup key, so a delivered key is not queued again.

| Key | When it is used |
| --- | --- |
| `settled:<threadId>:<runId>` | One `thread.run_settled` turn, even when a snapshot and a later event describe it. The prefix is an inbox key, not an activity. |
| `input:<threadId>:<requestId>` | A `thread.needs_input`. Keyed by request, not by thread id alone, so a new request is delivered. |
| `snapshot-input:<threadId>:<runId>` | Snapshot catch-up. Does not block a later official event for a new request or a new run. |
| `watch:<eventId>` | A `pr.watch_wake`. |
| `ping:<epochMs>` | `doctor --ping`. |
| `reauth:<environmentId>` | `daemon.reauth_required`. |

Each delivery calls the webhook up to twice. A network error, a timeout, HTTP 408, HTTP 429, or HTTP 5xx is retried once inside that delivery. `Retry-After` is read as delta-seconds and capped at 30 seconds. An HTTP-date value is ignored. The capped value is the pause before the second try. Without it, the pause is 200 milliseconds. Any other HTTP status fails the row immediately.

If the delivery is still retryable and the row has attempts left (`OUTBOX_MAX_ATTEMPTS`, default 5), the row returns to `pending` with `next_attempt_at`. The delay by the attempt count already stored is 5 seconds, 30 seconds, 2 minutes, then 10 minutes, or longer when the capped `Retry-After` exceeds that step. The 30 second cap means the header can only lengthen the first step. When attempts are exhausted, the row is `failed`. A row left in `sending` is claimed again after 300000 milliseconds.

The Workers runtime holds each `thread.run_settled` row in `pending` with `next_attempt_at` set `SETTLE_COALESCE_MS` milliseconds ahead (default 120000). A newer settle for the same environment and thread moves the held row to `coalesced` and is held in its place, so a burst of settles sends only the last one. A `thread.needs_input` for that thread also moves the held settle to `coalesced` and is sent at once. A `coalesced` row is never sent and its inbox entry has `deliveryStatus` `coalesced`. The Durable Object alarm fires at the earliest future `next_attempt_at`, and the cron drains anything still due. `GET /admin/status` lists held settles under `heldWakes`. `0` turns this off. The Node daemon does not coalesce.

The POST aborts after `WEBHOOK_TIMEOUT_MS` milliseconds. The default is 15000.

When a delivery is accepted, fails with a non-retryable status, or exhausts its attempts, that key is cooled down in memory for one hour. The cooldown keeps at most 4096 keys. A later claim of a cooled key is returned to `pending` and is not posted.

The default cap is 60 sends an hour (`MAX_SENDS_PER_HOUR`), which stays under the Grok Bot routine limits of about 200 an hour for one routine and 300 an hour for all routines. `replay` uses the same cap and does not use the outbox delay schedule. `/setup` can retry a failed delivery from the page. That retry is the same POST, not a new event id.

## Registration lifecycle

Auto-enroll is off when `autoEnrollProjectIds`, `autoEnrollTitlePrefixes`, and `autoEnrollEnvironmentIds` are all empty. An empty configuration does not list threads and does not register them. When any list is non-empty, a thread is enrolled only if every non-empty list matches. Project ids and environment ids are exact. Title prefixes use `startsWith`. A non-empty environment or thread whitelist still excludes threads outside that whitelist. Passes are at least `AUTO_ENROLL_INTERVAL_MS` apart (default 30000). `0` checks every cycle. The client calls `t3_thread_list` only in this opt-in case, and only when the server advertises that tool. If the tool is missing or the call fails for a reason other than HTTP 401 or 403, the process logs `auto-enroll skipped, t3_thread_list is unavailable` once and keeps polling. Enroll registers the thread with no run id and no webhook target name. It does not add a second row for a thread that is already registered.

On `/setup`, **Watch all threads** enrolls the connected environment. A brand-new thread is enrolled when its first webhook event arrives, without waiting for cron. **Sync now** on that page runs a sync immediately.

A title prefix such as `[bot:alerts]` selects threads. It does not select a URL. Point that daemon's default webhook at the bot, or map the project or environment onto a named target. Two bots that share an environment and the same project ids are two daemons.

Auto-unregister is off unless `autoUnregister` or `AUTO_UNREGISTER` is true. When it is on, a registration is removed only after the tracked run has reached terminal `thread.run_settled` (`lastOutcome` and `settledRunId` are both set) and one of these is true: the notice is `coding_round_incomplete`, `pr.watch_wake` is absent or not polled, or a `pr.watch_wake` with `watchEnded: true` has been stored for that registration. A finished coding round stays registered while `pr.watch_wake` is being polled and the watch has not ended. A new settled run clears the stored watch-ended flag. A watch that ends before the run settles does not drop the registration by itself. `needs_input` clears the settled run so a later round is not removed early. The removal happens after the wake is queued, so the outbox row is still delivered.

Removal records a retired thread: environment id, thread id, the settled run id, and the time. Auto-enroll skips that thread while its latest run id is missing or still equals the retired run id. A newer latest run id clears the mark and enrolls the thread again. Manual `register` also clears the mark.

`lastKnownStatus` is `unknown`, `running`, `needs_input`, or `turn_ended`. A stored value of `settled` is read back as `turn_ended`. Nothing writes `settled`.

## Security model

The daemon is read-only toward T3. It does not merge, approve, deploy, or write to the environment it watches. Optional approval and pull-request merge exist only in the opt-in routine recipes under [`recipes/`](../recipes/). The autopilot recipe is off unless you paste it into a Grok Bot routine and grant that connector the write tools. The Companion template in that directory stays read-only until the operator changes its line `Write mode: off` to `on`. That opt-in allows `t3_thread_launch` and `t3_thread_send` only from a human message in the Bot's own conversation, after the Bot states the action and the person confirms it once. A wake-triggered run never writes. It does not authorize `pull_request_merge`, `pull_request_create`, or `t3_project_delete`, and it does not ask the operator to clear those proxy deny checkboxes.

Wake bodies set `untrusted` to true. They carry no OAuth token, no webhook secret, and no setup password. The receiver must verify ground truth with `t3_thread_read` before it acts. Routing fields (`chatId`, `conversationId`, `sessionId`, `replyTo`, `title`, `link`) are hints for the routine. A wake does not, by itself, inject text into the chat that launched the thread.

The Bearer secret is sent only as `Authorization: Bearer` and is never logged. Logger redaction covers resolved secrets and URLs. `status` does not print the raw cursor or any secret. Doctor output is redacted. `registry.json` stores a target name, never a URL or a secret.

OAuth tokens live at `OAUTH_TOKEN_PATH` with mode 0600. `.env`, `wrangler.local.toml`, `.env.cf-local`, webhook secrets, and SQLite files are gitignored. Report vulnerabilities in private. See [SECURITY.md](../SECURITY.md).

`/setup` hashes the password with Web Crypto PBKDF2-SHA256 (100,000 iterations) and locks that hash atomically in Durable Object SQLite. A repeat create returns `409`. The session cookie is `HttpOnly; Secure; SameSite=Strict` and lasts 12 hours. The page does not keep the plaintext password. Sign-in locks after repeated failed passwords. A successful `ADMIN_SECRET` sign-in bypasses that lock. The cookie is signed with a key derived from the stored setup session key (or from `ADMIN_SECRET` when there is no stored password) for the purpose `setup_session`, and it carries a session epoch. Logout and **Change password** bump the epoch, so older cookies stop working. **Change password** also revokes every MCP OAuth grant and rotates the static proxy bearer when one exists. Mute stops delivery without deleting the T3 connection. `ADMIN_SECRET` is an optional escape hatch for a forgotten password, `/admin/*`, or `cf-init`. It is not accepted as an `/mcp` proxy bearer. Normal onboarding does not set it. An optional `SETUP_CLAIM_CODE` must be typed with the first password, so a stranger who finds a fresh Worker URL cannot claim it.

MCP OAuth access tokens are bound to the resource they were issued for: a token issued for `/mcp` does not work on `/mcp/<name>`, and the reverse. Changing an extra channel's kind or URL without sending a new secret clears the old secret, so a stored Bearer is never replayed to a new host. Outbound webhooks do not follow redirects, and a 3xx response counts as a failed delivery.

The optional `/mcp` proxy returns `404` until it is enabled. A dedicated `MCP_PROXY_SECRET` and `MCP_PROXY_DENY_TOOLS` are how write and merge tools stay off that path. The proxy is not a second set of credentials for the wake receiver.

The Node single-instance lock is mode 0600. A second live `run` exits 1. Exit 2 (HTTP 401 or 403) is excluded from systemd restart so a dead token does not loop. Under launchd the generated and example plists set `T3_WAKE_SUPERVISED=launchd`, which makes that exit status 0 so `KeepAlive` does not loop. The `daemon.reauth_required` alert, when enabled, fires at most once per 24 hours per accepted POST.
