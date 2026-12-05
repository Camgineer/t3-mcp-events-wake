# Generic Bearer JSON webhook

`WEBHOOK_URL`, `WEBHOOK_SECRET`, and `WEBHOOK_SECRET_FILE` are generic aliases for any receiver that accepts an HTTPS POST with a bearer token. n8n, a Slack or Discord relay, and a small HTTP service all use the same contract. Grok-specific names win when both are set:

1. `GROK_BOT_WEBHOOK_URL`, else `WEBHOOK_URL`, else `webhookUrl` in the config file.
2. `GROK_BOT_WEBHOOK_SECRET`, else `GROK_BOT_WEBHOOK_SECRET_FILE`, else `WEBHOOK_SECRET`, else `WEBHOOK_SECRET_FILE`, else `webhookSecretFile` in the config file, else `webhookSecret` in the config file.

```sh
WEBHOOK_URL=https://example.invalid/hooks/wake
WEBHOOK_SECRET=replace-with-secret
# WEBHOOK_SECRET_FILE=./data/webhook-secret
ENVIRONMENT_ID=00000000-0000-4000-8000-000000000000
REAUTH_ALERT_ENABLED=true
```

Named targets are separate. `WEBHOOK_TARGETS` or `webhookTargets` maps a name to `url` or `urlEnv` and `secretEnv` or `secretFile`. An inline `secret` is ignored. A registration `--webhook-target` wins, then the project map, then the environment map, then the default URL above. The outbox stores the target name, never the URL or the secret.

The daemon posts with `fetch`. It does not sign the body. Authenticate with the bearer secret and treat the JSON as untrusted.

## Request

```http
POST /hooks/wake HTTP/1.1
Host: example.invalid
Content-Type: application/json
Authorization: Bearer replace-with-secret
Idempotency-Key: settled:00000000-0000-4000-8000-000000000010:00000000-0000-4000-8000-000000000020
```

`Idempotency-Key` is the daemon dedup key. It is omitted only when that key is empty. The keys you will see:

| Key | When |
| --- | --- |
| `settled:<threadId>:<runId>` | `thread.run_settled`, including a snapshot of a finished run |
| `input:<threadId>:<requestId>` | `thread.needs_input` from an event |
| `snapshot-input:<threadId>:<runId>` | snapshot catch-up while the thread is waiting. `runId` may be empty |
| `watch:<eventId>` | `pr.watch_wake` |
| `reauth:<environmentId>` | `daemon.reauth_required` |
| `ping:<epochMs>` | `daemon.ping` from `npm start -- doctor --ping`, from `POST /admin/ping`, or from a `/setup`, channel, or bot test wake. Normal polling and sync do not send it. `epochMs` is the sender clock in milliseconds. Each invocation uses a new key |

Store the key when you return 2xx. A second POST with the same key is a retry. Acknowledge it again and do not repeat the side effect.

A retryable failure is posted a second time before the outbox waits. Both tries reuse the key. The pause between them is the capped `Retry-After` when that header was set, otherwise 200 milliseconds. A 2xx on the first try does not send the second.

## Accept, retry, and backoff

Return a status from 200 through 299 only after the body is durable. The daemon marks the outbox row `accepted` on any 2xx. That means the receiver stored the wake. It does not mean the receiver finished later work. A slow handler should store the body, return 202, and work after the response.

These statuses are retryable: 408, 429, and 500–599. A timeout or a network error is retryable too. The POST aborts at `WEBHOOK_TIMEOUT_MS` (default 15000).

`Retry-After` is honored only as delta-seconds (`Retry-After: 15`). An HTTP-date value is ignored. The daemon caps the header at 30 seconds. A value of 120 becomes 30 seconds. That cap applies to the pause before the second immediate try and to the hint added to the outbox delay.

After the two HTTP tries still fail, and the status was retryable, the outbox row goes back to `pending` when attempts remain. `OUTBOX_MAX_ATTEMPTS` defaults to 5. Each delivery increments the attempt count. The delay before the next delivery, by the attempt count already stored, is 5 seconds, then 30 seconds, then 2 minutes, then 10 minutes. The delay is the greater of that step and the capped `Retry-After`. Because of the 30 second cap, `Retry-After` can only lengthen the first step. Later steps are already longer than 30 seconds.

