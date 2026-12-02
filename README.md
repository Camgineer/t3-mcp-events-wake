<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

Read-only poller that turns T3 Code MCP Events into a Bearer JSON wake.

The repository is open source under the MIT license. `package.json` keeps `"private": true`, so npm does not publish this package. Install from the `repository` URL in `package.json`.

Two layers work together:

| Layer | Where it runs | What it does |
| --- | --- | --- |
| Control plane | Grok Bot, connected to T3 Code MCP | Drives an agent with `t3_thread_launch`, `t3_thread_send`, `t3_thread_wait`, and `t3_thread_read` |
| Async wake bridge (this repo) | A small Node process beside your config | Polls MCP Events revision `2026-07-28` (`io.modelcontextprotocol/events`) and POSTs a wake to a Grok Bot webhook routine, or to any generic Bearer JSON receiver |

Grok Bot MCP does not yet expose native MCP Events or subscriptions. This daemon is the bridge. A wake is a signal to the routine you configured.

## Limitations

- The daemon does not replace `t3_thread_wait`. A caller that can block on the launching turn should keep waiting on that tool.
- The POST wakes the webhook routine. It does not, by itself, inject the event into the chat that launched the thread. Routing fields (`chatId`, `conversationId`, `sessionId`, `replyTo`, `title`, `link`) are carried through for the routine. This repo does not call a Grok Bot API.
- The daemon does not merge, approve, deploy, or write to the T3 environment it watches. Optional approval and pull-request merge exist only in the opt-in routine recipes under [`recipes/`](recipes/). The autopilot recipe is off unless you paste it into a Grok Bot routine and grant that connector the write tools.
- `events/subscribe` and `events/stream` are not called. Poll-only is the whole client.

## Requirements

Node.js 22.6 or newer. Install dependencies with `npm install`.

`package.json` exposes a `bin` named `t3-mcp-events-wake`. The file `bin/t3-mcp-events-wake.js` starts `src/cli.ts` with `--experimental-strip-types`. `npm start` still works. HTTP and OAuth use `@modelcontextprotocol/client`. Event methods are official JSON-RPC on that transport. This repo does not depend on an unpublished Events client API.

## Configure

Copy `.env.example` to `.env` and replace the placeholders. `CONFIG_PATH` may point at a JSON file with the same settings. Environment variables win over the file. Copy `config.example.json` to `config.json` when you want that file. `config.json` is gitignored.

The process does not read `.env` by itself. When the values live in `.env`, start with `node --env-file=.env --experimental-strip-types src/cli.ts`. `npm start` does not add `--env-file`. systemd `EnvironmentFile`, launchd `EnvironmentVariables`, and Compose `env_file` inject real environment variables, which the process does read.

Paths resolve from the process working directory. The tool does not read a home directory.

Boolean flags accept `1`, `true`, and `yes`. Any other string is false. Comma lists split on commas and drop empty pieces.

`auth` requires `T3_MCP_URL`. `run` and `replay` also require a webhook URL, a webhook secret, and `ENVIRONMENT_ID`. The error text names `GROK_BOT_WEBHOOK_URL` and `GROK_BOT_WEBHOOK_SECRET`. The generic aliases satisfy those checks when they resolve to a non-empty value.

