# Protocol

Dedup key strings, the outbox delay schedule, the 4096-key cooldown cap, webhook status classes, and notice classification live in `src/domain.ts`, `src/webhook.ts`, `src/notice.ts`, and `src/loop.ts`. `test/agent-text-contract.test.ts` pins the key strings, the delay steps, the cap, and which HTTP statuses retry.

This page is only the judgment those checks do not encode.

- A snapshot and a later official `thread.run_settled` for the same run share one inbox key. A snapshot needs-input key does not block a later official request.
- The cooldown map is in-memory, lasts one hour, and is not the inbox. A cooled key is put back to `pending` and is not posted.
- A second live `run` exits 1. `acquireInstanceLock` does not replace a lock file it cannot read. Doctor may still report that file as stale.
- HTTP 401 and 403 are not retried. The process exits 2. The reauth alert, when `REAUTH_ALERT_ENABLED` is on, is at most one accepted POST per 24 hours and is not an outbox row.
- Any status from 200 through 299 means the receiver stored the wake. It does not mean later work finished.
- A row left in `sending` is claimed again after 300000 milliseconds.
