import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { Clock } from "../src/clock.ts";
import type { Config } from "../src/config.ts";
import type { WebhookBody } from "../src/domain.ts";
import { main } from "../src/cli.ts";
import { replayFailed } from "../src/replay.ts";
import { createLogger } from "../src/redact.ts";
import { Store } from "../src/store.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const WHEN = "2026-11-01T00:00:00.000Z";
const SECRET = "fixture-bearer-secret-9f3c";
const ALERT_SECRET = "fixture-alert-secret-aa11";
const ALERT_URL = "https://example.invalid/hooks/alerts";

function clockAt(start: number): Clock {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function baseConfig(dir: string, overrides?: Partial<Config>): Config {
  return {
    t3McpUrl: "https://example.invalid/mcp",
    oauthTokenPath: join(dir, "oauth-tokens.json"),
    oauthCallbackPort: 9,
    oauthRedirectUrl: "http://127.0.0.1:9/callback",
    oauthTimeoutMs: 1000,
    webhookUrl: "https://example.invalid/hooks/routine",
    webhookSecret: SECRET,
    databasePath: join(dir, "wake.sqlite"),
    registryPath: join(dir, "registry.json"),
    environmentId: ENV_ID,
    whitelist: { environmentIds: [], threadIds: [], runIds: [] },
    workflowRunIds: [],
    pollIntervalMs: 0,
    pollMinIntervalMs: 0,
    pollMaxEvents: 50,
    pollMaxAgeMs: null,
    includeSubagentChildren: false,
    maxSendsPerHour: 60,
    mcpRequestTimeoutMs: 30_000,
    webhookTimeoutMs: 15_000,
    webhookTargets: { alerts: { url: ALERT_URL, secret: ALERT_SECRET } },
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    autoEnrollIntervalMs: 30_000,
    outboxMaxAttempts: 5,
    startupReconnectMaxAttempts: 5,
    reauthAlertEnabled: false,
    retentionDays: 30,
    ...overrides,
  };
}

function body(eventId: string): WebhookBody {
  return {
    schemaVersion: 1,
    source: "events",
    eventType: "thread.needs_input",
    eventId,
    occurredAt: WHEN,
    environmentId: ENV_ID,
    projectId: null,
    threadId: THREAD_ID,
    runId: null,
    requestId: eventId,
    outcome: null,
    kind: "user_input",
    untrusted: true,
    notice: { class: "user_question", requestId: eventId },
  };
}

function failRow(store: Store, eventId: string, target: string | null): number {
  const inserted = store.acceptWake(
    { dedupKey: `input:${THREAD_ID}:${eventId}`, body: body(eventId) },
    WHEN,
    target,
  );
  assert.equal(inserted, true);
  const row = store.pendingOutbox(20).find((item) => item.dedupKey.endsWith(eventId));
  if (!row) throw new Error("missing outbox row");
  store.markOutbox(row.id, "failed", WHEN, "delivery failed");
  return row.id;
}

type OutboxView = { id: number; state: string; attempts: number; last_error: string | null; webhook_target: string | null };

function readOutbox(path: string): OutboxView[] {
  const db = new DatabaseSync(path);
  const rows = db.prepare("SELECT id, state, attempts, last_error, webhook_target FROM outbox ORDER BY id").all() as OutboxView[];
  db.close();
  return rows;
}

test("replay delivers a failed row and records another failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-replay-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const lines: string[] = [];
  const urls: string[] = [];
  try {
    failRow(store, "evt-ok", "alerts");
    failRow(store, "evt-bad", null);
    const config = baseConfig(dir);
    await replayFailed({
      store,
      config,
      log: createLogger([SECRET, ALERT_SECRET, ALERT_URL], (line) => lines.push(line)),
      clock: clockAt(Date.parse(WHEN)),
      limit: 20,
      dryRun: false,
      fetchImpl: async (url) => {
        urls.push(url);
        return new Response("{}", { status: url === ALERT_URL ? 200 : 400 });
      },
    });
    assert.deepEqual(urls, [ALERT_URL, config.webhookUrl]);
  } finally {
    store.close();
  }
  const rows = readOutbox(join(dir, "wake.sqlite"));
  assert.equal(rows[0]?.state, "accepted");
  assert.equal(rows[0]?.attempts, 2);
  assert.equal(rows[0]?.last_error, null);
  assert.equal(rows[0]?.webhook_target, "alerts");
  assert.equal(rows[1]?.state, "failed");
  assert.equal(rows[1]?.attempts, 2);
  assert.equal(rows[1]?.last_error, "delivery failed");
  const logged = lines.join("\n");
  assert.equal(logged.includes(SECRET), false);
  assert.equal(logged.includes(ALERT_SECRET), false);
  assert.equal(logged.includes(ALERT_URL), false);
  await rm(dir, { recursive: true, force: true });
});

