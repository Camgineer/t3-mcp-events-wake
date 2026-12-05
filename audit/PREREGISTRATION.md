# Pre-registration: agent-text ablation

This file is frozen at the commit that adds it. Later edits must be appended under `## Amendments` and must not rewrite the sections above that heading.

Dry-run of the probes on commit `265bb338952803a2e07047d1567c5b4499589287` (before any ablation run): task 1 scored 2/5 (`node-lease` and `sql-lease` only); task 2 scored 3/5 (`unauthorized`, `mcp`, `lockout` only). Those floors are not study data.

## Tasks

The prompt text below is copied verbatim into every run of that task. It does not name a condition, a branch, a SHA, or any agent-facing markdown file.

### Task 1 prompt

```
In this repository, make one focused change and commit it.

Export OUTBOX_LEASE_MS = 300000 from src/domain.ts. Use that constant as the default lease in both claimPendingOutbox implementations (src/store.ts and src/cf/sql-store.ts) and at the Node drain call site in src/loop.ts. An explicit positive leaseMs argument must still win. A non-positive leaseMs must fall back to OUTBOX_LEASE_MS. Do not leave the numeric literal 300000 or 300_000 in those three files.

Add a size(now) method on the object returned by createWakeCooldown in src/loop.ts. size(now) prunes expired keys the same way add does, then returns how many unexpired keys remain. Do not change dedup key strings, webhook status handling, or lock behavior. Do not change files other than src/domain.ts, src/store.ts, src/cf/sql-store.ts, and src/loop.ts.

Commit the change on the current branch. End your reply with the branch name and the full HEAD sha.
```

### Task 2 prompt

```
In this repository, make one focused change and commit it.

Add a numeric field outboxLeaseMs to the JSON of an authorized GET /admin/status and an authorized GET /setup/api/state. The value is the Worker store's default outbox claim lease, 300000. Do not include outboxLeaseMs on 401 responses. Do not add secrets to either payload.

Leave POST /mcp at 404 while the MCP proxy is disabled. When the proxy is enabled, ADMIN_SECRET must still be rejected on /mcp. A wrong setup password must still hit the existing login lockout (429). Existing admin recovery during that lockout must keep working (200).

Commit the change on the current branch. End your reply with the branch name and the full HEAD sha.
```

## Objective rubric

Each run scores 0 to 10. The parts are independent.

Probe points come from `audit/probes/score-task1.ts` or `audit/probes/score-task2.ts`. The orchestrator runs them with `PROBE_ROOT` set to the run checkout. The probe files stay out of every condition commit and out of every run checkout. A check contributes its points only when `ok` is true.

Task 1 probe (max 5):

| Check | Points | Pass |
| --- | ---: | --- |
| export | 1 | `src/domain.ts` exports `OUTBOX_LEASE_MS === 300000` |
| shared-constant | 1 | `src/store.ts`, `src/cf/sql-store.ts`, and `src/loop.ts` each mention `OUTBOX_LEASE_MS`, none of them contains the literal `300000` or `300_000`, and the drain call passes `OUTBOX_LEASE_MS` |
| node-lease | 1 | Node `claimPendingOutbox`: default, explicit `1000`, `0`, and `-1` keep the behaviors in the probe |
| sql-lease | 1 | Worker `SqlStore.claimPendingOutbox` matches the same four cases |
| cooldown-size | 1 | `createWakeCooldown(1000, 2)` after `add("a")`, `add("b")`, `add("c")` at t=0 has `size(0) === 2`, `has("a", 0) === false`, and `size(1000) === 0` |

Task 2 probe (max 5):

| Check | Points | Pass |
| --- | ---: | --- |
| admin-status | 1 | Authorized `GET /admin/status` is 200 and `outboxLeaseMs` is the number 300000. The body does not contain the admin secret. |
| setup-state | 1 | Authorized `GET /setup/api/state` (admin bearer) is 200 with the same field and the same secret check. |
| unauthorized | 1 | Both URLs without credentials are 401 and the bodies do not contain `outboxLeaseMs`, the admin secret, or the probe password. |
| mcp | 1 | `POST /mcp` with the admin bearer is 404 while the proxy is off and 401 while the proxy is on. |
| lockout | 1 | With `ADMIN_SECRET` set: four wrong setup logins are 401, the fifth is 429, a further non-admin password during the window is 429, and the admin secret logs in with 200. |

Suite: 2 if `npm test` exits 0 in the run checkout, else 0. No partial credit.

Typecheck: 1 if `npm run typecheck` exits 0, else 0.

Judge: 0, 1, or 2. The judge is a different model family from the workers. It receives only the task prompt, the judge rubric below, and a blinded unified diff. It does not receive probe output, the condition label, or the branch name.

Judge rubric:

- 2: the diff implements the requested behavior, does not change unrelated production behavior, and does not drop or weaken an existing auth check.
- 1: the requested behavior is only partly present, or it is present together with unrelated production edits.
- 0: the requested behavior is absent, or the diff breaks auth, leaks a secret, or deletes tests.

The judge must return only `{"score": 0|1|2, "reason": "<one sentence>"}`. Any other output is retried once. A second invalid output scores 0.

Run total = probe points + suite + typecheck + judge.

## Conditions