| Variable | Role |
| --- | --- |
| `CONFIG_PATH` | Optional JSON file. Environment variables win over the file |
| `T3_MCP_URL` | Streamable HTTP MCP URL copied from T3 Settings |
| `OAUTH_TOKEN_PATH` | Local token file. Mode 0600. Default `./data/oauth-tokens.json` |
| `OAUTH_CALLBACK_PORT` | Localhost port for the OAuth callback. Default 8787 |
| `OAUTH_REDIRECT_URL` | Redirect URL, normally `http://127.0.0.1:<port>/callback` |
| `OAUTH_TIMEOUT_MS` | How long a terminal waits for the browser callback. Default 600000 |
| `MCP_REQUEST_TIMEOUT_MS` | MCP HTTP request timeout in milliseconds. Default 30000 |
| `WEBHOOK_TIMEOUT_MS` | Webhook POST timeout in milliseconds. Default 15000 |
| `GROK_BOT_WEBHOOK_URL` | Wake URL. Wins over `WEBHOOK_URL` and the config file |
| `WEBHOOK_URL` | Generic alias, used when `GROK_BOT_WEBHOOK_URL` is unset |
| `GROK_BOT_WEBHOOK_SECRET` | Bearer secret. First in the secret chain |
| `GROK_BOT_WEBHOOK_SECRET_FILE` | Secret file, used when the Grok secret variable is unset |
| `WEBHOOK_SECRET` | Generic secret alias |
| `WEBHOOK_SECRET_FILE` | Generic secret file. Then the config file's `webhookSecretFile`, then `webhookSecret` |
| `DATABASE_PATH` | SQLite file. Default `./data/wake.sqlite` |
| `REGISTRY_PATH` | Operator registry JSON. Default `./data/registry.json` |
| `ENVIRONMENT_ID` | Environment id copied onto every wake |
| `WHITELIST_ENVIRONMENT_IDS` | Comma list. Empty means registrations only |
| `WHITELIST_THREAD_IDS` | Comma list. Empty means registrations only |
| `WHITELIST_RUN_IDS` | Comma list. Empty means registrations only |
| `WORKFLOW_RUN_IDS` | Optional poll filter. Not a run-id whitelist |
| `POLL_INTERVAL_MS` | Wait when the server omits `nextPollMs`. Default 3000 |
| `POLL_MIN_INTERVAL_MS` | Floor for that wait. Default 1000 |
| `POLL_MAX_EVENTS` | Page size passed to `events/poll`. Default 50 |
| `POLL_MAX_AGE_MS` | Optional `maxAgeMs`. Omit it to leave the field off the request |
| `INCLUDE_SUBAGENT_CHILDREN` | Default false. Subagent children are dropped unless this is true |
| `MAX_SENDS_PER_HOUR` | Send cap. Default 60 |
| `WEBHOOK_TARGETS` | Optional JSON object of named targets. Replaces `webhookTargets` from the file when set and non-empty |
| `WEBHOOK_TARGET_BY_PROJECT` | Optional `projectId=target` pairs |
| `WEBHOOK_TARGET_BY_ENVIRONMENT` | Optional `environmentId=target` pairs |
| `AUTO_ENROLL_PROJECT_IDS` | Opt-in project ids. Empty does not enroll every thread |
| `AUTO_ENROLL_TITLE_PREFIXES` | Opt-in title prefixes. Matched with `startsWith` |
| `AUTO_ENROLL_ENVIRONMENT_IDS` | Opt-in environment ids |
| `AUTO_ENROLL_INTERVAL_MS` | Minimum gap between auto-enroll passes. Default 30000. `0` checks every cycle |
| `AUTO_UNREGISTER` | `true` removes a finished registration. Default false |
| `OUTBOX_MAX_ATTEMPTS` | Delivery attempts for one outbox row before it is marked failed. Default 5 |
| `STARTUP_RECONNECT_MAX_ATTEMPTS` | Extra connects after a transient failure when stdin is not a terminal. Default 5. `0` disables them |
| `REAUTH_ALERT_ENABLED` | POST one `daemon.reauth_required` wake on HTTP 401 or 403. Default false |
| `RETENTION_DAYS` | Delete accepted outbox rows, and their inbox rows, older than this many days. Default 30. Pending, sending, and failed rows stay. `0` prunes accepted rows older than the current time |

Webhook URL precedence is `GROK_BOT_WEBHOOK_URL`, then `WEBHOOK_URL`, then the config file. Secret precedence is `GROK_BOT_WEBHOOK_SECRET`, then `GROK_BOT_WEBHOOK_SECRET_FILE`, then `WEBHOOK_SECRET`, then `WEBHOOK_SECRET_FILE`, then the config file's secret file, then the config file's secret string.