test("dry-run and an id filter do not change other failed rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-replay-dry-"));
  const store = new Store(join(dir, "wake.sqlite"));
  let posts = 0;
  try {
    const first = failRow(store, "evt-1", "alerts");
    const second = failRow(store, "evt-2", "alerts");
    const config = baseConfig(dir);
    const dry = await replayFailed({
      store,
      config,
      log: createLogger([], () => undefined),
      clock: clockAt(Date.parse(WHEN)),
      limit: 20,
      dryRun: true,
      fetchImpl: async () => {
        posts += 1;
        return new Response("{}", { status: 200 });
      },
    });
    assert.equal(posts, 0);
    assert.deepEqual(
      dry.items.map((item) => item.action),
      ["dry-run", "dry-run"],
    );
    const selected = await replayFailed({
      store,
      config,
      log: createLogger([], () => undefined),
      clock: clockAt(Date.parse(WHEN)),
      id: second,
      limit: 20,
      dryRun: false,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    assert.deepEqual(selected.items.map((item) => item.id), [second]);
    const rows = readOutbox(config.databasePath);
    assert.equal(rows.find((row) => row.id === first)?.state, "failed");
    assert.equal(rows.find((row) => row.id === first)?.attempts, 1);
    assert.equal(rows.find((row) => row.id === second)?.state, "accepted");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("replay stops at the hourly send cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-replay-cap-"));
  const store = new Store(join(dir, "wake.sqlite"));
  let posts = 0;
  try {
    failRow(store, "evt-1", null);
    failRow(store, "evt-2", null);
    const result = await replayFailed({
      store,
      config: baseConfig(dir, { maxSendsPerHour: 1 }),
      log: createLogger([], () => undefined),
      clock: clockAt(Date.parse(WHEN)),
      limit: 20,
      dryRun: false,
      fetchImpl: async () => {
        posts += 1;
        return new Response("{}", { status: 200 });
      },
    });
    assert.equal(posts, 1);
    assert.equal(result.stoppedForRateLimit, true);
    assert.equal(result.items.length, 1);
    const rows = readOutbox(join(dir, "wake.sqlite"));
    assert.equal(rows[0]?.state, "accepted");
    assert.equal(rows[1]?.state, "failed");
    assert.equal(rows[1]?.attempts, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("retry-failed dry-run is the replay alias", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-replay-cli-"));
  const databasePath = join(dir, "wake.sqlite");
  const store = new Store(databasePath);
  const id = failRow(store, "evt-cli", "alerts");
  store.close();
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await main(
      ["retry-failed", "--dry-run", "--id", String(id)],
      {
        T3_MCP_URL: "https://example.invalid/mcp",
        GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
        GROK_BOT_WEBHOOK_SECRET: SECRET,
        ENVIRONMENT_ID: ENV_ID,
        DATABASE_PATH: databasePath,
        REGISTRY_PATH: join(dir, "registry.json"),
      },
      dir,
    );
    assert.equal(code, 0);
    assert.match(out, new RegExp(`replay id=${id} target=alerts result=dry-run`));
    assert.equal(out.includes(SECRET), false);
    const rows = readOutbox(databasePath);
    assert.equal(rows[0]?.state, "failed");
    assert.equal(rows[0]?.attempts, 1);
  } finally {
    process.stdout.write = write;
    await rm(dir, { recursive: true, force: true });
  }
});
