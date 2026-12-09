import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import { derivePurposeKey } from "../src/cf/auth-crypto.ts";
import type { CfConfig } from "../src/cf/config.ts";
import { parseCfConfig } from "../src/cf/config.ts";
import type { CfDurableObjectNamespace, CfEnv, CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import worker from "../src/cf/index.ts";
import type { SqlStore } from "../src/cf/sql-store.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { Clock } from "../src/clock.ts";
import { inputDedupKey, settledDedupKey, watchDedupKey, type PollPage, type ThreadReadView } from "../src/domain.ts";
import type { ListedEventType } from "../src/protocol.ts";

import { ReauthRequiredError } from "../src/session.ts";
import {
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  parseSubscribeResult,
  parseWebhookDelivery,
  selectWebhookTypes,
  subscribeParams,
  unsubscribeParams,
} from "../src/subscribe.ts";
import {
  base64ToBytes,
  constantTimeEqual,
  generateWebhookSecret,
  REAUTH_LINK_PURPOSE,
  signStandardWebhook,
  signedLinkToken,
  verifySignedLinkToken,
  verifyStandardWebhook,
} from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "00000000-0000-4000-8000-000000000001";
const THREAD = "00000000-0000-4000-8000-000000000002";
const RUN = "00000000-0000-4000-8000-000000000003";
const PROJECT = "00000000-0000-4000-8000-000000000004";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const WEBHOOK_SECRET = "webhook-secret-do-not-leak";
const WEBHOOK_URL = "https://hook.example/do-not-leak-url";
const PUBLIC_BASE = "https://wake.example";
const CURSOR = "cursor-do-not-leak-9f3c";
const OFFICIAL_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const OFFICIAL_ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const OFFICIAL_TS = 1614265330;
const OFFICIAL_BODY = '{"test": 2432232314}';
const OFFICIAL_SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

type Hit = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

class NodeSqlStorage implements CfSqlStorage {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  exec(query: string, ...bindings: SqlValue[]): CfSqlCursor {
    const sql = query.trim();
    const stmt = this.db.prepare(sql);
    const args = bindings.map((value): SQLInputValue => {
      if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
        return value;
      }
      if (value instanceof Uint8Array) return value;
      return new Uint8Array(value);
    });
    if (/^(select|pragma|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = stmt.all(...args) as Array<Record<string, unknown>>;
      return { toArray: () => rows, changes: 0, rowsWritten: rows.length, lastInsertRowid: 0 };
    }
    const result = stmt.run(...args);
    const changes = Number(result.changes ?? 0);
    return {
      toArray: () => [],
      changes,
      rowsWritten: changes,
      lastInsertRowid: Number(result.lastInsertRowid ?? 0),
    };
  }
}

function clockAt(start: number): Clock {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key.toLowerCase()] = value;
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
  return out;
}

function recordingFetch(hits: Hit[], statusFor: (index: number) => number | Promise<number> = () => 200): FetchLike {
  return async (url, init) => {
    hits.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return new Response("{}", { status: await statusFor(hits.length), headers: { "content-type": "application/json" } });
  };
}

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: "https://mcp.example/t3",
    publicBaseUrl: PUBLIC_BASE,
    adminSecret: ADMIN,
    environmentId: ENV,
    webhookUrl: WEBHOOK_URL,
    webhookSecret: WEBHOOK_SECRET,
    webhookTargets: {},
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    whitelist: { environmentIds: [], threadIds: [], runIds: [] },
    workflowRunIds: [],
    includeSubagentChildren: false,
    pollIntervalMs: 5000,
    pollMaxEvents: 50,
    maxSendsPerHour: 60,
    webhookTimeoutMs: 15_000,
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    ingressMode: "auto",
    subscriptionTtlMs: 3_600_000,
    outboxMaxAttempts: 5,
    settleCoalesceMs: 0,
    reauthAlertEnabled: false,
    retentionDays: 30,
    enableMcpProxy: false,
    mcpProxySecret: "",
    mcpProxyDenyTools: [],
    ...overrides,
  };
}

class FakeSession implements BridgeSession {
  readonly subscribes: Record<string, unknown>[] = [];
  readonly polls: Array<{ name: string; arguments: unknown; cursor: string | null }> = [];
  readonly reads: Array<{ environmentId: string; threadId: string }> = [];
  closed = 0;
  listed: ListedEventType[] = [
    { name: "thread.run_settled", delivery: ["poll"] },
    { name: "thread.needs_input", delivery: ["poll"] },
  ];
  truncated = false;
  pollPage: (name: string) => PollPage = () => ({
    events: [],
    cursor: CURSOR,
    hasMore: false,
    truncated: false,
    nextPollMs: null,
  });
  readResult: { available: false } | { available: true; view: ThreadReadView } = { available: false };

  listEvents(): Promise<ListedEventType[]> {
    return Promise.resolve(this.listed);
  }

  subscribe(params: Record<string, unknown>): Promise<unknown> {
    this.subscribes.push(params);
    return Promise.resolve({
      id: `sub-${String(params.name)}`,
      cursor: CURSOR,
      truncated: this.truncated,
      refreshBefore: "2026-11-01T01:00:00.000Z",
    });
  }

  poll(request: {
    name: string;
    arguments: unknown;
    cursor: string | null;
  }): Promise<PollPage> {
    this.polls.push({ name: request.name, arguments: request.arguments, cursor: request.cursor });
    return Promise.resolve(this.pollPage(request.name));
  }

  readThread(input: { environmentId: string; threadId: string }): Promise<FakeSession["readResult"]> {
    this.reads.push(input);
    return Promise.resolve(this.readResult);
  }

  listThreads(): Promise<{ available: false }> {
    return Promise.resolve({ available: false });
  }

  close(): Promise<void> {
    this.closed += 1;
    return Promise.resolve();
  }
}

function harness(options: {
  config?: Partial<CfConfig>;
  session?: FakeSession;
  sessionFactory?: (session: FakeSession) => BridgeSession | Promise<BridgeSession>;
  hits?: Hit[];
  statusFor?: (index: number) => number | Promise<number>;
  lines?: string[];
  alarms?: number[];
}): {
  runtime: WakeBridgeRuntime;
  session: FakeSession;
  hits: Hit[];
  lines: string[];
  alarms: number[];
  db: DatabaseSync;
  clock: Clock;
} {
  const db = new DatabaseSync(":memory:");
  const session = options.session ?? new FakeSession();
  const hits = options.hits ?? [];
  const lines = options.lines ?? [];
  const alarms = options.alarms ?? [];
  const clock = clockAt(NOW);
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(db),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.statusFor),
    clock,
    sessionFactory: async () => (options.sessionFactory ? options.sessionFactory(session) : session),
    finishAuth: async () => undefined,
    scheduleAlarm: (epochMs) => {
      alarms.push(epochMs);
    },
    log: { log: (line) => lines.push(line) },
  });
  return { runtime, session, hits, lines, alarms, db, clock };
}