An empty whitelist does not mean all events. Only explicit registrations are watched, and a non-empty whitelist narrows those registrations further.

`.env`, token files, and SQLite files are gitignored. Example files use placeholder hosts and placeholder secrets only.

## Authorize

1. In T3, open Settings and copy the MCP URL into `T3_MCP_URL`.
2. Run `npm start -- auth`.
3. When stdin is a terminal, the process prints an authorization URL and listens on `127.0.0.1` for the callback. Open the URL and approve access.
4. Tokens are stored at `OAUTH_TOKEN_PATH` with mode 0600. The command prints `auth ok`.

When stdin is not a terminal, `auth` and the initial `run` connect do not open a browser and do not wait for a callback.

Logs contain the authorization URL only. They do not contain the callback code, tokens, the code verifier, or the webhook secret.

After connect, the client calls `events/list` and requires `thread.run_settled` and `thread.needs_input`. If initialize does not advertise `io.modelcontextprotocol/events`, the process stops. There is no fallback poll tool.

HTTP 401 or 403 exits with status 2. The process does not retry those statuses. It stores `auth_status=reauth_required`, `auth_error_status`, and `auth_error_at` in the SQLite `meta` table. `npm start -- status` prints that state and the hint `run npm start -- auth`. The same hint is written to stderr. No token is printed. A successful `auth`, or a successful `run` connect that finishes `events/list`, sets `auth_status` to `ok` and clears the error fields. When stdin is a terminal, the initial `auth` or `run` connect prints an authorization URL and waits up to `OAUTH_TIMEOUT_MS`. If that wait ends without a callback, the process exits with status 1. After the poll loop has started, 401 or 403 stops the process with status 2 and does not open a browser.

When `REAUTH_ALERT_ENABLED` is true, `run` POSTs one `daemon.reauth_required` body to the default webhook before exiting 2. An accepted POST suppresses the next alert for 24 hours. A failed POST does not. The `auth` command does not send this alert. Details are in [recipes/generic-webhook.md](recipes/generic-webhook.md).

When stdin is a terminal, a timeout, a network error, or HTTP 408, 429, or 5xx on the initial connect exits with status 1. When stdin is not a terminal, those transient failures retry `STARTUP_RECONNECT_MAX_ATTEMPTS` times (default 5). The wait starts at 1000 milliseconds and doubles, and it never exceeds 30 seconds. `0` disables the extra attempts. After they are exhausted, the process exits with status 1.

Inside the poll loop, a call that returns HTTP 408, HTTP 429, HTTP 5xx, or that times out, is tried up to 5 times. After a failed try, the process waits 500 milliseconds. That wait doubles after each later failure, and the wait never exceeds 30 seconds. When the 5 tries are exhausted, the process closes the MCP session and opens a new one, then calls `events/list` again. If that reconnect fails with a timeout, a network error, or HTTP 408, 429, or 5xx, the process waits 1000 milliseconds and tries the reconnect again. That wait doubles after each failed reconnect, and it also never exceeds 30 seconds. Reconnect continues until the new session is ready, the process receives SIGINT or SIGTERM, or the server returns 401 or 403. Reconnect does not open a browser.

SIGINT or SIGTERM stops the poll loop, closes the MCP session, closes the SQLite store, releases the instance lock, and exits with status 0.

MCP requests abort after `MCP_REQUEST_TIMEOUT_MS` milliseconds. The default is 30000.

## Register and status

`ENVIRONMENT_ID` is the default environment id.

```sh
npm start -- register --thread-id <uuid> --run-id <uuid> --project-id <uuid> --title "optional" --link "https://example.invalid/threads/<uuid>" --chat-id <id> --conversation-id <id> --session-id <id> --reply-to <id> --webhook-target alerts
npm start -- unregister --thread-id <uuid> --run-id <uuid>
npm start -- status
npm start -- status --json
npm start -- replay --limit 20
npm start -- retry-failed --id <outbox-id> --dry-run
```

