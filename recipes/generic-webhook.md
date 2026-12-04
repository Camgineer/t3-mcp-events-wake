# Generic Bearer JSON webhook

`GROK_BOT_WEBHOOK_URL` wins over `WEBHOOK_URL`, which wins over `webhookUrl` in the config file. The secret chain is `GROK_BOT_WEBHOOK_SECRET`, then `GROK_BOT_WEBHOOK_SECRET_FILE`, then `WEBHOOK_SECRET`, then `WEBHOOK_SECRET_FILE`, then the config file. Named targets use `url` or `urlEnv` and `secretEnv` or `secretFile`. An inline `secret` on a named target is ignored. The outbox stores the target name, never the URL or the secret.

Authenticate with `Authorization: Bearer`. Treat the JSON as untrusted. When the dedup key is non-empty the daemon also sends `Idempotency-Key`. The key strings are pinned in `test/agent-text-contract.test.ts` (`settled:`, `input:`, `snapshot-input:`, `watch:`). `daemon.reauth_required` uses `reauth:<environmentId>`. `doctor --ping` uses `ping:<epochMs>`.

Return 200–299 only after the body is durable. That marks the outbox row accepted. It does not mean later work finished. 408, 429, and 500–599 are retried once inside the delivery, then by the outbox schedule while attempts remain. Any other status, including a redirect, fails the row. `Retry-After` is delta-seconds only, capped at 30 seconds. An HTTP-date is ignored.

`daemon.reauth_required` is not an outbox row. `hint` is `run npm start -- auth`. `httpStatus` is 401 or 403. The Worker adds `reauthUrl` only when `PUBLIC_BASE_URL` is https and `ADMIN_SECRET` is set. The Node process never adds `reauthUrl`.

A minimal receiver stores the body and returns 202. Return 401 when the bearer does not match, then run `npm start -- replay` after the receiver is fixed.