function assertClean(text: string, extra: readonly string[] = []): void {
  const secrets = [ADMIN, WEBHOOK_SECRET, WEBHOOK_URL, PUBLIC_BASE, CURSOR, OFFICIAL_SECRET, "whsec_", ...extra];
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false);
  }
}

async function signedBody(
  secret: string,
  body: unknown,
  headers: Record<string, string> = {},
  timestampSec = Math.floor(NOW / 1000),
): Promise<Request> {
  const raw = JSON.stringify(body);
  const signature = await signStandardWebhook({
    secret,
    webhookId: "msg_runtime",
    timestampSec,
    rawBody: raw,
  });
  return new Request(`${PUBLIC_BASE}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": "msg_runtime",
      "webhook-timestamp": String(timestampSec),
      "webhook-signature": signature,
      ...headers,
    },
    body: raw,
  });
}

function admin(pathname: string, token: string, body?: unknown, method = "POST"): Request {
  return new Request(`${PUBLIC_BASE}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const registrationBody = {
  resync: false,
  environmentId: ENV,
  threadId: THREAD,
  runId: RUN,
  projectId: PROJECT,
  title: "fixture",
  link: "https://example.invalid/threads/fixture",
  chatId: "chat-1",
};

test("standard webhooks official vector, tamper, stale timestamp, and multi-signature", async () => {
  const signed = await signStandardWebhook({
    secret: OFFICIAL_SECRET,
    webhookId: OFFICIAL_ID,
    timestampSec: OFFICIAL_TS,
    rawBody: OFFICIAL_BODY,
  });
  assert.equal(signed, OFFICIAL_SIG);
  const headers = {
    "webhook-id": OFFICIAL_ID,
    "webhook-timestamp": String(OFFICIAL_TS),
    "webhook-signature": OFFICIAL_SIG,
  };
  assert.equal(
    await verifyStandardWebhook({
      secret: OFFICIAL_SECRET,
      headers,
      rawBody: OFFICIAL_BODY,
      nowSec: OFFICIAL_TS,
    }),
    true,
  );
  assert.equal(
    await verifyStandardWebhook({
      secret: OFFICIAL_SECRET,
      headers: new Headers(headers),
      rawBody: OFFICIAL_BODY,
      nowSec: OFFICIAL_TS,
    }),
    true,
  );
  assert.equal(
    await verifyStandardWebhook({
      secret: OFFICIAL_SECRET,
      headers,
      rawBody: '{"test": 2432232315}',
      nowSec: OFFICIAL_TS,
    }),
    false,
  );
  assert.equal(
    await verifyStandardWebhook({
      secret: OFFICIAL_SECRET,
      headers,
      rawBody: OFFICIAL_BODY,
      nowSec: OFFICIAL_TS + 301,
    }),
    false,
  );
  assert.equal(
    await verifyStandardWebhook({
      secret: OFFICIAL_SECRET,
      headers: { ...headers, "webhook-signature": `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${OFFICIAL_SIG}` },
      rawBody: OFFICIAL_BODY,
      nowSec: OFFICIAL_TS,
    }),
    true,
  );
  const generated = generateWebhookSecret();
  assert.equal(generated.startsWith("whsec_"), true);
  const key = base64ToBytes(generated.slice("whsec_".length));
  assert.ok(key);
  assert.equal(key.byteLength, 32);
  const round = await signStandardWebhook({
    secret: generated,
    webhookId: OFFICIAL_ID,
    timestampSec: OFFICIAL_TS,
    rawBody: OFFICIAL_BODY,
  });
  assert.equal(
    await verifyStandardWebhook({
      secret: generated,
      headers: { ...headers, "webhook-signature": round },
      rawBody: OFFICIAL_BODY,
      nowSec: OFFICIAL_TS,
    }),
    true,
  );
  const same = new Uint8Array([1, 2, 3]);
  assert.equal(constantTimeEqual(same, new Uint8Array([1, 2, 3])), true);
  assert.equal(constantTimeEqual(same, new Uint8Array([1, 2, 4])), false);
  assert.equal(constantTimeEqual(same, new Uint8Array([1, 2])), false);
});

test("signed link tokens verify, expire, and reject tampering", async () => {
  const nowSec = 1_700_000_000;
  const token = await signedLinkToken({ secret: ADMIN, purpose: REAUTH_LINK_PURPOSE, expSec: nowSec + 900 });
  assert.equal(
    await verifySignedLinkToken({ secret: ADMIN, token, purpose: REAUTH_LINK_PURPOSE, nowSec }),
    true,
  );
  assert.equal(
    await verifySignedLinkToken({ secret: ADMIN, token, purpose: REAUTH_LINK_PURPOSE, nowSec: nowSec + 901 }),
    false,
  );
  assert.equal(
    await verifySignedLinkToken({ secret: ADMIN, token, purpose: "other", nowSec }),
    false,
  );
  const other = await signedLinkToken({ secret: ADMIN, purpose: "other", expSec: nowSec + 900 });
  assert.equal(
    await verifySignedLinkToken({ secret: ADMIN, token: other, purpose: REAUTH_LINK_PURPOSE, nowSec }),
    false,
  );
  const [payload, signature] = token.split(".");
  assert.ok(payload && signature);
  const flipped = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${signature}`;
  assert.equal(
    await verifySignedLinkToken({ secret: ADMIN, token: flipped, purpose: REAUTH_LINK_PURPOSE, nowSec }),
    false,
  );
  const resigned = `${payload}.${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`;
  assert.equal(
    await verifySignedLinkToken({ secret: ADMIN, token: resigned, purpose: REAUTH_LINK_PURPOSE, nowSec }),
    false,
  );
});

test("events/subscribe params, unsubscribe params, and delivery parsing", () => {
  assert.equal(EVENTS_SUBSCRIBE_METHOD, "events/subscribe");
  assert.equal(EVENTS_UNSUBSCRIBE_METHOD, "events/unsubscribe");
  const params = subscribeParams({
    name: "thread.run_settled",
    url: `${PUBLIC_BASE}/webhook`,
    secret: OFFICIAL_SECRET,
    cursor: null,
    ttlMs: 3_600_000,
    arguments: { threadIds: [THREAD], projectIds: [], workflowRunIds: [], includeSubagentChildren: false },
  });
  assert.deepEqual(params, {
    name: "thread.run_settled",
    delivery: { mode: "webhook", url: `${PUBLIC_BASE}/webhook`, secret: OFFICIAL_SECRET },
    cursor: null,
    arguments: { threadIds: [THREAD] },
    ttlMs: 3_600_000,
  });
  assert.deepEqual(
    unsubscribeParams({ name: "thread.needs_input", url: `${PUBLIC_BASE}/webhook`, secret: OFFICIAL_SECRET }),
    { name: "thread.needs_input", delivery: { mode: "webhook", url: `${PUBLIC_BASE}/webhook`, secret: OFFICIAL_SECRET } },
  );
  const parsed = parseSubscribeResult({
    id: "sub-1",
    cursor: CURSOR,
    truncated: true,
    refreshBefore: "2026-11-01T01:00:00.000Z",
  });
  assert.deepEqual(parsed, {
    id: "sub-1",
    cursor: CURSOR,
    truncated: true,
    expiresAt: "2026-11-01T01:00:00.000Z",
  });
  assert.equal(parseSubscribeResult({ id: "sub-2", expiresAt: null }).cursor, null);
  assert.throws(() => parseSubscribeResult({ cursor: "x" }), /id/);
  assert.deepEqual(parseWebhookDelivery({ type: "verification", challenge: "abc" }), {
    kind: "verification",
    challenge: "abc",
  });
  assert.deepEqual(
    parseWebhookDelivery({
      eventId: "evt-1",
      name: "thread.needs_input",
      timestamp: WHEN,
      data: { threadId: THREAD },
    }),
    {
      kind: "event",
      name: "thread.needs_input",
      event: { eventId: "evt-1", timestamp: WHEN, data: { threadId: THREAD } },
    },
  );
  assert.deepEqual(parseWebhookDelivery({ type: "verification", challenge: "" }), { kind: "invalid" });
  assert.deepEqual(parseWebhookDelivery({ eventId: "evt-1" }), { kind: "invalid" });
  const ready = selectWebhookTypes([
    { name: "thread.run_settled", delivery: ["webhook", "poll"] },
    { name: "thread.needs_input", delivery: ["webhook"] },
    { name: "pr.watch_wake", delivery: ["webhook"] },
  ]);
  assert.equal(ready.requiredReady, true);
  assert.equal(ready.watch, "webhook");
  assert.deepEqual(ready.webhookTypes, ["thread.run_settled", "thread.needs_input", "pr.watch_wake"]);
  const pollOnly = selectWebhookTypes([
    { name: "thread.run_settled", delivery: ["poll"] },
    { name: "thread.needs_input", delivery: ["poll"] },
    { name: "pr.watch_wake", delivery: ["poll"] },
  ]);
  assert.equal(pollOnly.requiredReady, false);
  assert.equal(pollOnly.watch, "not_webhook");
  assert.deepEqual(pollOnly.webhookTypes, []);
  const absent = selectWebhookTypes([
    { name: "thread.run_settled", delivery: ["webhook"] },
    { name: "thread.needs_input", delivery: ["webhook"] },
  ]);
  assert.equal(absent.watch, "absent");
});

test("parseCfConfig defaults, ingress mode, and webhook target env resolution", () => {
  const bridge: CfDurableObjectNamespace = {
    idFromName: (name) => ({ toString: () => name }),
    get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
  };
  const defaults = parseCfConfig({ WAKE_BRIDGE: bridge });
  assert.equal(defaults.ingressMode, "auto");
  assert.equal(defaults.subscriptionTtlMs, 3_600_000);
  assert.equal(defaults.pollIntervalMs, 3000);
  assert.equal(defaults.reauthAlertEnabled, false);
  assert.throws(() => parseCfConfig({ WAKE_BRIDGE: bridge, INGRESS_MODE: "push" }), /INGRESS_MODE/);
  const named = parseCfConfig({
    WAKE_BRIDGE: bridge,
    WEBHOOK_TARGETS: JSON.stringify({
      primary: { url: "https://inline.example/hook", secret: "inline-secret-value" },
      fromEnv: { urlEnv: "TARGET_URL", secretEnv: "TARGET_SECRET", url: "https://fallback.example/hook", secret: "fallback-secret-value" },
    }),
    TARGET_URL: "https://env.example/hook",
    TARGET_SECRET: "env-secret-value",
    GROK_BOT_WEBHOOK_URL: "https://bot.example/hook",
    WEBHOOK_URL: "https://ignored.example/hook",
    GROK_BOT_WEBHOOK_SECRET: "bot-secret-value",
  });
  assert.equal(named.webhookUrl, "https://bot.example/hook");
  assert.equal(named.webhookSecret, "bot-secret-value");
  assert.deepEqual(named.webhookTargets.primary, {
    url: "https://inline.example/hook",
    secret: "",
  });
  assert.deepEqual(named.webhookTargets.fromEnv, {
    url: "https://env.example/hook",
    secret: "env-secret-value",
  });
});

test("webhook challenge, signature rejection, routed delivery, dedup, and auto-unregister", async () => {
  const { runtime, hits, lines, db } = harness({ config: { autoUnregister: true } });
  runtime.store.setSigningSecret(OFFICIAL_SECRET);
  const challenge = await runtime.fetch(
    await signedBody(OFFICIAL_SECRET, { type: "verification", challenge: "ch_ok" }),
  );
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), '{"challenge":"ch_ok"}');
  const bad = await runtime.fetch(
    await signedBody(OFFICIAL_SECRET, { type: "verification", challenge: "nope" }).then(async (request) => {
      const raw = await request.text();
      const headers = new Headers(request.headers);
      headers.set("webhook-signature", "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
      return new Request(request.url, { method: "POST", headers, body: raw });
    }),
  );
  assert.equal(bad.status, 401);
  const stale = await runtime.fetch(
    await signedBody(OFFICIAL_SECRET, { type: "verification", challenge: "late" }, {}, 1),
  );
  assert.equal(stale.status, 401);

  const registered = await runtime.fetch(admin("/admin/register", ADMIN, registrationBody));
  assert.equal(registered.status, 200);
  const subHeaders = { "x-mcp-subscription-id": "sub-live" };
  for (const name of ["thread.needs_input", "pr.watch_wake", "thread.run_settled"]) {
    runtime.store.saveSubscription({
      eventType: name,
      subscriptionId: "sub-live",
      secret: OFFICIAL_SECRET,
      expiresAt: "2026-12-01T00:00:00.000Z",
      updatedAt: WHEN,
    });
  }
  const wrongSub = await runtime.fetch(
    await signedBody(
      OFFICIAL_SECRET,
      {
        eventId: "evt-input",
        name: "thread.needs_input",
        timestamp: WHEN,
        data: { threadId: THREAD, runId: RUN, requestId: "req-1", kind: "approval", occurredAt: WHEN },
      },
      { "x-mcp-subscription-id": "other-sub" },
    ),
  );
  assert.equal(wrongSub.status, 401);
  assert.equal(hits.length, 0);

  const input = {
    eventId: "evt-input",
    name: "thread.needs_input",
    timestamp: WHEN,
    data: { threadId: THREAD, runId: RUN, requestId: "req-1", kind: "user_input", occurredAt: WHEN, projectId: PROJECT },
  };
  assert.equal((await runtime.fetch(await signedBody(OFFICIAL_SECRET, input, subHeaders))).status, 200);
  assert.equal((await runtime.fetch(await signedBody(OFFICIAL_SECRET, input, subHeaders))).status, 200);
  const watch = {
    eventId: "evt-watch",
    name: "pr.watch_wake",
    timestamp: WHEN,
    data: { threadId: THREAD, summary: "watching", outcome: "updated", watchEnded: false, occurredAt: WHEN },
  };
  assert.equal((await runtime.fetch(await signedBody(OFFICIAL_SECRET, watch, subHeaders))).status, 200);
  const settled = {
    eventId: "evt-settled",
    name: "thread.run_settled",
    timestamp: WHEN,
    data: { threadId: THREAD, runId: RUN, outcome: "completed", occurredAt: WHEN, projectId: PROJECT },
  };
  assert.equal((await runtime.fetch(await signedBody(OFFICIAL_SECRET, settled, subHeaders))).status, 200);

  assert.equal(hits.length, 3);
  const bodies = hits.map((hit) => JSON.parse(hit.body) as { eventType: string; chatId?: string; source: string });
  assert.deepEqual(bodies.map((body) => body.eventType), ["thread.needs_input", "pr.watch_wake", "thread.run_settled"]);
  assert.equal(bodies[0]?.chatId, "chat-1");
  assert.equal(bodies[0]?.source, "events");
  assert.deepEqual(
    hits.map((hit) => hit.headers["idempotency-key"]),
    [inputDedupKey(THREAD, "req-1"), watchDedupKey("evt-watch"), settledDedupKey(THREAD, RUN)],
  );
  for (const hit of hits) {
    assert.equal(hit.headers.authorization, `Bearer ${WEBHOOK_SECRET}`);
    assert.equal(hit.headers.authorization?.includes(ADMIN), false);
    assertClean(hit.body);
  }
  assert.equal(runtime.store.listRegistrations().length, 0);
  const retired = runtime.store.getRetiredThread(ENV, THREAD);
  assert.ok(retired);
  assert.equal(retired.retiredRunId, RUN);
  const stored = db.prepare("SELECT body_json FROM outbox").all() as Array<{ body_json: string }>;
  assert.equal(stored.length, 3);
  for (const row of stored) assertClean(row.body_json);
  assertClean(lines.join("\n"));

  const again = await runtime.fetch(admin("/admin/register", ADMIN, registrationBody));
  assert.equal(again.status, 200);
  assert.equal(runtime.store.getRetiredThread(ENV, THREAD), undefined);
  assert.equal(runtime.store.listRegistrations().length, 1);
});

test("syncTick webhook mode subscribes, renews the signing secret, and catches up truncated snapshots", async () => {
  const session = new FakeSession();
  session.listed = [
    { name: "thread.run_settled", delivery: ["webhook"] },
    { name: "thread.needs_input", delivery: ["webhook"] },
    { name: "pr.watch_wake", delivery: ["webhook"] },
  ];
  session.readResult = {
    available: true,
    view: {
      projectId: PROJECT,
      title: "fixture",
      link: "https://example.invalid/threads/fixture",
      status: "running",
      latestRunId: RUN,
      activeRunId: RUN,
      pendingRequestCount: 0,
      pendingRequests: [],
      recentRuns: [{ runId: RUN, status: "running", completedAt: null }],
    },
  };
  const { runtime, hits, lines, alarms } = harness({ session });
  assert.equal((await runtime.fetch(admin("/admin/register", ADMIN, registrationBody))).status, 200);
  const first = await runtime.syncTick();
  assert.deepEqual(first, { ingress: "webhook", auth: "ok" });
  assert.equal(session.subscribes.length, 3);
  assert.equal(session.reads.length, 1);
  assert.equal(hits.length, 0);
  assert.equal(alarms.length, 0);
  const secret = (session.subscribes[0]?.delivery as { secret?: string } | undefined)?.secret ?? "";
  assert.equal(secret.startsWith("whsec_"), true);
  assert.equal(base64ToBytes(secret.slice("whsec_".length))?.byteLength, 32);
  for (const call of session.subscribes) {
    const delivery = call.delivery as { mode: string; url: string; secret: string };
    assert.equal(delivery.mode, "webhook");
    assert.equal(delivery.url, `${PUBLIC_BASE}/webhook`);
    assert.equal(delivery.secret, secret);
    assert.equal(call.ttlMs, 3_600_000);
    assert.equal(call.cursor, null);
    assert.deepEqual(call.arguments, { threadIds: [THREAD], projectIds: [PROJECT] });
  }
  session.readResult = {
    available: true,
    view: {
      projectId: PROJECT,
      title: "fixture",
      link: "https://example.invalid/threads/fixture",
      status: "idle",
      latestRunId: RUN,
      activeRunId: null,
      pendingRequestCount: 0,
      pendingRequests: [],
      recentRuns: [{ runId: RUN, status: "completed", completedAt: WHEN }],
    },
  };
  session.truncated = true;
  const second = await runtime.syncTick();
  assert.deepEqual(second, { ingress: "webhook", auth: "ok" });
  assert.equal(session.subscribes.length, 6);
  for (const call of session.subscribes.slice(3)) {
    const delivery = call.delivery as { secret: string };
    assert.equal(delivery.secret, secret);
    assert.equal(call.cursor, CURSOR);
    assert.equal(call.ttlMs, 3_600_000);
  }
  assert.equal(session.reads.length, 2);
  assert.deepEqual(session.reads[1], { environmentId: ENV, threadId: THREAD });
  assert.equal(alarms.length, 0);
  assert.equal(hits.length, 1);
  const caught = JSON.parse(hits[0]?.body ?? "{}") as { source?: string; eventType?: string; runId?: string };
  assert.equal(caught.source, "snapshot");
  assert.equal(caught.eventType, "thread.run_settled");
  assert.equal(caught.runId, RUN);
  assert.equal(runtime.store.getSigningSecret(), secret);
  const status = await runtime.fetch(admin("/admin/status", ADMIN, undefined, "GET"));
  assert.equal(status.status, 200);
  const statusText = await status.text();
  assertClean(statusText, [secret]);
  const view = JSON.parse(statusText) as {
    ingressMode: string;
    activeIngress: string;
    cursors: Array<{ present: boolean; ageMs: number | null }>;
    subscriptions: Array<{ secret?: string; id: string }>;
  };
  assert.equal(view.ingressMode, "auto");
  assert.equal(view.activeIngress, "webhook");
  assert.equal(view.cursors.every((cursor) => cursor.present && cursor.ageMs === 0), true);
  assert.equal(view.subscriptions.every((row) => row.secret === undefined && row.id.startsWith("sub-")), true);
  assertClean(lines.join("\n"), [secret]);
});

test("syncTick falls back to events/poll and schedules a durable object alarm", async () => {
  const session = new FakeSession();
  session.pollPage = (name) => ({
    events:
      name === "thread.needs_input"
        ? [
            {
              eventId: "evt-poll",
              timestamp: WHEN,
              data: {
                threadId: THREAD,
                runId: RUN,
                requestId: "req-poll",
                kind: "approval",
                occurredAt: WHEN,
                projectId: PROJECT,
              },
            },
          ]
        : [],
    cursor: CURSOR,
    hasMore: false,
    truncated: false,
    nextPollMs: null,
  });
  const { runtime, hits, alarms } = harness({ session });
  assert.equal((await runtime.fetch(admin("/admin/register", ADMIN, registrationBody))).status, 200);
  const result = await runtime.syncTick();
  assert.deepEqual(result, { ingress: "poll", auth: "ok" });
  assert.equal(session.subscribes.length, 0);
  assert.deepEqual(
    session.polls.map((call) => call.name),
    ["thread.run_settled", "thread.needs_input"],
  );
  assert.equal(session.polls.every((call) => call.cursor === null), true);
  const polled = session.polls[0]?.arguments as { threadIds?: string[]; projectIds?: string[] };
  assert.deepEqual(polled.threadIds, [THREAD]);
  assert.deepEqual(polled.projectIds, [PROJECT]);
  assert.equal(hits.length, 1);
  const body = JSON.parse(hits[0]?.body ?? "{}") as { eventType?: string; kind?: string };
  assert.equal(body.eventType, "thread.needs_input");
  assert.equal(body.kind, "approval");
  assert.equal(hits[0]?.headers.authorization, `Bearer ${WEBHOOK_SECRET}`);
  assert.equal(hits[0]?.headers["idempotency-key"], inputDedupKey(THREAD, "req-poll"));
  assert.deepEqual(alarms, [NOW + 5000]);
  const statusText = await (await runtime.fetch(admin("/admin/status", ADMIN, undefined, "GET"))).text();
  assertClean(statusText);
});

test("admin routes reject missing secrets and replay failed outbox rows without leaking them", async () => {
  let mode: "fail" | "ok" = "fail";
  const hits: Hit[] = [];
  const { runtime, lines } = harness({
    hits,
    statusFor: () => (mode === "fail" ? 400 : 200),
  });
  assert.equal((await runtime.fetch(admin("/admin/status", "", undefined, "GET"))).status, 401);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC_BASE}/admin/status`))).status, 401);
  assert.equal((await runtime.fetch(admin("/admin/status", "wrong-secret", undefined, "GET"))).status, 401);
  assert.equal((await runtime.fetch(admin("/admin/register", "wrong-secret", registrationBody))).status, 401);

  runtime.store.setSigningSecret(OFFICIAL_SECRET);
  assert.equal((await runtime.fetch(admin("/admin/register", ADMIN, registrationBody))).status, 200);
  const delivered = await runtime.fetch(
    await signedBody(OFFICIAL_SECRET, {
      eventId: "evt-fail",
      name: "thread.needs_input",
      timestamp: WHEN,
      data: { threadId: THREAD, runId: RUN, requestId: "req-fail", kind: "approval", occurredAt: WHEN },
    }),
  );
  assert.equal(delivered.status, 200);
  assert.equal(hits.length, 1);
  assert.equal(runtime.store.counts().failed, 1);

  const dry = await runtime.fetch(admin("/admin/replay", ADMIN, { dryRun: true }));
  assert.equal(dry.status, 200);
  const dryBody = (await dry.json()) as { items: Array<{ id: number; target: string; action: string }>; stoppedForRateLimit: boolean };
  assert.equal(dryBody.stoppedForRateLimit, false);
  assert.equal(dryBody.items.length, 1);
  assert.equal(dryBody.items[0]?.action, "dry-run");
  assert.equal(dryBody.items[0]?.target, "default");
  assert.equal(hits.length, 1);

  mode = "ok";
  const replayed = await runtime.fetch(admin("/admin/replay", ADMIN, { id: dryBody.items[0]?.id }));
  const replayBody = (await replayed.json()) as { items: Array<{ action: string }> };
  assert.equal(replayBody.items[0]?.action, "accepted");
  assert.equal(hits.length, 2);
  assert.equal(hits[1]?.headers.authorization, `Bearer ${WEBHOOK_SECRET}`);
  assert.equal(hits[1]?.headers["idempotency-key"], inputDedupKey(THREAD, "req-fail"));
  assert.equal(runtime.store.counts().accepted, 1);
  assert.equal(runtime.store.counts().failed, 0);

  runtime.store.saveCursor("thread.needs_input", CURSOR, WHEN);
  const removed = await runtime.fetch(
    admin("/admin/unregister", ADMIN, { environmentId: ENV, threadId: THREAD, runId: RUN }),
  );
  assert.equal(removed.status, 200);
  const status = await runtime.fetch(admin("/admin/status", ADMIN, undefined, "GET"));
  const statusText = await status.text();
  const view = JSON.parse(statusText) as {
    registrations: unknown[];
    outbox: { accepted: number };
    cursors: Array<{ present: boolean }>;
    auth: { status: string };
  };
  assert.equal(view.registrations.length, 0);
  assert.equal(view.outbox.accepted, 1);
  assert.equal(view.cursors[0]?.present, true);
  assert.equal(view.auth.status, "unknown");
  assert.equal(statusText.includes("lastEventId"), false);
  assertClean(statusText);
  assertClean(lines.join("\n"));
  const stored = (runtime.store as SqlStore).counts();
  assert.equal(stored.failed, 0);
});

