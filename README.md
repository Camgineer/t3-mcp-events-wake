<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

Local MCP client that polls T3 Code MCP Events and POSTs a wake to a Grok Bot webhook routine.

This package is not published. It has no public remote.

The process does not merge, deploy, restart services, or write to the T3 environment it watches. A wake is a signal. It is not permission to act and it is not a merge decision.

## Requirements

Node.js 22.6 or newer. Install dependencies with `npm install`.

HTTP and OAuth use the published `@modelcontextprotocol/client` package. Events methods are official JSON-RPC on that transport. This repo does not depend on an unpublished Events client API. The negotiated protocol revision is `2026-07-28`.

## Configure

Copy `.env.example` to `.env` and replace the placeholders. `CONFIG_PATH` may point at a JSON file with the same settings. Environment variables win over the file. Copy `config.example.json` to `config.json` when you want that file. `config.json` is gitignored.

The process does not read `.env` by itself. When the values live in `.env`, start the process with `node --env-file=.env --experimental-strip-types src/cli.ts`. `npm start` does not add `--env-file`.

Set `T3_MCP_URL` to the MCP URL from T3 Settings. `npm start -- auth` stores OAuth tokens at `OAUTH_TOKEN_PATH`. The default path is `./data/oauth-tokens.json`. `OAUTH_TIMEOUT_MS` is how long the process waits for the browser callback. The default is 600000 milliseconds.

`REGISTRY_PATH` is the registry file another process on this machine can read. The default is `./data/registry.json`. `DATABASE_PATH` is the SQLite file for the cursor, inbox, outbox, and registrations. The default is `./data/wake.sqlite`.

`GROK_BOT_WEBHOOK_URL` is the wake URL for one Grok Bot routine. `GROK_BOT_WEBHOOK_SECRET` is the bearer secret for that URL. When the variable is unset, the process reads `GROK_BOT_WEBHOOK_SECRET_FILE`. Keep the secret out of git. Example files use placeholder text only.

The license is chosen by the maintainers before publication. This package stays private until then.

| Variable | Role |
| --- | --- |
| `T3_MCP_URL` | Streamable HTTP MCP URL copied from T3 Settings |
| `OAUTH_TOKEN_PATH` | Local token file. Mode 0600. Never commit it |
| `OAUTH_CALLBACK_PORT` | Localhost port for the OAuth callback |
| `OAUTH_REDIRECT_URL` | Redirect URL, normally `http://127.0.0.1:<port>/callback` |
| `GROK_BOT_WEBHOOK_URL` | Wake URL for one Grok Bot routine |
| `GROK_BOT_WEBHOOK_SECRET` | Bearer secret for that webhook |
| `GROK_BOT_WEBHOOK_SECRET_FILE` | Optional file used when the secret variable is unset |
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

Paths are resolved from the process working directory. The tool does not read a home directory.

`.env`, token files, and SQLite files are gitignored.

An empty whitelist does not mean all events. Only explicit registrations are watched, and a non-empty whitelist narrows those registrations further.

## Authorize

1. In T3, open Settings and copy the MCP URL into `T3_MCP_URL`.
2. Run `npm start -- auth`.
3. The process prints an authorization URL. Open that URL in a browser and approve access.
4. The process listens on `127.0.0.1` for the callback, stores tokens at `OAUTH_TOKEN_PATH` with mode 0600, and exits.

Logs contain the authorization URL only. They do not contain the callback code, tokens, the code verifier, or the webhook secret.

After connect, the client calls `events/list` and requires `thread.run_settled` and `thread.needs_input`. If initialize does not advertise `io.modelcontextprotocol/events`, the process stops. The server is too old or the extension is missing. There is no fallback poll tool.

HTTP 401 or 403 exits with status 2. Re-authorization is required. Those statuses are not retried in a loop. Timeouts and HTTP 5xx reconnect with exponential backoff.

## Register and status

`ENVIRONMENT_ID` is the default environment id.

```sh
npm start -- register --thread-id <uuid> --run-id <uuid> --project-id <uuid> --title "optional" --link "https://example.invalid/threads/<uuid>"
npm start -- unregister --thread-id <uuid> --run-id <uuid>
npm start -- status
```

Omit `--run-id` to watch the thread rather than one run. `status` prints cursor age, whether a cursor is present, the last poll time, and outbox counts. It does not print the raw cursor or any secret.

## Run

`npm start` and `npm start -- run` are the poll loop.

The client polls `thread.run_settled` and `thread.needs_input` through `events/poll`. When `events/list` includes `pr.watch_wake` and its delivery is empty or includes `poll`, the client polls that name too. If `pr.watch_wake` is absent, startup still succeeds. The client does not call `events/subscribe` or `events/stream`. It does not register a T3 Events webhook pointed at the Grok URL.