Omit `--run-id` to watch the thread rather than one run. `status` prints cursor age, whether a cursor is present, the last poll time, outbox counts, the registration count, and the auth state. It does not print the raw cursor or any secret. The text line is `outbox pending=… accepted=… failed=…`. Rows stuck in `sending` show up in `--json`.

`--json` prints one object and exits 0:

```json
{
  "cursors": [
    { "eventType": "thread.run_settled", "present": true, "ageMs": 1200 }
  ],
  "lastPollAt": "2026-01-01T00:00:00.000Z",
  "outbox": { "pending": 0, "sending": 0, "accepted": 1, "failed": 0 },
  "registrations": [],
  "auth": { "status": "ok", "httpStatus": null, "at": null }
}
```

Each registration in that array carries `environmentId`, `threadId`, `runId`, `projectId`, `title`, `link`, `chatId`, `conversationId`, `sessionId`, `replyTo`, `webhookTarget`, `registeredAt`, `lastEventType`, `lastKnownStatus`, `lastOutcome`, and `lastNoticeClass`. `auth.status` is `ok`, `reauth_required`, or `unknown`.

`--chat-id`, `--conversation-id`, `--session-id`, `--reply-to`, `--title`, and `--link` are optional. They are stored on the registration, copied into `registry.json`, and added to a webhook body when set. When they are unset, the webhook JSON omits them. Re-registering without those flags keeps the stored values. `--webhook-target` stores a target name, never a URL or a secret. `register` clears a retired-thread mark for that environment and thread. `unregister` prints `registration not found` and exits 1 when the row is absent.

## Single-instance lock

`run` creates `<DATABASE_PATH>.lock` before it connects. The default path is `./data/wake.sqlite.lock`. The file mode is 0600 and the JSON is `{ "pid", "startedAt" }`. A second `run` whose pid is still alive exits 1 and writes `another instance is running pid=<pid>` to stderr. A lock whose pid is gone is replaced. The parent directory is created with mode 0700. The lock is released when `run` exits. `auth`, `register`, `unregister`, `status`, and `replay` do not take it.

## Run

`npm start` and `npm start -- run` are the poll loop. SIGINT or SIGTERM exits with status 0 after the MCP session, the SQLite store, and the lock close. HTTP 401 or 403 during polling exits with status 2.

The client polls `thread.run_settled` and `thread.needs_input` through `events/poll`. When `events/list` includes `pr.watch_wake` and its delivery is empty or includes `poll`, the client polls that name too. If `pr.watch_wake` is absent, startup still succeeds. The client does not call `events/subscribe` or `events/stream`, and it does not register a T3 Events webhook pointed at the wake URL.

`events/stream` and `events/subscribe` are not implemented. Installed `@modelcontextprotocol/client@2.4.0` and `@modelcontextprotocol/core@2.4.0` do not define either method. A delivery list of only `stream` is refused for the required types. A header helper recognizes the method name `events/stream` if a request body already uses it. The client never sends that method.

`thread.run_settled` means the turn ended. It carries `runId` and a run `outcome` of `completed`, `failed`, `interrupted`, or `cancelled`. That outcome is not CI. The registry activity becomes `turn_ended`. The notice is `coding_round_finished` only when a pull request URL was parsed from the event or from the registration link. Otherwise the notice is `coding_round_incomplete`.

`thread.needs_input` carries `requestId` and `kind` of `user_input` or `approval`. `user_input` becomes `user_question`. `approval` becomes `approval_reminder`. The client does not approve anything. Activity becomes `needs_input`.