test("reauth records status and posts one signed oauth link without secrets", async () => {
  const hits: Hit[] = [];
  const lines: string[] = [];
  const db = new DatabaseSync(":memory:");
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(db),
    config: baseConfig({ reauthAlertEnabled: true }),
    fetchImpl: recordingFetch(hits),
    clock: clockAt(NOW),
    sessionFactory: () => Promise.reject(new ReauthRequiredError(401)),
    log: { log: (line) => lines.push(line) },
  });
  const first = await runtime.syncTick();
  assert.deepEqual(first, { ingress: "skipped", auth: "reauth_required" });
  assert.equal(runtime.store.authView().status, "reauth_required");
  assert.equal(runtime.store.authView().httpStatus, "401");
  assert.equal(hits.length, 1);
  const alert = JSON.parse(hits[0]?.body ?? "{}") as {
    eventType?: string;
    hint?: string;
    reauthUrl?: string;
    httpStatus?: number;
  };
  assert.equal(alert.eventType, "daemon.reauth_required");
  assert.equal(alert.hint, "Open reauthUrl in a browser to sign in again.");
  assert.equal(alert.httpStatus, 401);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${WEBHOOK_SECRET}`);
  assert.equal(hits[0]?.headers["idempotency-key"], `reauth:${ENV}`);
  const reauthUrl = alert.reauthUrl ?? "";
  const token = new URL(reauthUrl).searchParams.get("token") ?? "";
  assert.equal(reauthUrl.startsWith(`${PUBLIC_BASE}/oauth/start?token=`), true);
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(ADMIN, REAUTH_LINK_PURPOSE),
      token,
      purpose: REAUTH_LINK_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );
  assert.equal(JSON.stringify(alert).includes(ADMIN), false);
  assert.equal(JSON.stringify(alert).includes(WEBHOOK_SECRET), false);
  assert.equal(lines.join("\n").includes(ADMIN), false);
  assert.equal(lines.join("\n").includes(WEBHOOK_SECRET), false);
  assert.equal(lines.join("\n").includes(token), false);

  const second = await runtime.syncTick();
  assert.deepEqual(second, { ingress: "skipped", auth: "reauth_required" });
  assert.equal(hits.length, 1);
  assert.equal(lines.some((line) => line.includes("reauth alert suppressed")), true);
});

test("oauth start accepts a bearer or signed token and callback finishes auth", async () => {
  const session = new FakeSession();
  let authorization = "";
  let finishCalls = 0;
  const db = new DatabaseSync(":memory:");
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(db),
    config: baseConfig(),
    fetchImpl: recordingFetch([]),
    clock: clockAt(NOW),
    sessionFactory: async (provider) => {
      if (!provider.state || !provider.redirectToAuthorization) throw new Error("oauth provider is incomplete");
      const state = provider.state();
      authorization = `https://auth.example/authorize?state=${state}`;
      provider.redirectToAuthorization(new URL(authorization));
      return session;
    },
    finishAuth: async (_provider, params) => {
      finishCalls += 1;
      assert.equal(params.get("code"), "fixture-code");
    },
    log: { log: () => undefined },
  });
  const nowSec = Math.floor(NOW / 1000);
  const reauthKey = await derivePurposeKey(ADMIN, REAUTH_LINK_PURPOSE);
  const token = await signedLinkToken({ secret: reauthKey, purpose: REAUTH_LINK_PURPOSE, expSec: nowSec + 900 });
  const denied = await runtime.fetch(new Request(`${PUBLIC_BASE}/oauth/start`));
  assert.equal(denied.status, 401);
  const expired = await signedLinkToken({ secret: reauthKey, purpose: REAUTH_LINK_PURPOSE, expSec: nowSec - 1 });
  assert.equal((await runtime.fetch(new Request(`${PUBLIC_BASE}/oauth/start?token=${expired}`))).status, 401);
  const [payload, signature] = token.split(".");
  assert.ok(payload && signature);
  const tampered = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${signature}`;
  assert.equal((await runtime.fetch(new Request(`${PUBLIC_BASE}/oauth/start?token=${tampered}`))).status, 401);

  const jsonStart = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/start?token=${encodeURIComponent(token)}`, {
      headers: { accept: "application/json" },
    }),
  );
  assert.equal(jsonStart.status, 200);
  const jsonBody = (await jsonStart.json()) as { authorizationUrl?: string };
  assert.equal(jsonBody.authorizationUrl, authorization);
  const redirect = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/start`, { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), authorization);

  runtime.store.setAuthFailure(401, WHEN);
  const state = new URL(authorization).searchParams.get("state") ?? "";
  const callback = await runtime.fetch(new Request(`${PUBLIC_BASE}/oauth/callback?state=${state}&code=fixture-code`));
  assert.equal(callback.status, 200);
  const html = await callback.text();
  assert.equal(html.includes("Signed in"), true);
  assert.equal(html.includes(ADMIN), false);
  assert.equal(html.includes(WEBHOOK_SECRET), false);
  assert.equal(html.includes("fixture-code"), false);
  assert.equal(finishCalls, 1);
  assert.equal(runtime.store.authView().status, "ok");
  assert.equal(runtime.store.authView().httpStatus, null);
  const rejected = await runtime.fetch(new Request(`${PUBLIC_BASE}/oauth/callback?state=wrong-state&code=fixture-code`));
  assert.equal(rejected.status, 400);
  assert.equal(finishCalls, 1);
});

test("scheduled cron posts admin sync to the default durable object", async () => {
  const seen: Request[] = [];
  const bridge: CfDurableObjectNamespace = {
    idFromName: (name) => {
      assert.equal(name, "default");
      return { toString: () => name };
    },
    get: () => ({
      fetch: async (request: Request) => {
        seen.push(request);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
  };
  const env = { WAKE_BRIDGE: bridge, ADMIN_SECRET: ADMIN } as CfEnv;
  await worker.scheduled({ scheduledTime: NOW, cron: "*/40 * * * *" }, env, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.method, "POST");
  assert.equal(new URL(seen[0]?.url ?? "").pathname, "/admin/sync");
  assert.equal(seen[0]?.headers.get("authorization"), `Bearer ${ADMIN}`);

  const failing: CfDurableObjectNamespace = {
    idFromName: (name) => ({ toString: () => name }),
    get: () => ({
      fetch: async () => new Response("nope", { status: 500 }),
    }),
  };
  await assert.rejects(
    () =>
      worker.scheduled({ scheduledTime: NOW, cron: "*/40 * * * *" }, { WAKE_BRIDGE: failing, ADMIN_SECRET: ADMIN } as CfEnv, {
        waitUntil: () => undefined,
        passThroughOnException: () => undefined,
      }),
    /sync failed status=500/,
  );
});

test("cf config ignores inline target secret and SqlStore tolerates CF rowsWritten > 1", async () => {
  const parsed = parseCfConfig({
    T3_MCP_URL: "https://mcp.example.invalid/t3",
    PUBLIC_BASE_URL: PUBLIC_BASE,
    ADMIN_SECRET: ADMIN,
    ENVIRONMENT_ID: ENV,
    WEBHOOK_URL,
    WEBHOOK_SECRET,
    WEBHOOK_TARGETS: JSON.stringify({
      inlineOnly: { url: "https://hook.example/inline", secret: "must-be-ignored" },
      fromEnv: { url: "https://hook.example/env", secretEnv: "TARGET_SECRET" },
    }),
    TARGET_SECRET: "env-target-secret",
    SETTLE_COALESCE_MS: "0",
  } as unknown as CfEnv);
  assert.equal(parsed.webhookTargets.inlineOnly?.secret, "");
  assert.equal(parsed.webhookTargets.fromEnv?.secret, "env-target-secret");

  const db = new DatabaseSync(":memory:");
  const base = new NodeSqlStorage(db);
  const cfLikeSql: CfSqlStorage = {
    exec(query, ...bindings) {
      const cursor = base.exec(query, ...bindings);
      // Simulate Cloudflare DO SqlStorageCursor: no `changes`, `rowsWritten` counts index writes too.
      return {
        toArray: () => cursor.toArray(),
        rowsWritten: (cursor.rowsWritten ?? 0) * 3,
      };
    },
  };
  const alarms: number[] = [];
  const runtime = new WakeBridgeRuntime({
    sql: cfLikeSql,
    config: parsed,
    fetchImpl: async () => new Response("busy", { status: 503 }),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: async () => {
      throw new Error("unexpected session");
    },
    scheduleAlarm: (epochMs) => {
      alarms.push(epochMs);
    },
  });
  const secret = generateWebhookSecret();
  runtime.store.setSigningSecret(secret);
  const reg = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/admin/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ threadId: THREAD, projectId: PROJECT }),
    }),
  );
  assert.equal(reg.status, 200);

  const eventBody = JSON.stringify({
    name: "thread.run_settled",
    eventId: "evt_cf_rows_written",
    timestamp: WHEN,
    data: {
      occurredAt: WHEN,
      projectId: PROJECT,
      threadId: THREAD,
      runId: RUN,
      outcome: "completed",
    },
  });
  const ts = Math.floor(NOW / 1000);
  const sig = await signStandardWebhook({ secret, webhookId: "evt_cf_rows_written", timestampSec: ts, rawBody: eventBody });
  const delivery = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": "evt_cf_rows_written",
        "webhook-timestamp": String(ts),
        "webhook-signature": sig,
      },
      body: eventBody,
    }),
  );
  assert.equal(delivery.status, 200);
  assert.equal(runtime.store.counts().pending, 1);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0], NOW + 5_000);

  const unreg = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/admin/unregister`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ threadId: THREAD }),
    }),
  );
  assert.equal(unreg.status, 200);
  assert.equal(runtime.store.listRegistrations().length, 0);
});

