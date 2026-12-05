# Node CLI

English reference for the long-lived Node process. The browser path is the [60-second `/setup`](../README.md#setup-quick-start). Workers routes are in [deploy/cloudflare.md](../deploy/cloudflare.md). Event names, webhook JSON, dedup, and the security model are in [protocol.md](protocol.md). 简体中文总览见 [README.zh-CN.md](../README.zh-CN.md).

`init`, `doctor`, `service`, `register`, `replay`, and `status` run on the host. They do not run inside the Worker. `cf-init` is the terminal deploy for that same Worker.

Copy [`deploy/node.env.example`](../deploy/node.env.example) to `.env`. Example files use placeholder hosts and placeholder secrets only.

## Requirements

Node.js 22.6 or newer. `npm install` is enough.

`package.json` exposes a `bin` named `t3-mcp-events-wake`. `bin/t3-mcp-events-wake.js` starts `src/cli.ts` with `--experimental-strip-types`. `npm start` still works. HTTP and OAuth use `@modelcontextprotocol/client`. Event methods are official JSON-RPC on that transport.

## Receiver kind

The Node CLI supports the same six channels as `/setup`.

| `WEBHOOK_KIND` | What the process needs |
| --- | --- |
| `bearer` (default) | Webhook URL and Bearer secret. This is the historical path. |
| `ntfy` | Topic URL. A token in the secret variable is optional. |
| `discord` | Webhook URL. No secret. |
| `slack` | Incoming webhook URL. No secret. |
| `feishu` | Custom-bot webhook URL. No secret. |
| `telegram` | Bot token in the secret variable, plus `WEBHOOK_CHAT_ID`. |

`WEBHOOK_CHAT_ID` is the Telegram chat id. Other kinds ignore it. When `WEBHOOK_KIND` is unset, delivery stays Bearer JSON.

`init` and `cf-init` still prompt for a Bearer URL and secret. Set `WEBHOOK_KIND` and, for Telegram, `WEBHOOK_CHAT_ID` in the env file when the receiver is not Bearer. URL and secret precedence below does not change.

## Configure

`CONFIG_PATH` may point at a JSON file with the same settings. Environment variables win over the file. Copy `config.example.json` to `config.json` when you want that file. `config.json` is gitignored.

The process does not read `.env` by itself. When the values live in `.env`, start with `node --env-file=.env --experimental-strip-types src/cli.ts`. `npm start` does not add `--env-file`. systemd `EnvironmentFile`, launchd `EnvironmentVariables`, and Compose `env_file` inject real environment variables, which the process does read.

Paths resolve from the process working directory. The tool does not read a home directory.

Boolean flags accept `1`, `true`, and `yes`. Any other string is false. Comma lists split on commas and drop empty pieces.

`auth` requires `T3_MCP_URL`. `run` and `replay` also require a webhook URL, a webhook secret, and `ENVIRONMENT_ID` on the Bearer path. The error text names `GROK_BOT_WEBHOOK_URL` and `GROK_BOT_WEBHOOK_SECRET`. The generic aliases satisfy those checks when they resolve to a non-empty value. `discord`, `slack`, `feishu`, and `ntfy` do not need a secret. `telegram` needs the secret (bot token) and `WEBHOOK_CHAT_ID`.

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
| `WEBHOOK_KIND` | `bearer`, `ntfy`, `discord`, `slack`, `feishu`, or `telegram`. Default `bearer` |
| `WEBHOOK_CHAT_ID` | Telegram chat id. Used when `WEBHOOK_KIND=telegram` |
| `GROK_BOT_WEBHOOK_URL` | Wake URL. Wins over `WEBHOOK_URL` and the config file |
| `WEBHOOK_URL` | Generic alias, used when `GROK_BOT_WEBHOOK_URL` is unset |
| `GROK_BOT_WEBHOOK_SECRET` | Bearer secret or Telegram bot token. First in the secret chain |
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
| `RETENTION_DAYS` | Delete accepted outbox rows, and their inbox rows, older than this many days. Default 30. Pending, sending, and failed rows stay. Node accepts `1` to `3650`. `0` is rejected here. Only the Cloudflare Worker accepts `0`, which prunes accepted rows older than the current time |

Webhook URL precedence is `GROK_BOT_WEBHOOK_URL`, then `WEBHOOK_URL`, then the config file. Secret precedence is `GROK_BOT_WEBHOOK_SECRET`, then `GROK_BOT_WEBHOOK_SECRET_FILE`, then `WEBHOOK_SECRET`, then `WEBHOOK_SECRET_FILE`, then the config file's secret file, then the config file's secret string.

An empty whitelist does not mean all events. Only explicit registrations are watched, and a non-empty whitelist narrows those registrations further.

`.env`, token files, and SQLite files are gitignored.

## Authorize

1. In T3, open Settings and copy the MCP URL into `T3_MCP_URL`.
2. Run `npm start -- auth`.
3. When stdin is a terminal, the process prints an authorization URL and listens on `127.0.0.1` for the callback. Open the URL and approve access.
4. Tokens are stored at `OAUTH_TOKEN_PATH` with mode 0600. The command prints `auth ok`.

When stdin is not a terminal, `auth` and the initial `run` connect do not open a browser and do not wait for a callback.

Logs contain the authorization URL only. They do not contain the callback code, tokens, the code verifier, or the webhook secret.

After connect, the client calls `events/list` and requires `thread.run_settled` and `thread.needs_input`. If initialize does not advertise `io.modelcontextprotocol/events`, the process stops. There is no fallback poll tool.

HTTP 401 or 403 exits with status 2. The process does not retry those statuses. It stores `auth_status=reauth_required`, `auth_error_status`, and `auth_error_at` in the SQLite `meta` table. `npm start -- status` prints that state and the hint `run npm start -- auth`. The same hint is written to stderr. No token is printed. A successful `auth`, or a successful `run` connect that finishes `events/list`, sets `auth_status` to `ok` and clears the error fields. When stdin is a terminal, the initial `auth` or `run` connect prints an authorization URL and waits up to `OAUTH_TIMEOUT_MS`. If that wait ends without a callback, the process exits with status 1. After the poll loop has started, 401 or 403 stops the process with status 2 and does not open a browser.

When `REAUTH_ALERT_ENABLED` is true, `run` POSTs one `daemon.reauth_required` body to the default receiver, in its configured `WEBHOOK_KIND`, before exiting 2 (or 0 under launchd supervision). An accepted POST suppresses the next alert for 24 hours. A failed POST does not. The `auth` command does not send this alert. The Node body has no `reauthUrl`. The shape is in [protocol.md](protocol.md).

## init

`init` writes an env file, mode 0600, and prints the routine prompt for one preset. The file contains `T3_MCP_URL`, `GROK_BOT_WEBHOOK_URL`, `GROK_BOT_WEBHOOK_SECRET`, and `ENVIRONMENT_ID`. A non-empty auto-enroll prefix, project id, or environment id is written too. The command refuses to overwrite an existing file unless `--force` is set. Node `init` does not enroll an environment unless you pass `--auto-enroll-all` or `--auto-enroll-environment-id`. Workers `cf-init` does the opposite: it writes `AUTO_ENROLL_ENVIRONMENT_IDS` unless you pass `--no-auto-enroll`.

When stdin is a terminal and a flag is omitted, `init` prompts for it. When stdin is not a terminal, the required flags must be present and auth is skipped. Auth also runs when stdin is a terminal, unless `--skip-auth` is set. `--yes` and `-y` skip every prompt and do not skip auth. A missing required flag then fails before the file is written. When `--t3-mcp-url`, `--webhook-url`, `--webhook-secret`, and `--environment-id` are all set, `init` skips the optional prompts even on a terminal. The preset stays `notify-only` unless `--preset` is set. A re-authorization failure exits 2. Any other auth failure exits 1. The preset prompt is printed either way. The closing lines are `next: npm start -- doctor`, `next: npm start -- service install`, and `next: npm start -- run`.

`--t3-mcp-url` and `--webhook-url` must be `https://`, or `http://localhost`, or `http://127.0.0.1`. `--environment-id` must be a UUID. `--preset` is `notify-only` (the default), `assist`, or `autopilot`. The prompt is the `text` block from `recipes/grok-bot-<preset>.md`, with the environment id filled in. `--auto-enroll-project-id` also fills the project id placeholder.

```sh
npm start -- init \
  --t3-mcp-url https://mcp.example.invalid/t3 \
  --webhook-url https://hooks.example.invalid/routine \
  --webhook-secret replace-with-secret \
  --environment-id 00000000-0000-4000-8000-000000000000 \
  --preset notify-only \
  --skip-auth
```

`--yes` with the four required flags skips the optional questions. `--auto-enroll-all` writes `AUTO_ENROLL_ENVIRONMENT_IDS` as that environment id. `--auto-enroll-environment-id` writes a different UUID and wins when both flags are set. `false`, `0`, `no`, and `off` do not turn `--auto-enroll-all` on.

| Flag | Role |
| --- | --- |
| `--t3-mcp-url` | T3 MCP URL |
| `--webhook-url` | Wake URL, stored as `GROK_BOT_WEBHOOK_URL` |
| `--webhook-secret` | Bearer secret, stored as `GROK_BOT_WEBHOOK_SECRET` |
| `--environment-id` | Environment UUID |
| `--auto-enroll-prefix` | Optional `AUTO_ENROLL_TITLE_PREFIXES` |
| `--auto-enroll-project-id` | Optional project UUID |
| `--auto-enroll-environment-id` | Optional environment UUID, stored as `AUTO_ENROLL_ENVIRONMENT_IDS`. Wins over `--auto-enroll-all` |
| `--auto-enroll-all` | Set `AUTO_ENROLL_ENVIRONMENT_IDS` to `--environment-id`. `false`, `0`, `no`, and `off` leave it unset |
| `--preset` | `notify-only`, `assist`, or `autopilot`. Default `notify-only` |
| `--out` | Env file path. Default `.env` in the working directory |
| `--force` | Overwrite an existing env file |
| `--skip-auth` | Do not run OAuth after writing the file |
| `--yes`, `-y` | Do not prompt. Optional prompts are also skipped when every required flag is already set |

## doctor

`doctor` checks config, the OAuth token file, the instance lock, the SQLite store, and MCP readiness. It prints one line per check, `name status detail`, and exits 0 when every check is `ok` or `warn`. A `fail` exits 1. MCP HTTP 401 or 403 exits 2 even when another check also failed.

```sh
npm start -- doctor
npm start -- doctor --offline
npm start -- doctor --json
npm start -- doctor --ping
```

| Flag | Role |
| --- | --- |
| `--json` | Print one JSON object: `ok`, `exitCode`, and `checks` |
| `--offline` | Skip the MCP network probe. That check is `ok` with detail `skipped (offline)` |
| `--ping` | POST `daemon.ping` to the default webhook. The check name is `webhook_ping` |

The checks are `config`, `oauth_token_file`, `instance_lock`, `store`, `t3_mcp`, and, with `--ping`, `webhook_ping`. `config` fails when the resolved T3 URL, webhook URL, webhook secret, or `ENVIRONMENT_ID` is missing or invalid. The detail names `T3_MCP_URL`, `GROK_BOT_WEBHOOK_URL`, `GROK_BOT_WEBHOOK_SECRET`, and `ENVIRONMENT_ID`. A token file that is missing, unreadable, or looser than mode 0600 is `warn` (`ok` on Windows when the file is present). A live lock is `ok`. A stale lock is `warn`. `store` is `fail` when `auth_status` is `reauth_required`. `t3_mcp` reports `pollTypes`, whether `pr.watch_wake` is selected, and `webhookDelivery` of `advertised`, `partial`, or `absent`. `--ping` is the only command that sends `daemon.ping`. Its idempotency key is `ping:<epochMs>`. Doctor output is redacted.

## service

`service` renders a user service unit for this working directory. `--platform` is `linux` or `darwin`. The default is the operating system running the command. Any other value exits with `unsupported platform`.

```sh
npm start -- service print
npm start -- service print --platform linux --env-file .env
npm start -- service install --dry-run
npm start -- service install --apply
npm start -- service uninstall
npm start -- service uninstall --apply --dir /tmp/example-units
```

| Flag | Role |
| --- | --- |
| `--platform` | `linux` or `darwin`. Default is this operating system |
| `--env-file` | Env file path baked into the unit. Default `.env` in the working directory |
| `--dir` | Directory that receives the unit. Tests and previews should pass a temporary directory |
| `--dry-run` | Print the target path, the unit (on install), and the activation commands. Write nothing and run nothing |
| `--apply` | Run `systemctl --user` or `launchctl`. Without it, install and uninstall print those commands |

`print` writes the unit to stdout and does not touch the filesystem.

`install` writes the unit with mode 0644, prints `installed <path>`, and prints the activation commands. `--apply` runs them. `--dry-run` returns before that write. If both flags are set, `--dry-run` wins.

`uninstall` deletes the unit when it exists (`removed <path>`, or `absent <path>`). `--apply` on Linux runs `systemctl --user disable --now` before the delete and `systemctl --user daemon-reload` after it. On macOS, `--apply` runs `launchctl bootout`. Without `--apply`, the file is still deleted and the commands are only printed.

The Linux file is `t3-mcp-events-wake.service`. The default directory is `$XDG_CONFIG_HOME/systemd/user`, or `~/.config/systemd/user` when `XDG_CONFIG_HOME` is unset. `HOME` or `XDG_CONFIG_HOME` is required. The unit sets `Restart=on-failure`, `RestartSec=5`, `StartLimitIntervalSec=0`, and `RestartPreventExitStatus=2`. `--apply` runs `systemctl --user daemon-reload` and `systemctl --user enable --now t3-mcp-events-wake.service`. This user unit is separate from the system example in [`examples/systemd/t3-mcp-events-wake.service`](../examples/systemd/t3-mcp-events-wake.service).

The macOS file is `com.t3-mcp-events-wake.plist` (`Label` `com.t3-mcp-events-wake`) in `~/Library/LaunchAgents`. `HOME` is required to locate that directory. `RunAtLoad` is true. `KeepAlive` is `SuccessfulExit` false with `ThrottleInterval` 10, so launchd restarts the process only after a non-zero exit. The plist sets `T3_WAKE_SUPERVISED=launchd`, which makes a re-authorization stop exit 0 instead of 2, so launchd does not loop on a dead token. `--apply` runs `launchctl bootstrap gui/<uid> <path>`. The generated label differs from the example plist [`examples/launchd/com.example.t3-mcp-events-wake.plist`](../examples/launchd/com.example.t3-mcp-events-wake.plist).

The Linux `ExecStart` is the Node binary plus `bin/t3-mcp-events-wake.js run`, with `EnvironmentFile` set to the env file. The macOS program arguments are Node, `--env-file=<env file>`, `--experimental-strip-types`, `src/cli.ts`, and `run`.

## cf-init

`cf-init` deploys the Worker from a terminal. It does not use a Cloudflare API Token or an Account ID. `npm start -- help` prints the same flags. The browser path needs none of this.

```sh
npx wrangler login
npm start -- cf-init --deploy
```

`npx wrangler login` is a one-click browser login. `npm start -- cf-init` without `--deploy` only writes gitignored `wrangler.local.toml` (mode 0600) so you can read it before deploying. `cf-init` sets `AUTO_ENROLL_ENVIRONMENT_IDS` to the environment id unless you pass `--no-auto-enroll`, so threads in that environment wake on a later sync without a manual `POST /admin/register`.

On a terminal, omitted values are prompted. `--deploy` asks for the webhook URL and secret when those flags are absent. `--yes` and `-y` never prompt. With `--deploy`, the command runs `wrangler deploy -c wrangler.local.toml`, pipes `ADMIN_SECRET`, `GROK_BOT_WEBHOOK_URL`, and `GROK_BOT_WEBHOOK_SECRET` to `wrangler secret put` on stdin, writes `ADMIN_SECRET` to gitignored `.env.cf-local` with mode 0600, POSTs `/admin/ping`, and prints the clickable authorization URL returned by `GET /oauth/start`. Open that URL and approve access. `--enable-mcp-proxy` also stores `MCP_PROXY_SECRET` in `.env.cf-local`. Secrets never appear in argv. The rest of the flag list, including the API-token TTL note for manual CI, is in [deploy/cloudflare.md](../deploy/cloudflare.md).

## register, status, and replay

`ENVIRONMENT_ID` is the default environment id.

```sh
npm start -- register --thread-id 00000000-0000-4000-8000-000000000000 --run-id 00000000-0000-4000-8000-000000000020 --project-id 00000000-0000-4000-8000-000000000010 --title "optional" --link "https://example.invalid/threads/00000000-0000-4000-8000-000000000000" --chat-id chat --conversation-id conv --session-id sess --reply-to reply --webhook-target alerts
npm start -- unregister --thread-id 00000000-0000-4000-8000-000000000000 --run-id 00000000-0000-4000-8000-000000000020
npm start -- status
npm start -- status --json
npm start -- replay --limit 20
npm start -- retry-failed --id outbox-example --dry-run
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

`replay`, also available as `retry-failed`, reads outbox rows in state `failed`. `--id` selects one row. `--limit` defaults to 20. `--dry-run` prints the id and target name and does not POST. A real replay resolves that row's target, calls the same webhook POST, and writes `accepted` or `failed`. It does not use the outbox delay schedule. It records the send and stops when `MAX_SENDS_PER_HOUR` is already reached. It does not print secrets. Delivery rules are in [protocol.md](protocol.md).

## Single-instance lock

`run` creates `<DATABASE_PATH>.lock` before it connects. The default path is `./data/wake.sqlite.lock`. The file mode is 0600 and the JSON is `{ "pid", "startedAt" }`. A second `run` whose pid is still alive exits 1 and writes `another instance is running pid=<pid>` to stderr. A lock whose pid is gone is replaced. The parent directory is created with mode 0700. The lock is released when `run` exits. `auth`, `register`, `unregister`, `status`, and `replay` do not take it.

## run

`npm start` and `npm start -- run` are the poll loop. SIGINT or SIGTERM exits with status 0 after the MCP session, the SQLite store, and the lock close. HTTP 401 or 403 during polling exits with status 2.

When stdin is a terminal, a timeout, a network error, or HTTP 408, 429, or 5xx on the initial connect exits with status 1. When stdin is not a terminal, those transient failures retry `STARTUP_RECONNECT_MAX_ATTEMPTS` times (default 5). The wait starts at 1000 milliseconds and doubles, and it never exceeds 30 seconds. `0` disables the extra attempts. After they are exhausted, the process exits with status 1.

Inside the poll loop, a call that returns HTTP 408, HTTP 429, HTTP 5xx, or that times out, is tried up to 5 times. After a failed try, the process waits 500 milliseconds. That wait doubles after each later failure, and the wait never exceeds 30 seconds. When the 5 tries are exhausted, the process closes the MCP session and opens a new one, then calls `events/list` again. If that reconnect fails with a timeout, a network error, or HTTP 408, 429, or 5xx, the process waits 1000 milliseconds and tries the reconnect again. That wait doubles after each failed reconnect, and it also never exceeds 30 seconds. Reconnect continues until the new session is ready, the process receives SIGINT or SIGTERM, or the server returns 401 or 403. Reconnect does not open a browser.

MCP requests abort after `MCP_REQUEST_TIMEOUT_MS` milliseconds. The default is 30000.

The Node client polls `thread.run_settled` and `thread.needs_input` through `events/poll`. When `events/list` includes `pr.watch_wake` and its delivery is empty or includes `poll`, the client polls that name too. If `pr.watch_wake` is absent, startup still succeeds. The Node client does not call `events/subscribe` or `events/stream`, and it does not register a T3 Events webhook pointed at the wake URL. Webhook delivery is the Workers runtime.

How a poll becomes `coding_round_finished`, `user_question`, `ci_succeeded`, and the other notice classes is in [protocol.md](protocol.md).

SQLite stores the per-type cursor, the inbox, the outbox, and registrations. The cursor is saved after a page is applied. Restart continues from that cursor.

`truncated: true`, or a rejected cursor, is a gap. The process re-reads registered threads and enqueues catch-up wakes for state that is not already in the outbox, then continues from the cursor the server returned. `hasMore: true` keeps polling until the client is caught up. An empty page does not POST. The process waits for `nextPollMs`, or for `POLL_INTERVAL_MS` when that hint is absent.

## Registry file

`REGISTRY_PATH` is for another trusted process on the same machine. Writes are a temp file plus rename. The document has `schemaVersion` 1 and this `destinationHint`:

`configured in the Grok Bot routine prompt, not in this file`

A cloud Grok Bot routine cannot read this file. It verifies the bearer secret at the webhook, checks the environment and project allowlists in its prompt, and calls `t3_thread_read` for ground truth. A co-located process may also require that environment, thread, and run to appear here. The recipes spell out both checks.

`lastKnownStatus` is `unknown`, `running`, `needs_input`, or `turn_ended`. A stored value of `settled` is read back as `turn_ended`. Nothing writes `settled`. `lastNoticeClass` is the latest notice class. CI and `watch_noted` do not change `lastKnownStatus` or `lastOutcome`. `chatId`, `conversationId`, `sessionId`, `replyTo`, and `webhookTarget` are null when unset. `webhookTarget` is a name, not a URL.

Accepted outbox rows, and the inbox rows that share their dedup key, are deleted when `updated_at` is older than `RETENTION_DAYS`. The poll loop prunes about once an hour. Pending, sending, and failed rows stay.

## systemd

[`examples/systemd/t3-mcp-events-wake.service`](../examples/systemd/t3-mcp-events-wake.service) is the unit to use when the daemon sits on the same Linux machine as T3 Code. A co-located process can read `REGISTRY_PATH`. The unit sets `Restart=on-failure` and `RestartPreventExitStatus=2`, so an exit 2 re-authorization does not restart in a loop. `npm start -- service install --apply` writes a user unit under `~/.config/systemd/user` instead of that system example.

## launchd

[`examples/launchd/com.example.t3-mcp-events-wake.plist`](../examples/launchd/com.example.t3-mcp-events-wake.plist) is the macOS agent. `KeepAlive` restarts only after a non-zero exit, and `T3_WAKE_SUPERVISED=launchd` turns the re-authorization exit into 0 so launchd does not loop on it. `RunAtLoad` is true, so run `auth` before you load the agent. Prefer the systemd unit when the daemon can run on the T3 Linux host. `npm start -- service install --apply` writes `~/Library/LaunchAgents/com.t3-mcp-events-wake.plist`.

## Docker Compose

[`Dockerfile`](../Dockerfile) is `node:22-slim`. It installs production dependencies, copies `bin/` and `src/`, creates `/app/data` owned by `node` with mode 0700, and runs as `node`. The entrypoint is `node /app/bin/t3-mcp-events-wake.js` and the default command is `run`. [`docker-compose.yml`](../docker-compose.yml) mounts `./data:/app/data`, reads `env_file: .env`, and sets `restart: "no"` so exit 2 does not loop. One-off `auth`, `status`, and `register` commands are `docker compose run --rm`. The `auth` callback listens on `127.0.0.1` inside the container. On a Linux Docker engine, `docker compose run --rm --network host -it wake auth` can receive it. Otherwise run `npm start -- auth` on the host against the same `./data` directory.

Replace every path, user, URL, and secret before use. Do not commit a filled-in unit or a filled-in `.env`.