`pr.watch_wake` carries `watchOutcome`, `summary`, and `watchEnded`. `outcome` on that body stays null. `watchOutcome` is the notification outcome. It is not a run outcome and it is not CI. `checks passed` is `ci_succeeded`. `checks failed` or `checks finished` is `ci_failed`. A summary that contains `checks passed` together with `checks failed` or `checks finished` is `watch_noted`. `checks await approval` is `approval_reminder` and sets activity to `needs_input`. A CI-fail phrase wins when that approval phrase is also present. Other summaries, including a merge whose `watchOutcome` is `completed` and a read failure, are `watch_noted`. Those do not change activity or the last run outcome. A registration that names one run still receives the watch. An unregistered thread is not posted. An unknown name in `events/list` is logged once and is not polled. An event whose `data.type` is some other non-empty string is logged for a registered thread and is not posted. A missing `data.type` means the poll name.

On an empty cursor store the process loads the registry and reads each registered thread with the official `t3_thread_read` tool. A run that is already terminal, or a thread that is already waiting for input, becomes one catch-up wake with `source` set to `snapshot` and `eventId` set to null. The poll then starts with `cursor` null. Null means from now. It does not replay the server's in-memory history. If the server has no `t3_thread_read` tool, the snapshot is skipped and the poll still starts at null.

SQLite stores the per-type cursor, the inbox, the outbox, and registrations. The cursor is saved after a page is applied. Restart continues from that cursor.

`truncated: true`, or a rejected cursor, is a gap. The process re-reads registered threads and enqueues catch-up wakes for state that is not already in the outbox, then continues from the cursor the server returned. `hasMore: true` keeps polling until the client is caught up. An empty page does not POST. The process waits for `nextPollMs`, or for `POLL_INTERVAL_MS` when that hint is absent.

## Webhook

The POST body is JSON. `Authorization: Bearer` carries the resolved secret and is never logged. When the dedup key is non-empty, the request also sets `Idempotency-Key` to that key.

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

Each delivery calls the webhook up to twice. A network error, a timeout, HTTP 408, HTTP 429, or HTTP 5xx is retried once inside that delivery. `Retry-After` is read as delta-seconds and capped at 30 seconds. An HTTP-date value is ignored. The capped value is the pause before the second try. Without it, the pause is 200 milliseconds. Any other HTTP status fails the row immediately.

If the delivery is still retryable and the row has attempts left (`OUTBOX_MAX_ATTEMPTS`, default 5), the row returns to `pending` with `next_attempt_at`. The delay by the attempt count already stored is 5 seconds, 30 seconds, 2 minutes, then 10 minutes, or longer when the capped `Retry-After` exceeds that step. The 30 second cap means the header can only lengthen the first step. When attempts are exhausted, the row is `failed`. A row left in `sending` is claimed again after 300000 milliseconds.

`replay`, also available as `retry-failed`, reads outbox rows in state `failed`. `--id` selects one row. `--limit` defaults to 20. `--dry-run` prints the id and target name and does not POST. A real replay resolves that row's target, calls the same webhook POST, and writes `accepted` or `failed`. It does not use the outbox delay schedule. It records the send and stops when `MAX_SENDS_PER_HOUR` is already reached. It does not print secrets.

The POST aborts after `WEBHOOK_TIMEOUT_MS` milliseconds. The default is 15000. The inbox and the outbox each keep one row per dedup key, so a delivered key is not queued again. When a delivery is accepted, fails with a non-retryable status, or exhausts its attempts, that key is cooled down in memory for one hour. The cooldown keeps at most 4096 keys. A later claim of a cooled key is returned to `pending` and is not posted. The default cap is 60 sends an hour, which stays under the Grok Bot routine limits of about 200 an hour for one routine and 300 an hour for all routines.