test("syncTick retries once, then alerts the default route after two failed syncs in a row", async () => {
  const session = new FakeSession();
  session.listEvents = () => Promise.reject(new Error("boom"));
  const { runtime, hits } = harness({ session });
  await assert.rejects(() => runtime.syncTick());
  assert.equal(hits.some((hit) => String(hit.body).includes("daemon.sync_failing")), false);
  await assert.rejects(() => runtime.syncTick());
  assert.equal(hits.filter((hit) => String(hit.body).includes("daemon.sync_failing")).length, 1);
  await assert.rejects(() => runtime.syncTick());
  assert.equal(hits.filter((hit) => String(hit.body).includes("daemon.sync_failing")).length, 1);
});

const THREAD_B = "00000000-0000-4000-8000-000000000005";
const HOLD_MS = 120_000;

async function coalescingRelay() {
  let duringPost: (() => Promise<void>) | undefined;
  const relay = harness({
    config: { settleCoalesceMs: HOLD_MS },
    statusFor: async () => {
      const hook = duringPost;
      duringPost = undefined;
      if (hook) await hook();
      return 200;
    },
  });
  relay.runtime.store.setSigningSecret(OFFICIAL_SECRET);
  for (const threadId of [THREAD, THREAD_B]) {
    const registered = await relay.runtime.fetch(admin("/admin/register", ADMIN, { ...registrationBody, threadId, runId: null }));
    assert.equal(registered.status, 200);
  }
  for (const name of ["thread.needs_input", "pr.watch_wake", "thread.run_settled"]) {
    relay.runtime.store.saveSubscription({
      eventType: name,
      subscriptionId: "sub-live",
      secret: OFFICIAL_SECRET,
      expiresAt: "2026-12-01T00:00:00.000Z",
      updatedAt: WHEN,
    });
  }
  let sent = 0;
  const deliver = async (name: string, data: Record<string, unknown>) => {
    sent += 1;
    const at = new Date(relay.clock.now()).toISOString();
    const request = await signedBody(
      OFFICIAL_SECRET,
      { eventId: `evt-${sent}`, name, timestamp: at, data: { occurredAt: at, ...data } },
      { "x-mcp-subscription-id": "sub-live" },
      Math.floor(relay.clock.now() / 1000),
    );
    assert.equal((await relay.runtime.fetch(request)).status, 200);
  };
  return {
    ...relay,
    settle: (threadId: string, runId: string) => deliver("thread.run_settled", { threadId, runId, outcome: "completed" }),
    needsInput: (threadId: string, runId: string) =>
      deliver("thread.needs_input", { threadId, runId, requestId: `req-${runId}`, kind: "user_input" }),
    advance: (ms: number) => relay.clock.sleep(ms),
    alarm: () => relay.runtime.syncTick(),
    deliver,
    onNextPost: (hook: () => Promise<void>) => {
      duringPost = hook;
    },
    sentWakes: () => relay.hits.map((hit) => JSON.parse(hit.body) as { eventType: string; threadId: string; runId: string }),
  };
}