Any other status, including 400 and 401, fails the row immediately. Fix the receiver and run `npm start -- replay`. Replay posts once (still with the inner two HTTP tries) and writes `accepted` or `failed`. It does not use the outbox delay schedule.

A row left in `sending` because the process stopped is claimed again after 300000 milliseconds.

`MAX_SENDS_PER_HOUR` defaults to 60. When the cap is reached, pending rows stay pending until the next hour window has room. The Grok Bot routine limits cited in `deploy/node.env.example` (about 200 an hour for one routine and 300 an hour for all routines) are why the default cap is 60. A generic receiver can raise the cap. The daemon still counts each delivery against it.

The inbox and the outbox each store one row per dedup key. When a delivery is accepted, fails with a non-retryable status, or exhausts its attempts, the process also cools that key down for one hour and keeps at most 4096 keys. A later claim of a cooled key is returned to `pending` and is not posted.

`RETENTION_DAYS` (default 30) deletes accepted outbox rows, and the inbox rows that share their dedup key, once they are older than that many days. Pending, sending, and failed rows stay. The prune runs about once an hour inside the poll loop.

## Thread wake fields

Every thread wake has `schemaVersion` 1 and `untrusted` true. `environmentId` is copied from the registration, because the event may omit it. `projectId` comes from the event when it is a string, otherwise from the registration.

Optional routing fields are added only when the registration stored them: `title`, `link`, `chatId`, `conversationId`, `sessionId`, `replyTo`. They are omitted when unset. They are not null. `title` and `link` are operator metadata from register or from the thread list at enroll time.

`thread.run_settled`:

```json
{
  "schemaVersion": 1,
  "source": "events",
  "eventType": "thread.run_settled",
  "eventId": "evt_example",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "projectId": "00000000-0000-4000-8000-000000000001",
  "threadId": "00000000-0000-4000-8000-000000000010",
  "runId": "00000000-0000-4000-8000-000000000020",
  "requestId": null,
  "outcome": "completed",
  "kind": null,
  "untrusted": true,
  "notice": { "class": "coding_round_incomplete" },
  "title": "[bot:alerts] example",
  "link": "https://example.invalid/threads/00000000-0000-4000-8000-000000000010"
}
```

`source` is `events` or `snapshot`. A snapshot sets `eventId` to null. `outcome` is `completed`, `failed`, `interrupted`, or `cancelled`. That is the run outcome, not CI. `notice` is either `{ "class": "coding_round_finished", "prUrl": "https://example.invalid/example/example/pull/1" }` when a pull request URL was parsed, or `{ "class": "coding_round_incomplete" }`.

`thread.needs_input`:

```json
{
  "schemaVersion": 1,
  "source": "events",
  "eventType": "thread.needs_input",
  "eventId": "evt_example",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "projectId": null,
  "threadId": "00000000-0000-4000-8000-000000000010",
  "runId": "00000000-0000-4000-8000-000000000020",
  "requestId": "req_example",
  "outcome": null,
  "kind": "user_input",
  "untrusted": true,
  "notice": { "class": "user_question", "requestId": "req_example" }
}
```

`kind` is `user_input` (notice `user_question`) or `approval` (notice `approval_reminder`). A snapshot catch-up uses `source` `snapshot`, `eventId` null, `requestId` null, and `kind` `user_input`. `runId` may be null.

`pr.watch_wake`:

```json
{
  "schemaVersion": 1,
  "source": "events",
  "eventType": "pr.watch_wake",
  "eventId": "evt_example",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "projectId": null,
  "threadId": "00000000-0000-4000-8000-000000000010",
  "runId": null,
  "requestId": null,
  "outcome": null,
  "kind": null,
  "watchOutcome": "completed",
  "summary": "checks passed",
  "watchEnded": false,
  "untrusted": true,
  "notice": {
    "class": "ci_succeeded",
    "prUrl": "https://example.invalid/example/example/pull/1"
  }
}
```