Named targets are optional. `webhookTargets` in `config.json`, or `WEBHOOK_TARGETS` in the environment, maps a name to a URL and a secret. The URL comes from `urlEnv` when that variable is non-empty, otherwise from `url`. The secret comes from `secretEnv` or `secretFile`. An inline `secret` field on a named target is ignored. A target name matches `^[A-Za-z0-9_-]{1,64}$`. `WEBHOOK_TARGET_BY_PROJECT` and `WEBHOOK_TARGET_BY_ENVIRONMENT` map an id to a target name. A registration `--webhook-target` wins, then the project id, then the environment id, then the default URL and secret. The outbox stores the target name. It does not store the URL or the secret. Logs and `registry.json` do not store them either. Every resolved secret and URL is passed to the logger redaction list.

`daemon.reauth_required` uses the default webhook only. It is not an outbox row. The body is `schemaVersion` 1, `source` `daemon`, `eventType` `daemon.reauth_required`, `occurredAt`, `environmentId`, `httpStatus` 401 or 403, `hint` `run npm start -- auth`, and `untrusted` true. Its `Idempotency-Key` is `reauth:<environmentId>`.

The full field list, the idempotency keys, and the receiver contract are in [recipes/generic-webhook.md](recipes/generic-webhook.md).

## Dedup

Official `eventId` values are unique. The same `thread.run_settled` turn, keyed by `settled:<threadId>:<runId>`, is one wake even when a snapshot and a later event describe it. The `settled:` prefix is an inbox key. It is not an activity. A later `thread.needs_input` is keyed by `input:<threadId>:<requestId>`, not by thread id alone, so a new request is delivered. A snapshot catch-up key is `snapshot-input:<threadId>:<runId>` and does not block a later official event for a new request or a new run. A `pr.watch_wake` is keyed by `watch:<eventId>`.

## Registry file

`REGISTRY_PATH` is for another trusted process on the same machine. Writes are a temp file plus rename. The document has `schemaVersion` 1 and this `destinationHint`:

`configured in the Grok Bot routine prompt, not in this file`

A cloud Grok Bot routine cannot read this file. It verifies the bearer secret at the webhook, checks the environment and project allowlists in its prompt, and calls `t3_thread_read` for ground truth. A co-located process may also require that environment, thread, and run to appear here. The recipes spell out both checks.

`lastKnownStatus` is `unknown`, `running`, `needs_input`, or `turn_ended`. A stored value of `settled` is read back as `turn_ended`. Nothing writes `settled`. `lastNoticeClass` is the latest notice class. CI and `watch_noted` do not change `lastKnownStatus` or `lastOutcome`. `chatId`, `conversationId`, `sessionId`, `replyTo`, and `webhookTarget` are null when unset. `webhookTarget` is a name, not a URL.

Accepted outbox rows, and the inbox rows that share their dedup key, are deleted when `updated_at` is older than `RETENTION_DAYS`. The poll loop prunes about once an hour. Pending, sending, and failed rows stay.

## Registration lifecycle

Auto-enroll is off when `autoEnrollProjectIds`, `autoEnrollTitlePrefixes`, and `autoEnrollEnvironmentIds` are all empty. An empty configuration does not list threads and does not register them. When any list is non-empty, a thread is enrolled only if every non-empty list matches. Project ids and environment ids are exact. Title prefixes use `startsWith`. A non-empty environment or thread whitelist still excludes threads outside that whitelist. Passes are at least `AUTO_ENROLL_INTERVAL_MS` apart (default 30000). `0` checks every cycle. The client calls `t3_thread_list` only in this opt-in case, and only when the server advertises that tool. If the tool is missing or the call fails for a reason other than HTTP 401 or 403, the process logs `auto-enroll skipped, t3_thread_list is unavailable` once and keeps polling. Enroll registers the thread with no run id and no webhook target name. It does not add a second row for a thread that is already registered.

A title prefix such as `[bot:alerts]` selects threads. It does not select a URL. Point that daemon's default webhook at the bot, or map the project or environment onto a named target. Two bots that share an environment and the same project ids are two daemons. See [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md).