test("a burst of five settles for one thread sends one wake carrying the last settle", async () => {
  const relay = await coalescingRelay();
  for (let run = 1; run <= 5; run += 1) {
    await relay.settle(THREAD, `run-${run}`);
    assert.equal(relay.hits.length, 0, `settle ${run} must be held, not sent`);
    if (run < 5) await relay.advance(20_000);
  }
  const lastSettleAt = relay.clock.now();
  assert.equal(relay.alarms.at(-1), lastSettleAt + HOLD_MS);
  const status = await relay.runtime.fetch(admin("/admin/status", ADMIN, undefined, "GET"));
  const view = (await status.json()) as { heldWakes: Array<{ threadId: string; runId: string; sendAt: string }>; outbox: Record<string, number> };
  assert.deepEqual(
    view.heldWakes.map((held) => [held.threadId, held.runId, held.sendAt]),
    [[THREAD, "run-5", new Date(lastSettleAt + HOLD_MS).toISOString()]],
  );
  assert.deepEqual(view.outbox, { pending: 1, sending: 0, accepted: 0, failed: 0, coalesced: 4 });

  await relay.advance(HOLD_MS - 1);
  await relay.alarm();
  assert.equal(relay.hits.length, 0, "the wake must wait for the full quiet window");
  await relay.advance(1);
  await relay.alarm();
  assert.deepEqual(relay.sentWakes().map((wake) => [wake.eventType, wake.runId]), [["thread.run_settled", "run-5"]]);
  assert.equal(relay.hits[0]?.headers["idempotency-key"], settledDedupKey(THREAD, "run-5"));
  assert.deepEqual(relay.runtime.store.counts(), { pending: 0, sending: 0, accepted: 1, failed: 0, coalesced: 4 });
  await relay.advance(HOLD_MS);
  await relay.alarm();
  assert.equal(relay.hits.length, 1);
});