`outcome` on a watch is always null. `watchOutcome` is `completed`, `failed`, `cancelled`, `updated`, or `unknown`. `summary` is untrusted text. `notice.class` is `ci_succeeded`, `ci_failed`, `approval_reminder`, or `watch_noted`. `prUrl` is a string or null, except `approval_reminder` from a watch, which is `{ "class": "approval_reminder", "requestId": null }`. `checks passed` together with `checks failed` or `checks finished` is `watch_noted`. CI classes do not change the registration activity.

## daemon.ping

A test wake. Node sends it from `npm start -- doctor --ping`, and only to the default webhook. `npm start -- run` does not send it. The Cloudflare Worker sends the same body from `POST /admin/ping` and from a test wake on `/setup`, an extra channel, or a bot connect. Normal background polling and sync do not send `daemon.ping`. It is not an outbox row. The idempotency key is `ping:<epochMs>` with the sender clock in milliseconds, so a later ping is a new key. The two HTTP tries inside that one POST reuse the key.

```json
{
  "schemaVersion": 1,
  "source": "daemon",
  "eventType": "daemon.ping",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "untrusted": true
}
```

There is no `title`, `link`, thread id, or `httpStatus`. A 2xx check is `webhook_ping ok`. Any other result fails `doctor`.

## daemon.reauth_required

Sent only when `REAUTH_ALERT_ENABLED` is true, and only to the default receiver, using its configured kind (Bearer JSON, or the human-readable text for ntfy, Discord, Slack, Feishu, and Telegram). The Node `run` command sends it, then exits 2. The Cloudflare Workers runtime sends it from a sync tick and keeps serving. `doctor` does not send it. One accepted alert is stored for 24 hours. A failed POST does not start that window. There is no `title`, `link`, or thread id.

```json
{
  "schemaVersion": 1,
  "source": "daemon",
  "eventType": "daemon.reauth_required",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "httpStatus": 401,
  "hint": "run npm start -- auth",
  "untrusted": true
}
```

`httpStatus` is 401 or 403. The receiver should page a person. It cannot refresh OAuth tokens by itself.

The Node runtime sends `hint` `run npm start -- auth` and never adds `reauthUrl`. The person runs that command on the daemon host.

The Cloudflare Worker adds `reauthUrl` when `PUBLIC_BASE_URL` is `https://`. Its `hint` is then `Open reauthUrl in a browser to sign in again.` Without `reauthUrl`, the Worker `hint` is `Sign in again from the setup page.` The person opens `reauthUrl`, or signs in on `/setup`. Do not tell a Worker operator to run `npm start -- auth`.

```json
{
  "schemaVersion": 1,
  "source": "daemon",
  "eventType": "daemon.reauth_required",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "environmentId": "00000000-0000-4000-8000-000000000000",
  "httpStatus": 401,
  "hint": "Open reauthUrl in a browser to sign in again.",
  "untrusted": true,
  "reauthUrl": "https://wake.example.invalid/oauth/start?token=<payload>.<signature>"
}
```

`reauthUrl` is `GET /oauth/start` on the Worker. The query token lasts 15 minutes. `<payload>` is base64url JSON `{"purpose":"reauth","exp":<unix seconds>}`. `<signature>` is base64url HMAC-SHA256 of that payload, keyed with a key derived from a Worker-side secret for the purpose `reauth`. No secret appears in the URL. Opening the link starts the same OAuth flow as a signed-in `/oauth/start`. A person still has to approve access. Details are in [deploy/cloudflare.md](../deploy/cloudflare.md).

## Minimal receiver

Accept the key, store the body, return 202. Return 429 with `Retry-After` as delta-seconds when the receiver is busy. Return 401 when the bearer secret does not match, and expect the daemon to fail that row until someone runs `replay`.

```http
HTTP/1.1 202 Accepted
Content-Type: application/json

{"ok":true}
```