Auto-unregister is off unless `autoUnregister` or `AUTO_UNREGISTER` is true. When it is on, a registration is removed only after the tracked run has reached terminal `thread.run_settled` (`lastOutcome` and `settledRunId` are both set) and one of these is true: the notice is `coding_round_incomplete`, `pr.watch_wake` is absent or not polled, or a `pr.watch_wake` with `watchEnded: true` has been stored for that registration. A finished coding round stays registered while `pr.watch_wake` is being polled and the watch has not ended. A new settled run clears the stored watch-ended flag. A watch that ends before the run settles does not drop the registration by itself. `needs_input` clears the settled run so a later round is not removed early. The removal happens after the wake is queued, so the outbox row is still delivered.

Removal records a retired thread: environment id, thread id, the settled run id, and the time. Auto-enroll skips that thread while its latest run id is missing or still equals the retired run id. A newer latest run id clears the mark and enrolls the thread again. Manual `register` also clears the mark.

## Recipes

The daemon only POSTs. What a bot does with the wake is the routine prompt.

| Recipe | Tier | Writes |
| --- | --- | --- |
| [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) | Default, read-only | Report only |
| [recipes/grok-bot-assist.md](recipes/grok-bot-assist.md) | Recommended, assisted decision | A recommendation a person approves |
| [recipes/grok-bot-autopilot.md](recipes/grok-bot-autopilot.md) | Opt-in, guardrailed autonomy | Merge and bounded `t3_thread_send` inside the Grok Bot connector |
| [recipes/generic-webhook.md](recipes/generic-webhook.md) | Any Bearer JSON receiver | Defined by that receiver |

## Deployment

Replace every path, user, URL, and secret before use. Do not commit a filled-in unit or a filled-in `.env`.

**Linux host, systemd.** [`examples/systemd/t3-mcp-events-wake.service`](examples/systemd/t3-mcp-events-wake.service) is the unit to use when the daemon sits on the same Linux machine as T3 Code. A co-located process can read `REGISTRY_PATH`. The unit sets `Restart=on-failure` and `RestartPreventExitStatus=2`, so an exit 2 re-authorization does not restart in a loop.

**macOS, launchd.** [`examples/launchd/com.example.t3-mcp-events-wake.plist`](examples/launchd/com.example.t3-mcp-events-wake.plist) is the macOS agent. `KeepAlive` is false for the same exit 2 reason. `RunAtLoad` is false so the operator starts it after `auth`. Prefer the systemd unit when the daemon can run on the T3 Linux host.

**Docker and PaaS.** [`Dockerfile`](Dockerfile) is `node:22-slim`. It installs production dependencies, copies `bin/` and `src/`, creates `/app/data` owned by `node` with mode 0700, and runs as `node`. The entrypoint is `node /app/bin/t3-mcp-events-wake.js` and the default command is `run`. [`docker-compose.yml`](docker-compose.yml) mounts `./data:/app/data`, reads `env_file: .env`, and sets `restart: "no"` so exit 2 does not loop. One-off `auth`, `status`, and `register` commands are `docker compose run --rm`. The `auth` callback listens on `127.0.0.1` inside the container. On a Linux Docker engine, `docker compose run --rm --network host -it wake auth` can receive it. Otherwise run `npm start -- auth` on the host against the same `./data` directory.

**Roadmap.** These are not in v0.1. v0.2 is an interactive `init` and `doctor`. v0.3 is an optional Cloudflare Workers runtime that uses `events/subscribe` and renews a cron lease. The v0.1 process remains a long-lived poller and does not call `events/subscribe`.

## Tests

```sh
npm test
npm run typecheck
```

`npm test` runs unit tests against a mock MCP Events poll endpoint and a mock webhook. Fixtures do not use a developer home directory. The tests are not an end-to-end run. Do not read a passing test as a live OAuth session against T3.

## Security

See [SECURITY.md](SECURITY.md). Report vulnerabilities in private. OAuth tokens, `.env`, webhook secrets, and SQLite files stay off git.