test("a lone settle is sent once when the quiet window closes", async () => {
  assert.equal(parseCfConfig({} as CfEnv).settleCoalesceMs, HOLD_MS);
  const relay = await coalescingRelay();
  await relay.settle(THREAD, "run-1");
  assert.equal(relay.hits.length, 0);
  assert.equal(relay.alarms.at(-1), NOW + HOLD_MS);
  await relay.advance(HOLD_MS);
  await relay.alarm();
  assert.deepEqual(relay.sentWakes().map((wake) => wake.runId), ["run-1"]);
  await relay.advance(HOLD_MS);
  await relay.alarm();
  assert.equal(relay.hits.length, 1);
});

test("needs_input is sent at once and drops the held settle for that thread", async () => {
  const relay = await coalescingRelay();
  await relay.settle(THREAD, "run-1");
  await relay.advance(30_000);
  await relay.needsInput(THREAD, "run-2");
  assert.deepEqual(relay.sentWakes().map((wake) => wake.eventType), ["thread.needs_input"]);
  assert.equal(relay.runtime.store.counts().coalesced, 1);
  await relay.advance(HOLD_MS);
  await relay.alarm();
  assert.deepEqual(relay.sentWakes().map((wake) => wake.eventType), ["thread.needs_input"]);
});

test("settles for different threads are held and sent independently", async () => {
  const relay = await coalescingRelay();
  await relay.settle(THREAD, "a-1");
  await relay.advance(60_000);
  await relay.settle(THREAD_B, "b-1");
  await relay.advance(30_000);
  await relay.settle(THREAD, "a-2");
  await relay.advance(30_000);
  await relay.alarm();
  assert.equal(relay.hits.length, 0, "thread A restarted its window, thread B is not due yet");
  await relay.advance(60_000);
  await relay.alarm();
  assert.deepEqual(relay.sentWakes().map((wake) => [wake.threadId, wake.runId]), [[THREAD_B, "b-1"]]);
  await relay.advance(30_000);
  await relay.alarm();
  assert.deepEqual(
    relay.sentWakes().map((wake) => [wake.threadId, wake.runId]),
    [
      [THREAD_B, "b-1"],
      [THREAD, "a-2"],
    ],
  );
});