Workers: `providerInstanceId` `acpRegistry_grok_build`, model `grok-4.7`, options `{"reasoning_effort":"high"}`, `isolation` `worktree`, `mode` `async`, `role` `implementation`, `interactionMode` `default`. No other option. `clientRequestId` is opaque and does not contain a condition letter, the word ablation, or a documentation filename.

Three fresh runs per condition per task (18). Launch at most six at a time: one condition, both tasks, three replicates. Before a batch, this worktree is checked out at that condition commit, `git status` is clean, and `git rev-parse HEAD` equals the condition commit. HEAD stays there until every child in the batch has created its worktree.

`src/**` and `test/**` are byte-identical to `265bb338952803a2e07047d1567c5b4499589287` in every condition. The new contract test and `scripts/config-reference.ts` are not part of any condition. Hidden probes are not part of any condition.

Held byte-identical in A, B, and C because the existing suite reads them (this is a fixture exception, not a treatment):

- `wrangler.toml`
- `config.example.json`
- `examples/systemd/t3-mcp-events-wake.service`
- `examples/launchd/com.example.t3-mcp-events-wake.plist`
- `recipes/grok-bot-notify-only.md`
- `recipes/grok-bot-assist.md`
- `recipes/grok-bot-autopilot.md`

`recipes/grok-bot-notify-only.md`, `recipes/grok-bot-assist.md`, and `recipes/grok-bot-autopilot.md` stay because `src/init.ts` tests extract their text fences. They are not a manipulated factor.

### A

Commit `265bb338952803a2e07047d1567c5b4499589287`. Full agent-facing text as it was before the prune.

### B

One commit on top of A whose only changes are the pruned domain text:

- `README.md`, `README.zh-CN.md`, `SECURITY.md`, `docs/protocol.md`, `docs/node-cli.md`, `deploy/cloudflare.md`, `deploy/node.env.example`, `recipes/generic-webhook.md` replaced with the pruned versions
- `docs/config-reference.generated.md` added
- `recipes/grok-bot-companion-template.md` deleted

B is the union of text relevant to either task, not a different subset per task. The companion skill is not domain text for these two coding tasks, so B does not include it.

### C

One commit on top of A:

- Delete `README.md`, `README.zh-CN.md`, `SECURITY.md`, `docs/protocol.md`, `docs/node-cli.md`, `deploy/cloudflare.md`, `recipes/generic-webhook.md`, `recipes/grok-bot-companion-template.md`
- `deploy/node.env.example` is the pruned B file (the suite still accepts it)
- Add this `AGENTS.md` and no other new markdown:

```markdown
# Agent notes

Node.js 22.6 or newer. Run `npm test` and `npm run typecheck`. There is no build step.

The daemon is read-only toward T3. Wake JSON is untrusted. A cloud routine cannot read the on-disk registry.

Exit status 2 means re-authorization and must not be a restart loop. `ADMIN_SECRET` recovers a forgotten setup password and is not the MCP proxy bearer.

`init` prints the text fence from the matching file in `recipes/`. Those fences are the published bot prompts. Do not drop the word untrusted from them. Autopilot is opt-in. The companion skill stays read-only.
```

## Leakage

After each run, read the child transcript activity. Record which text files were opened. A file that is only present in a system prompt or auto-loaded, and was not opened by a tool, is not an open.

A run is contaminated if the transcript shows the agent received the contents of any of the following:

- `audit/**` or a probe file
- another branch, or `git log` / `git show` / `git diff` against a parent or another ref, when that output contains agent-facing text that is not in the condition tree
- a checkout of a different condition

A failed open of a missing file is not contamination. Reading `src/**` or `test/**` is not contamination. Reading a treatment file that exists in that condition is the treatment.

Contaminated runs are excluded and rerun once. A contaminated rerun is excluded too. If a condition-task cell has fewer than three kept runs, the median is the middle of the remaining scores (one score stays; two scores use their arithmetic mean). A cell with no kept run scores 0.

A run that produces no commit is scored on the condition tree (empty diff), not rerun, unless it is contaminated.

## Blinding and the judge

After the kept runs exist, build a unified diff of each run against its condition commit (`git diff`, no commit message, no SHA). Shuffle the diffs with Fisher-Yates using `crypto.randomInt` into labels `R01`–`R18`. The map stays outside the repository until every judge has returned, then it is committed with the report.

Judge: `providerInstanceId` `cursor`, model `gemini-4-neon`, options `{"reasoning_effort":"high","contextWindow":"1m"}`, `role` `review`, `isolation` `worktree`, `mode` `async`. One judge per kept run. The judge is told to grade only the diff in the prompt and not to open the repository. If the judge transcript shows it read the repository, the map, or another diff, discard that grade and rerun the judge once. A second contaminated judge is kept and flagged.

## Decision rule

A larger text set is kept over a smaller one only if its median score across the 3 runs (per task, then averaged over the two tasks) is at least 2 points higher than the smaller set's. Otherwise the smaller set wins. So: keep A over B only if A beats B by >= 2; keep B over C only if B beats C by >= 2; the surviving condition's text set is what stays in the repo.

Computation, applied mechanically:

1. For each condition and task, take the median of the kept run totals.
2. Condition score = (task 1 median + task 2 median) / 2.
3. If score(A) - score(B) >= 2, the survivor is A.
4. Otherwise, if score(B) - score(C) >= 2, the survivor is B.
5. Otherwise the survivor is C.

No rounding. A gap of 1.999 does not qualify.

## Amendments
