import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { CfConfig } from "../src/cf/config.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import { renderWranglerToml } from "../src/cf-init.ts";
import type { Clock } from "../src/clock.ts";
import type { PollPage } from "../src/domain.ts";
import { ReauthRequiredError } from "../src/session.ts";

const ENV = "11111111-1111-4111-8111-111111111111";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const PASSWORD = "correct-horse-battery";
const PUBLIC = "https://my-worker.example";
const T3 = "https://mcp.example/t3";
const LEAK = "sync-secret-do-not-leak";
const LEAK_URL = "https://user:leak-pass@evil.example/hook";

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
    return { toArray: () => [], changes, rowsWritten: changes, lastInsertRowid: Number(result.lastInsertRowid ?? 0) };
  }
}

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: ENV,
    webhookUrl: "",
    webhookSecret: "",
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

const emptyPage: PollPage = { events: [], cursor: null, hasMore: false, truncated: false, nextPollMs: null };

function quietSession(extra: Partial<BridgeSession> = {}): BridgeSession {
  return {
    listEvents: () =>
      Promise.resolve([
        { name: "thread.run_settled", delivery: ["poll"] },
        { name: "thread.needs_input", delivery: ["poll"] },
      ]),
    subscribe: () => Promise.resolve({ id: "sub", cursor: null, truncated: false }),
    poll: () => Promise.resolve(emptyPage),
    readThread: () => Promise.resolve({ available: false as const }),
    listThreads: () => Promise.resolve({ available: false as const }),
    close: () => Promise.resolve(),
    ...extra,
  };
}

function harness(options: {
  config?: Partial<CfConfig>;
  clock?: Clock;
  sessionFactory?: () => Promise<BridgeSession>;
  lines?: string[];
} = {}): WakeBridgeRuntime {
  const lines = options.lines ?? [];
  return new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    clock: options.clock ?? { now: () => NOW, sleep: async () => undefined },
    sessionFactory: options.sessionFactory ?? (async () => quietSession()),
    log: { log: (line) => lines.push(line) },
  });
}

function postJson(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", origin: PUBLIC },
    body: JSON.stringify(body),
  });
}

function loginRequest(secret: string): Request {
  return postJson(`${PUBLIC}/setup/api/login`, { secret });
}

async function assertLocked(response: Response, seconds: number): Promise<void> {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), String(seconds));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), { error: "too many failed attempts", retryAfterSec: seconds });
}