test("a held settle that falls due while another wake is posting is sent in the same alarm run", async () => {
  const relay = await coalescingRelay();
  relay.session.listed = ["thread.run_settled", "thread.needs_input", "pr.watch_wake"].map((name) => ({
    name,
    delivery: ["webhook"],
  }));
  await relay.settle(THREAD, "a-1");
  await relay.advance(2_000);
  await relay.settle(THREAD_B, "b-1");
  await relay.advance(HOLD_MS - 2_000);
  relay.onNextPost(() => relay.advance(3_000));
  assert.deepEqual(await relay.alarm(), { ingress: "webhook", auth: "ok" });
  assert.deepEqual(
    relay.sentWakes().map((wake) => wake.runId),
    ["a-1", "b-1"],
  );
});

test("a claimed settle is dropped when needs_input for its thread arrives while an earlier wake is posting", async () => {
  const relay = await coalescingRelay();
  await relay.settle(THREAD_B, "b-1");
  await relay.advance(1_000);
  await relay.settle(THREAD, "a-1");
  await relay.advance(HOLD_MS);
  relay.onNextPost(() => relay.needsInput(THREAD, "a-2"));
  await relay.alarm();
  assert.deepEqual(
    relay.sentWakes().map((wake) => [wake.threadId, wake.eventType]),
    [
      [THREAD_B, "thread.run_settled"],
      [THREAD, "thread.needs_input"],
    ],
  );
  assert.deepEqual(relay.runtime.store.counts(), { pending: 0, sending: 0, accepted: 2, failed: 0, coalesced: 1 });
});