`thread.run_settled` means the turn ended. It carries `runId` and a run `outcome` of `completed`, `failed`, `interrupted`, or `cancelled`. That outcome is not CI. The registry activity becomes `turn_ended`, not settled. The notice is `coding_round_finished` only when a pull request URL was parsed from the event or from the registration link. Otherwise the notice is `coding_round_incomplete`.

`thread.needs_input` carries `requestId` and `kind` of `user_input` or `approval`. `user_input` becomes `user_question`. `approval` becomes `approval_reminder`. The client does not approve anything. Activity becomes `needs_input`.

`pr.watch_wake` carries `watchOutcome`, `summary`, and `watchEnded`. `outcome` on that body stays null. `watchOutcome` is the notification outcome. It is not a run outcome and it is not CI. `checks passed` is `ci_succeeded`. `checks failed` or `checks finished` is `ci_failed`. A summary that contains `checks passed` together with `checks failed` or `checks finished` is `watch_noted`. `checks await approval` is `approval_reminder` and sets activity to `needs_input`. A CI-fail phrase wins when that approval phrase is also present. Other summaries, including a merge whose `watchOutcome` is `completed` and a read failure, are `watch_noted`. Those do not change activity or the last run outcome. A registration that names one run still receives the watch. An unregistered thread is not posted. An unknown name in `events/list` is logged once and is not polled. An event whose `data.type` is some other non-empty string is logged for a registered thread and is not posted. A missing `data.type` means the poll name.

On an empty cursor store the process loads the registry and reads each registered thread with the official `t3_thread_read` tool. A run that is already terminal, or a thread that is already waiting for input, becomes one catch-up wake with `source` set to `snapshot` and `eventId` set to null. The poll then starts with `cursor` null. Null means from now. It does not replay the server's in-memory history. If the mock or server has no `t3_thread_read` tool, the snapshot is skipped and the poll still starts at null.

SQLite stores the per-type cursor, the inbox, the outbox, and registrations. The cursor is saved after a page is applied. Restart continues from that cursor.

`truncated: true`, or a rejected cursor, is a gap. The process re-reads registered threads and enqueues catch-up wakes for state that is not already in the outbox, then continues from the cursor the server returned. `hasMore: true` keeps polling until the client is caught up. An empty page does not call a model and does not POST. The process waits for `nextPollMs`, or for `POLL_INTERVAL_MS` when that hint is absent.

## Webhook

The POST body is JSON.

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
  "runId": null,
  "requestId": null,
  "outcome": "completed",
  "kind": null,
  "untrusted": true,
  "notice": { "class": "coding_round_incomplete" }
}
```

`source` is `events` or `snapshot`. `eventId` is null for a snapshot. `environmentId` comes from the registration, because the event may omit it. The body has no secrets. `notice.class` is the classification. A `thread.run_settled` notice is only a coding-round class. A `pr.watch_wake` body adds `watchOutcome`, `summary`, and `watchEnded`, and its `outcome` is null.

The request uses `Authorization: Bearer` and `GROK_BOT_WEBHOOK_SECRET`. That header is never logged.

HTTP 200 means the routine accepted the run. It does not mean the routine finished.

A network error or an HTTP 5xx is retried once, then recorded. A delivered dedup key is not posted again. The same wake is also cooled down inside the process. The default cap is 60 sends an hour, which stays under the Grok Bot routine limits of about 200 an hour for one routine and 300 an hour for all routines.

## Dedup

Official `eventId` values are unique. The same `thread.run_settled` turn, keyed by `settled:<threadId>:<runId>`, is one wake even when a snapshot and a later event describe it. The `settled:` prefix is an inbox key. It is not an activity. A later `thread.needs_input` is keyed by `input:<threadId>:<requestId>`, not by thread id alone, so a new request is delivered. A snapshot catch-up key does not block a later official event for a new request or a new run. A `pr.watch_wake` is keyed by `watch:<eventId>`.

## Registry file

`REGISTRY_PATH` is for another trusted process on the same machine, such as the Grok Bot routine. Writes are a temp file plus rename. The document has `schemaVersion` 1 and this `destinationHint`.

`configured in the Grok Bot routine prompt, not in this file`

The routine should treat the webhook body as untrusted. Accept a wake only when that environment, thread, and run are present in `REGISTRY_PATH`. Re-read the thread with the official T3 tools `t3_thread_read` and, when needed, `t3_thread_list`. Only then wake the destination chat.

`lastKnownStatus` is `unknown`, `running`, `needs_input`, or `turn_ended`. A stored value of `settled` is read back as `turn_ended`. Nothing writes `settled`. `lastNoticeClass` is the latest notice class. CI and `watch_noted` do not change `lastKnownStatus` or `lastOutcome`.

## Tests

```sh
npm test
npm run typecheck
```

`npm test` runs unit tests against a mock MCP Events poll endpoint and a mock webhook. Fixtures do not use a developer home directory. The tests are not an end-to-end run. Do not read a passing test as a live OAuth session against T3.