test("setup login locks out after 5 failures, refuses a valid password, then backs off to 900s", async () => {
  const html = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  assert.match(html, /Too many failed attempts\. Try again in \{seconds\}s\./);
  assert.match(html, /登录失败次数过多，请 \{seconds\} 秒后再试。/);
  assert.match(html, /lastSyncAt/);
  assert.match(html, /Last sync/);
  assert.match(html, /上次同步/);
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  new Function(script);

  const at = { ms: NOW };
  const clock: Clock = { now: () => at.ms, sleep: async () => undefined };
  const runtime = harness({ config: { adminSecret: "" }, clock });
  const created = await runtime.fetch(postJson(`${PUBLIC}/setup/api/bootstrap`, { password: PASSWORD }));
  assert.equal(created.status, 200);

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await runtime.fetch(loginRequest("not-the-password"));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("retry-after"), null);
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.deepEqual(await wrong.json(), { error: "unauthorized" });
    assert.equal(runtime.store.getMeta("setup:login_failures"), String(attempt));
    assert.equal(runtime.store.getMeta("setup:login_locked_until"), null);
  }

  const fifth = await runtime.fetch(loginRequest("not-the-password"));
  await assertLocked(fifth, 60);
  const lockedUntil = Number(runtime.store.getMeta("setup:login_locked_until"));
  assert.equal(runtime.store.getMeta("setup:login_failures"), "5");
  assert.equal(lockedUntil, at.ms + 60_000);

  at.ms = lockedUntil - 500;
  const during = await runtime.fetch(loginRequest(PASSWORD));
  await assertLocked(during, 1);
  assert.equal(runtime.store.getMeta("setup:login_failures"), "5");
  assert.equal(runtime.store.getMeta("setup:login_locked_until"), String(lockedUntil));

  at.ms = lockedUntil;
  const signedIn = await runtime.fetch(loginRequest(PASSWORD));
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.headers.get("retry-after"), null);
  assert.match(signedIn.headers.get("set-cookie") ?? "", /t3_wake_session=/);
  assert.equal(runtime.store.getMeta("setup:login_failures"), null);
  assert.equal(runtime.store.getMeta("setup:login_locked_until"), null);

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await runtime.fetch(loginRequest("still-wrong"));
    assert.equal(wrong.status, 401);
    assert.equal(runtime.store.getMeta("setup:login_failures"), String(attempt));
    await wrong.json();
  }
  const windows = [60, 120, 240, 480, 900, 900];
  for (let index = 0; index < windows.length; index += 1) {
    const seconds = windows[index] ?? 0;
    const response = await runtime.fetch(loginRequest("still-wrong"));
    await assertLocked(response, seconds);
    assert.equal(runtime.store.getMeta("setup:login_failures"), String(5 + index));
    if (index < windows.length - 1) at.ms += seconds * 1000;
  }
  const cappedUntil = Number(runtime.store.getMeta("setup:login_locked_until"));
  at.ms = cappedUntil;
  const reset = await runtime.fetch(loginRequest(PASSWORD));
  assert.equal(reset.status, 200);
  assert.equal(runtime.store.getMeta("setup:login_failures"), null);
  assert.equal(runtime.store.getMeta("setup:login_locked_until"), null);
  const afterReset = await runtime.fetch(loginRequest("still-wrong"));
  assert.equal(afterReset.status, 401);
  assert.equal(runtime.store.getMeta("setup:login_failures"), "1");
  await afterReset.json();

  const adminAt = { ms: NOW };
  const adminClock: Clock = { now: () => adminAt.ms, sleep: async () => undefined };
  const admin = harness({ clock: adminClock });
  const missed = await admin.fetch(loginRequest("nope"));
  assert.equal(missed.status, 401);
  await missed.json();
  assert.equal(admin.store.getMeta("setup:login_failures"), "1");
  const viaAdmin = await admin.fetch(loginRequest(ADMIN));
  assert.equal(viaAdmin.status, 200);
  assert.equal(admin.store.getMeta("setup:login_failures"), null);
  assert.equal(admin.store.getMeta("setup:login_locked_until"), null);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await admin.fetch(loginRequest("nope"));
    if (attempt < 4) {
      assert.equal(response.status, 401);
      await response.json();
    } else {
      await assertLocked(response, 60);
    }
  }
  const adminLocked = await admin.fetch(loginRequest(ADMIN));
  assert.equal(adminLocked.status, 200);
  assert.match(adminLocked.headers.get("set-cookie") ?? "", /t3_wake_session=/);
  assert.equal(admin.store.getMeta("setup:login_failures"), null);
  assert.equal(admin.store.getMeta("setup:login_locked_until"), null);
  await adminLocked.json();
  const adminOk = await admin.fetch(loginRequest(ADMIN));
  assert.equal(adminOk.status, 200);
  assert.equal(admin.store.getMeta("setup:login_failures"), null);
  assert.equal(admin.store.getMeta("setup:login_locked_until"), null);
});

test("wrangler.toml keeps workers.dev, disables preview URLs, and renews every 10 minutes", async () => {
  const rootDir = fileURLToPath(new URL("..", import.meta.url));
  const wranglerToml = await readFile(join(rootDir, "wrangler.toml"), "utf8");
  assert.match(wranglerToml, /^workers_dev = true$/m);
  assert.match(wranglerToml, /^preview_urls = false$/m);
  assert.match(wranglerToml, /crons = \["\*\/10 \* \* \* \*"\]/);
  const varsSection = wranglerToml.split("[vars]")[1] ?? "";
  for (const line of varsSection.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    assert.equal(trimmed.endsWith('= ""'), false, `wrangler.toml [vars] must not contain empty value: ${trimmed}`);
  }
  const rendered = renderWranglerToml({
    workerName: "t3-mcp-events-wake",
    t3McpUrl: "https://mcp.example.invalid/t3",
    publicBaseUrl: "https://wake.example.invalid",
    environmentId: "00000000-0000-4000-8000-000000000010",
    enableMcpProxy: false,
    denyTools: "",
  });
  assert.match(rendered, /crons = \["\*\/10 \* \* \* \*"\]/);
  assert.match(rendered, /^workers_dev = true$/m);
  assert.match(rendered, /^preview_urls = false$/m);
  assert.equal(rendered.includes("*/40 * * * *"), false);
});