test("an older needs_input that arrives after a newer settle does not drop the settle", async () => {
  const relay = await coalescingRelay();
  const askedAt = new Date(relay.clock.now()).toISOString();
  await relay.advance(1_000);
  await relay.settle(THREAD, "run-1");
  await relay.deliver("thread.needs_input", {
    threadId: THREAD,
    runId: "run-1",
    requestId: "req-old",
    kind: "user_input",
    occurredAt: askedAt,
  });
  await relay.advance(HOLD_MS);
  await relay.alarm();
  assert.deepEqual(
    relay.sentWakes().map((wake) => wake.eventType),
    ["thread.needs_input", "thread.run_settled"],
  );
});

test("a stale settle inserted after a newer one is dropped and the newer one is sent", async () => {
  const relay = await coalescingRelay();
  const staleAt = new Date(relay.clock.now()).toISOString();
  await relay.advance(10_000);
  await relay.settle(THREAD, "run-2");
  await relay.deliver("thread.run_settled", { threadId: THREAD, runId: "run-1", outcome: "completed", occurredAt: staleAt });
  await relay.advance(HOLD_MS);
  await relay.alarm();
  assert.deepEqual(relay.sentWakes().map((wake) => wake.runId), ["run-2"]);
  assert.deepEqual(relay.runtime.store.counts(), { pending: 0, sending: 0, accepted: 1, failed: 0, coalesced: 1 });
});