test("syncTick records lastSyncAt and a safe lastSyncError on setup state and admin status", async () => {
  const at = { ms: NOW };
  const clock: Clock = { now: () => at.ms, sleep: async () => undefined };
  const lines: string[] = [];
  let session: BridgeSession = quietSession();
  let closed = 0;
  const runtime = harness({
    clock,
    lines,
    sessionFactory: async () => session,
  });

  async function readSync(path: string): Promise<{ lastSyncAt: string | null; lastSyncError: string | null; raw: string }> {
    const response = await runtime.fetch(new Request(`${PUBLIC}${path}`, { headers: { authorization: `Bearer ${ADMIN}` } }));
    assert.equal(response.status, 200);
    const raw = await response.text();
    const body = JSON.parse(raw) as { lastSyncAt: string | null; lastSyncError: string | null };
    return { lastSyncAt: body.lastSyncAt, lastSyncError: body.lastSyncError, raw };
  }

  for (const path of ["/setup/api/state", "/admin/status"]) {
    const before = await readSync(path);
    assert.equal(before.lastSyncAt, null);
    assert.equal(before.lastSyncError, null);
  }

  runtime.store.setMeta("last_sync_error", `${LEAK} ${LEAK_URL}`);
  for (const path of ["/setup/api/state", "/admin/status"]) {
    const poisoned = await readSync(path);
    assert.equal(poisoned.lastSyncError, null);
    assert.equal(poisoned.raw.includes(LEAK), false);
    assert.equal(poisoned.raw.includes(LEAK_URL), false);
  }

  const success = await runtime.syncTick();
  assert.deepEqual(success, { ingress: "poll", auth: "ok" });
  const successAt = new Date(at.ms).toISOString();
  assert.equal(runtime.store.getMeta("last_sync_at"), successAt);
  assert.equal(runtime.store.getMeta("last_sync_error"), "");
  for (const path of ["/setup/api/state", "/admin/status"]) {
    const view = await readSync(path);
    assert.equal(view.lastSyncAt, successAt);
    assert.equal(view.lastSyncError, null);
  }

  at.ms += 5_000;
  session = quietSession({
    listEvents: () => Promise.reject(new ReauthRequiredError(401)),
    close: () => {
      closed += 1;
      return Promise.resolve();
    },
  });
  const reauth = await runtime.syncTick();
  assert.deepEqual(reauth, { ingress: "skipped", auth: "reauth_required" });
  assert.equal(closed, 1);
  const reauthAt = new Date(at.ms).toISOString();
  assert.equal(runtime.store.getMeta("last_sync_at"), reauthAt);
  assert.equal(runtime.store.getMeta("last_sync_error"), "reauth_required");
  for (const path of ["/setup/api/state", "/admin/status"]) {
    const view = await readSync(path);
    assert.equal(view.lastSyncAt, reauthAt);
    assert.equal(view.lastSyncError, "reauth_required");
    assert.equal(view.raw.includes("re-authorization is required"), false);
  }

  at.ms += 5_000;
  session = quietSession({
    listEvents: () => Promise.reject(new Error(`boom ${LEAK} ${LEAK_URL}`)),
    close: () => {
      closed += 1;
      return Promise.resolve();
    },
  });
  await assert.rejects(
    () => runtime.syncTick(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(LEAK), true);
      assert.equal(error.message.includes(LEAK_URL), true);
      return true;
    },
  );
  assert.equal(closed, 3);
  const failedAt = new Date(at.ms).toISOString();
  assert.equal(runtime.store.getMeta("last_sync_at"), failedAt);
  assert.equal(runtime.store.getMeta("last_sync_error"), "sync_failed");
  assert.equal(runtime.store.getMeta("last_sync_at")?.includes(LEAK), false);
  assert.equal(runtime.store.getMeta("last_sync_error")?.includes(LEAK), false);
  for (const path of ["/setup/api/state", "/admin/status"]) {
    const view = await readSync(path);
    assert.equal(view.lastSyncAt, failedAt);
    assert.equal(view.lastSyncError, "sync_failed");
    assert.equal(view.raw.includes(LEAK), false);
    assert.equal(view.raw.includes(LEAK_URL), false);
    assert.equal(view.raw.includes("boom"), false);
  }
  assert.equal(lines.join("\n").includes(LEAK), false);
  assert.equal(lines.join("\n").includes(LEAK_URL), false);

  at.ms += 5_000;
  session = quietSession();
  const again = await runtime.syncTick();
  assert.deepEqual(again, { ingress: "poll", auth: "ok" });
  const clearedAt = new Date(at.ms).toISOString();
  assert.equal(runtime.store.getMeta("last_sync_error"), "");
  for (const path of ["/setup/api/state", "/admin/status"]) {
    const view = await readSync(path);
    assert.equal(view.lastSyncAt, clearedAt);
    assert.equal(view.lastSyncError, null);
  }
});

test("GET /healthz is public, uncached, and leaks no config", async () => {
  const runtime = harness({
    config: {
      adminSecret: ADMIN,
      webhookSecret: "webhook-secret-do-not-leak",
      webhookUrl: "https://hooks.example.invalid/secret-path",
      mcpProxySecret: "proxy-secret-do-not-leak",
    },
  });
  const response = await runtime.fetch(new Request(`${PUBLIC}/healthz`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("set-cookie"), null);
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), { ok: true });
  for (const secret of [ADMIN, "webhook-secret-do-not-leak", "hooks.example.invalid", "proxy-secret-do-not-leak", ENV, T3]) {
    assert.equal(text.includes(secret), false, secret);
  }
  for (const method of ["POST", "PUT", "HEAD", "DELETE"]) {
    const other = await runtime.fetch(new Request(`${PUBLIC}/healthz`, { method }));
    assert.equal(other.status, 404, method);
    assert.deepEqual(await other.json(), { error: "not found" });
  }
});

test("POST /admin/register keeps omitted routing fields and clears explicit nulls", async () => {
  const runtime = harness();
  const threadId = "thread-route-1";
  const created = await runtime.fetch(
    new Request(`${PUBLIC}/admin/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({
        environmentId: ENV,
        threadId,
        projectId: "proj-1",
        title: "Keep me",
        link: "https://example.invalid/t/1",
        chatId: "chat-1",
        conversationId: "conv-1",
        sessionId: "sess-1",
        replyTo: "reply-1",
        webhookTarget: "alerts",
      }),
    }),
  );
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { ok: true, resynced: true });

  const omitted = await runtime.fetch(
    new Request(`${PUBLIC}/admin/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ environmentId: ENV, threadId }),
    }),
  );
  assert.equal(omitted.status, 200);
  await omitted.json();
  const kept = runtime.store.listRegistrations().find((row) => row.threadId === threadId);
  assert.ok(kept);
  assert.equal(kept.title, "Keep me");
  assert.equal(kept.link, "https://example.invalid/t/1");
  assert.equal(kept.chatId, "chat-1");
  assert.equal(kept.conversationId, "conv-1");
  assert.equal(kept.sessionId, "sess-1");
  assert.equal(kept.replyTo, "reply-1");
  assert.equal(kept.webhookTarget, "alerts");
  assert.equal(kept.projectId, "proj-1");

  const cleared = await runtime.fetch(
    new Request(`${PUBLIC}/admin/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({
        environmentId: ENV,
        threadId,
        chatId: null,
        webhookTarget: null,
        title: null,
      }),
    }),
  );
  assert.equal(cleared.status, 200);
  await cleared.json();
  const next = runtime.store.listRegistrations().find((row) => row.threadId === threadId);
  assert.ok(next);
  assert.equal(next.title, null);
  assert.equal(next.chatId, null);
  assert.equal(next.webhookTarget, null);
  assert.equal(next.link, "https://example.invalid/t/1");
  assert.equal(next.conversationId, "conv-1");
  assert.equal(next.sessionId, "sess-1");
  assert.equal(next.replyTo, "reply-1");
  assert.equal(next.projectId, "proj-1");

  runtime.store.upsertRegistration({
    ...next,
    title: "restored",
    chatId: "chat-restored",
    webhookTarget: "restored-target",
  });
  const restored = runtime.store.listRegistrations().find((row) => row.threadId === threadId);
  assert.ok(restored);
  runtime.store.upsertRegistration({
    ...restored,
    title: null,
    chatId: null,
    webhookTarget: null,
  });
  const coalesced = runtime.store.listRegistrations().find((row) => row.threadId === threadId);
  assert.equal(coalesced?.title, "restored");
  assert.equal(coalesced?.chatId, "chat-restored");
  assert.equal(coalesced?.webhookTarget, "restored-target");
  assert.equal(coalesced?.link, "https://example.invalid/t/1");
});
