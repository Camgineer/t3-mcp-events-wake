import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import { derivePurposeKey } from "../src/cf/auth-crypto.ts";
import type { CfConfig } from "../src/cf/config.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import type { ExtraChannel } from "../src/cf/extra-channels.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import {
  SETUP_COOKIE_NAME,
  SETUP_SESSION_PURPOSE,
  WakeBridgeRuntime,
  type BridgeSession,
  type SessionFactory,
} from "../src/cf/worker-core.ts";
import type { PollPage, Wake } from "../src/domain.ts";
import { emptyRegistration } from "../src/registration-state.ts";
import { generateWebhookSecret, signStandardWebhook, verifySignedLinkToken } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "11111111-1111-4111-8111-111111111111";
const THREAD = "thread-bot-a";
const RUN = "run-bot-a";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const PUBLIC = "https://wake.example";
const T3 = "https://mcp.example/t3";
const PROXY = "proxy-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const PRIMARY_URL = "https://receiver.example/hooks/primary";
const PRIMARY_SECRET = "primary-bearer-secret-do-not-leak";
const NTFY_URL = "https://ntfy.example/desk";
const NTFY_SECRET = "ntfy-token-do-not-leak";
const FEISHU_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/lark";
const FEISHU_SECRET = "feishu-token-do-not-leak";
const FAIL_URL = "https://fail.example/hook";
const FAIL_SECRET = "fail-token-do-not-leak";
const QUIET_URL = "https://quiet.example/hook";
const QUIET_SECRET = "quiet-token-do-not-leak";
const BOT_URL = "https://bot.example/hook/bota";
const BOT_SECRET = "bota-token-do-not-leak";
const ENV_BOT_URL = "https://env-bot.example/hook";
const ENV_BOT_SECRET = "env-bot-secret-do-not-leak";
const TITLE_SECRET = "title-read-secret-do-not-leak";

const OAUTH_METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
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

type Hit = { url: string; method: string; headers: Record<string, string>; body: string };

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function recordingFetch(hits: Hit[], respond?: (hit: Hit) => Response): FetchLike {
  return async (url, init) => {
    const hit: Hit = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    hits.push(hit);
    return respond ? respond(hit) : new Response("ok", { status: 200 });
  };
}

const emptyPage: PollPage = { events: [], cursor: "cursor-1", hasMore: false, truncated: false, nextPollMs: null };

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

function harness(options: {
  config?: Partial<CfConfig>;
  hits?: Hit[];
  respond?: (hit: Hit) => Response;
  sessionFactory?: SessionFactory;
  lines?: string[];
} = {}): { runtime: WakeBridgeRuntime; lines: string[]; hits: Hit[] } {
  const lines = options.lines ?? [];
  const hits = options.hits ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: options.sessionFactory ?? (async () => quietSession()),
    log: { log: (line) => lines.push(line) },
  });
  return { runtime, lines, hits };
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", origin: PUBLIC, ...headers },
    body: JSON.stringify(body),
  });
}

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const pair = raw.split(";")[0] ?? "";
  assert.equal(pair.startsWith(`${SETUP_COOKIE_NAME}=`), true);
  return pair;
}

function cookieToken(pair: string): string {
  return decodeURIComponent(pair.slice(pair.indexOf("=") + 1));
}

async function login(runtime: WakeBridgeRuntime, secret = ADMIN): Promise<string> {
  const response = await runtime.fetch(postJson(`${PUBLIC}/setup/api/login`, { secret }));
  assert.equal(response.status, 200);
  return cookiePair(response);
}

function auth(pair: string): Record<string, string> {
  return { cookie: pair };
}

function settledWake(threadId: string, eventId: string, title?: string): Wake {
  return {
    dedupKey: `settled:${eventId}`,
    body: {
      schemaVersion: 1,
      source: "events",
      eventType: "thread.run_settled",
      eventId,
      occurredAt: WHEN,
      environmentId: ENV,
      projectId: null,
      threadId,
      runId: "run-1",
      requestId: null,
      outcome: "completed",
      kind: null,
      untrusted: true,
      notice: { class: "coding_round_incomplete" },
      ...(title ? { title } : {}),
    },
  };
}

function assertNoLeak(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, secret);
  }
}

async function replay(runtime: WakeBridgeRuntime, id: number): Promise<{ items: Array<{ id: number; action: string }> }> {
  const response = await runtime.fetch(
    postJson(`${PUBLIC}/admin/replay`, { id }, { authorization: `Bearer ${ADMIN}` }),
  );
  assert.equal(response.status, 200);
  return (await response.json()) as { items: Array<{ id: number; action: string }> };
}

test("default wakes fan out to extra channels without leaking secrets or failing closed", async () => {
  const hits: Hit[] = [];
  const lines: string[] = [];
  const { runtime } = harness({
    hits,
    lines,
    config: { webhookUrl: PRIMARY_URL, webhookSecret: PRIMARY_SECRET },
    respond: (hit) => new Response(hit.url === FAIL_URL ? "no" : "ok", { status: hit.url === FAIL_URL ? 500 : 200 }),
  });
  const pair = await login(runtime);
  const headers = auth(pair);
  const created = [
    await runtime.fetch(
      postJson(
        `${PUBLIC}/setup/api/channels`,
        { name: "desk", kind: "ntfy", url: NTFY_URL, secret: NTFY_SECRET, fanOut: true },
        headers,
      ),
    ),
    await runtime.fetch(
      postJson(
        `${PUBLIC}/setup/api/channels`,
        { name: "lark", kind: "feishu", url: FEISHU_URL, secret: FEISHU_SECRET, fanOut: true },
        headers,
      ),
    ),
    await runtime.fetch(
      postJson(
        `${PUBLIC}/setup/api/channels`,
        { name: "broken", kind: "slack", url: FAIL_URL, secret: FAIL_SECRET, fanOut: true },
        headers,
      ),
    ),
    await runtime.fetch(
      postJson(
        `${PUBLIC}/setup/api/channels`,
        { name: "quiet", kind: "discord", url: QUIET_URL, secret: QUIET_SECRET, fanOut: false },
        headers,
      ),
    ),
  ];
  for (const response of created) assert.equal(response.status, 200);
  hits.length = 0;
  lines.length = 0;
  const wake = settledWake("thread-fanout", "evt-fanout", "Fan out title");
  assert.equal(runtime.store.acceptWake(wake, WHEN), true);
  const synced = await runtime.syncTick();
  assert.equal(synced.ingress, "poll");

  const primary = hits.filter((hit) => hit.url === PRIMARY_URL);
  const ntfy = hits.filter((hit) => hit.url === NTFY_URL);
  const feishu = hits.filter((hit) => hit.url === FEISHU_URL);
  const failed = hits.filter((hit) => hit.url === FAIL_URL);
  const quiet = hits.filter((hit) => hit.url === QUIET_URL);
  assert.equal(primary.length, 1);
  assert.equal(primary[0]?.headers.authorization, `Bearer ${PRIMARY_SECRET}`);
  assert.equal(ntfy.length, 1);
  assert.equal(feishu.length, 1);
  assert.equal(failed.length, 2);
  assert.equal(quiet.length, 0);
  assert.equal(JSON.parse(primary[0]?.body ?? "{}").eventType, "thread.run_settled");
  assert.equal(runtime.store.recentOutbox()[0]?.status, "accepted");
  const logged = lines.join("\n");
  assert.match(logged, /extra channel name=desk outcome=accepted/);
  assert.match(logged, /extra channel name=lark outcome=accepted/);
  assert.match(logged, /extra channel name=broken outcome=failed/);
  assert.equal(logged.includes("name=quiet"), false);

  const stateResponse = await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers }));
  const stateText = await stateResponse.text();
  const state = JSON.parse(stateText) as {
    extraChannels: Array<Record<string, unknown>>;
    muted: boolean;
  };
  assert.equal(state.muted, false);
  assert.equal(state.extraChannels.length, 4);
  const desk = state.extraChannels.find((row) => row.name === "desk");
  assert.ok(desk);
  assert.equal(desk.kind, "ntfy");
  assert.equal(desk.fanOut, true);
  assert.equal(desk.configured, true);
  assert.equal(desk.secretSet, true);
  assert.equal(desk.mcpPath, "/mcp/desk");
  assert.equal("url" in desk, false);
  assert.equal("secret" in desk, false);
  const leaks = [PRIMARY_SECRET, NTFY_SECRET, FEISHU_SECRET, FAIL_SECRET, QUIET_SECRET, PRIMARY_URL, NTFY_URL, FEISHU_URL, FAIL_URL, QUIET_URL];
  assertNoLeak(stateText, leaks);
  assertNoLeak(logged, leaks);

  const removed = await runtime.fetch(postJson(`${PUBLIC}/setup/api/channels/delete`, { name: "quiet" }, headers));
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true });
  const missing = await runtime.fetch(postJson(`${PUBLIC}/setup/api/channels/delete`, { name: "quiet" }, headers));
  assert.equal(missing.status, 404);
});

test("UI extra channels route /mcp/:target even when WEBHOOK_TARGETS is empty", async () => {
  const hits: Hit[] = [];
  const launch = {
    jsonrpc: "2.0",
    id: 11,
    result: {
      structuredContent: {
        threadId: THREAD,
        environmentId: ENV,
        title: "Ship the proxy",
        link: "https://example.invalid/threads/ship",
        runId: RUN,
      },
    },
  };
  const { runtime } = harness({
    hits,
    config: { enableMcpProxy: true, mcpProxySecret: PROXY, webhookTargets: {} },
    respond: (hit) => {
      if (hit.url === BOT_URL) return new Response("ok", { status: 200 });
      const body = hit.body.includes("t3_thread_launch") ? launch : { jsonrpc: "2.0", id: 1, result: { tools: [] } };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const pair = await login(runtime);
  const headers = auth(pair);
  const added = await runtime.fetch(
    postJson(
      `${PUBLIC}/setup/api/channels`,
      { name: "botA", kind: "feishu", url: BOT_URL, secret: BOT_SECRET, fanOut: false },
      headers,
    ),
  );
  assert.equal(added.status, 200);
  const addedBody = (await added.json()) as { channel: { mcpPath: string; fanOut: boolean } };
  assert.equal(addedBody.channel.mcpPath, "/mcp/botA");
  assert.equal(addedBody.channel.fanOut, false);
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });

  const unknown = await runtime.fetch(
    new Request(`${PUBLIC}/mcp/missing`, {
      method: "POST",
      headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  assert.equal(unknown.status, 404);
  const listed = await runtime.fetch(
    new Request(`${PUBLIC}/mcp/botA`, {
      method: "POST",
      headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  assert.equal(listed.status, 200);
  const launched = await runtime.fetch(
    new Request(`${PUBLIC}/mcp/botA`, {
      method: "POST",
      headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "t3_thread_launch", arguments: { title: "Ship the proxy" } },
      }),
    }),
  );
  assert.equal(launched.status, 200);
  const registered = runtime.store.listRegistrations().find((row) => row.threadId === THREAD);
  assert.ok(registered);
  assert.equal(registered.webhookTarget, "botA");

  const secret = generateWebhookSecret();
  runtime.store.setSigningSecret(secret);
  const event = {
    eventId: "evt-bota",
    name: "thread.run_settled",
    timestamp: WHEN,
    data: { threadId: THREAD, runId: RUN, outcome: "completed", occurredAt: WHEN, environmentId: ENV },
  };
  const raw = JSON.stringify(event);
  const timestampSec = Math.floor(NOW / 1000);
  const signature = await signStandardWebhook({ secret, webhookId: "msg-bota", timestampSec, rawBody: raw });
  hits.length = 0;
  const delivered = await runtime.fetch(
    new Request(`${PUBLIC}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": "msg-bota",
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
      },
      body: raw,
    }),
  );
  assert.equal(delivered.status, 200);
  const wakes = hits.filter((hit) => hit.url === BOT_URL);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]?.body.includes("Ship the proxy"), true);
  assert.equal(hits.some((hit) => hit.url === T3), false);
  const stateText = await (await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers }))).text();
  assertNoLeak(stateText, [BOT_SECRET, BOT_URL, UPSTREAM, PROXY]);

  const priorityHits: Hit[] = [];
  const priority = harness({
    hits: priorityHits,
    config: {
      webhookUrl: PRIMARY_URL,
      webhookSecret: PRIMARY_SECRET,
      webhookTargets: { botA: { url: ENV_BOT_URL, secret: ENV_BOT_SECRET } },
    },
  }).runtime;
  const uiChannel: ExtraChannel = {
    id: "ui-bota",
    name: "botA",
    kind: "feishu",
    url: BOT_URL,
    secret: BOT_SECRET,
    fanOut: false,
    ownerClientId: null,
  };
  priority.store.setExtraChannels([uiChannel]);
  const named = settledWake("thread-priority", "evt-priority", "Priority title");
  assert.equal(priority.store.acceptWake(named, WHEN, "botA"), true);
  const namedId = priority.store.recentOutbox()[0]?.id ?? 0;
  priority.store.markOutbox(namedId, "failed", WHEN, "http 500");
  const namedReplay = await replay(priority, namedId);
  assert.equal(namedReplay.items[0]?.action, "accepted");
  assert.equal(priorityHits.some((hit) => hit.url === BOT_URL && hit.body.includes("Priority title")), true);
  assert.equal(priorityHits.some((hit) => hit.url === ENV_BOT_URL), false);

  const blocked: ExtraChannel = {
    id: "ui-bota",
    name: "botA",
    kind: "bearer",
    url: "https://ui.example/hook",
    secret: "",
    fanOut: false,
    ownerClientId: null,
  };
  priority.store.setExtraChannels([blocked]);
  const blockedWake = settledWake("thread-blocked", "evt-blocked", "Blocked");
  assert.equal(priority.store.acceptWake(blockedWake, WHEN, "botA"), true);
  const blockedId = priority.store.recentOutbox()[0]?.id ?? 0;
  priority.store.markOutbox(blockedId, "failed", WHEN, "http 500");
  priorityHits.length = 0;
  const blockedReplay = await replay(priority, blockedId);
  assert.equal(blockedReplay.items[0]?.action, "unresolved");
  assert.equal(priorityHits.length, 0);
});

test("mute suppresses drain delivery and still allows explicit test wakes", async () => {
  const hits: Hit[] = [];
  const { runtime } = harness({
    hits,
    config: { webhookUrl: PRIMARY_URL, webhookSecret: PRIMARY_SECRET },
  });
  const pair = await login(runtime);
  const headers = auth(pair);
  const muted = await runtime.fetch(postJson(`${PUBLIC}/setup/api/prefs`, { muted: true }, headers));
  assert.equal(muted.status, 200);
  assert.deepEqual(await muted.json(), { ok: true, muted: true });
  assert.equal(runtime.store.acceptWake(settledWake("thread-muted", "evt-muted", "Muted"), WHEN), true);
  hits.length = 0;
  await runtime.syncTick();
  assert.equal(hits.length, 0);
  const mutedRow = runtime.store.recentOutbox()[0];
  assert.equal(mutedRow?.status, "muted");
  assert.equal(mutedRow?.lastError, "muted");
  const state = (await (await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers }))).json()) as {
    muted: boolean;
  };
  const admin = (await (
    await runtime.fetch(new Request(`${PUBLIC}/admin/status`, { headers: { authorization: `Bearer ${ADMIN}` } }))
  ).json()) as { muted: boolean };
  assert.equal(state.muted, true);
  assert.equal(admin.muted, true);

  const tested = await runtime.fetch(
    postJson(`${PUBLIC}/setup/api/webhook`, { test: true }, headers),
  );
  assert.equal(tested.status, 200);
  assert.deepEqual(await tested.json(), { ok: true, ping: { outcome: "accepted" } });
  assert.equal(hits.some((hit) => hit.url === PRIMARY_URL), true);
  const channelTest = await runtime.fetch(
    postJson(
      `${PUBLIC}/setup/api/channels`,
      { name: "pinger", kind: "ntfy", url: NTFY_URL, secret: NTFY_SECRET, fanOut: false, test: true },
      headers,
    ),
  );
  assert.equal(channelTest.status, 200);
  const channelBody = (await channelTest.json()) as { ping?: { outcome: string } };
  assert.equal(channelBody.ping?.outcome, "accepted");
  assert.equal(hits.some((hit) => hit.url === NTFY_URL), true);

  const resumed = await runtime.fetch(postJson(`${PUBLIC}/setup/api/prefs`, { muted: false }, headers));
  assert.deepEqual(await resumed.json(), { ok: true, muted: false });
  hits.length = 0;
  assert.equal(runtime.store.acceptWake(settledWake("thread-live", "evt-live", "Live again"), WHEN), true);
  await runtime.syncTick();
  assert.equal(hits.some((hit) => hit.body.includes("evt-live")), true);
  assert.equal(hits.some((hit) => hit.body.includes("evt-muted")), false);
  assert.equal(runtime.store.getRecentOutbox(mutedRow?.id ?? 0)?.status, "muted");
});

test("changing the setup password invalidates old cookies and old passwords", async () => {
  const { runtime } = harness();
  const oldPair = await login(runtime);
  const headers = auth(oldPair);
  const wrong = await runtime.fetch(
    postJson(`${PUBLIC}/setup/api/password`, { currentSecret: "not-admin", newPassword: "short" }, headers),
  );
  assert.equal(wrong.status, 401);
  assert.equal(runtime.store.getMeta("setup:login_failures"), "1");
  const short = await runtime.fetch(
    postJson(`${PUBLIC}/setup/api/password`, { currentSecret: ADMIN, newPassword: "short" }, headers),
  );
  assert.equal(short.status, 400);
  const blank = await runtime.fetch(
    postJson(`${PUBLIC}/setup/api/password`, { currentSecret: ADMIN, newPassword: "        " }, headers),
  );
  assert.equal(blank.status, 400);
  assert.deepEqual(await blank.json(), { error: "password must be 8 to 256 characters" });
  const tooLong = await runtime.fetch(
    postJson(`${PUBLIC}/setup/api/password`, { currentSecret: ADMIN, newPassword: "x".repeat(257) }, headers),
  );
  assert.equal(tooLong.status, 400);
  assert.equal(runtime.store.getMeta("setup:login_failures"), "1");
  assert.equal(runtime.store.getSetupPasswordHash(), null);

  const changed = await runtime.fetch(
    postJson(`${PUBLIC}/setup/api/password`, { currentSecret: ADMIN, newPassword: "new-password-1" }, headers),
  );
  assert.equal(changed.status, 200);
  assert.equal(changed.headers.get("cache-control"), "no-store");
  const cookie = changed.headers.get("set-cookie") ?? "";
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal(cookie.includes("new-password-1"), false);
  assert.deepEqual(await changed.json(), { ok: true });
  const nextPair = cookiePair(changed);
  const sessionKey = runtime.store.getSetupSessionKey() ?? "";
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(sessionKey, SETUP_SESSION_PURPOSE),
      token: cookieToken(nextPair),
      purpose: SETUP_SESSION_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );
  assert.equal(runtime.store.getMeta("setup:login_failures"), null);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: auth(oldPair) }))).status, 401);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: auth(nextPair) }))).status, 200);

  const oldLogin = await runtime.fetch(postJson(`${PUBLIC}/setup/api/login`, { secret: "new-password-1" }));
  assert.equal(oldLogin.status, 200);
  const rotated = await runtime.fetch(
    postJson(
      `${PUBLIC}/setup/api/password`,
      { currentSecret: "new-password-1", newPassword: "new-password-2" },
      auth(cookiePair(oldLogin)),
    ),
  );
  assert.equal(rotated.status, 200);
  const newest = cookiePair(rotated);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: auth(nextPair) }))).status, 401);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: auth(newest) }))).status, 200);
  assert.equal((await runtime.fetch(postJson(`${PUBLIC}/setup/api/login`, { secret: "new-password-1" }))).status, 401);
  const fresh = await runtime.fetch(postJson(`${PUBLIC}/setup/api/login`, { secret: "new-password-2" }));
  assert.equal(fresh.status, 200);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: auth(cookiePair(fresh)) }))).status, 200);
});

test("retry resends a failed outbox row and rejects rows that are not failed", async () => {
  let up = false;
  const hits: Hit[] = [];
  const { runtime } = harness({
    hits,
    config: { webhookUrl: PRIMARY_URL, webhookSecret: PRIMARY_SECRET, outboxMaxAttempts: 1 },
    respond: () => new Response(up ? "ok" : "no", { status: up ? 200 : 500 }),
  });
  const pair = await login(runtime);
  const headers = auth(pair);
  assert.equal(runtime.store.acceptWake(settledWake("thread-retry", "evt-retry", "Retry me"), WHEN), true);
  await runtime.syncTick();
  const failed = runtime.store.recentOutbox()[0];
  assert.equal(failed?.status, "failed");
  const pending = settledWake("thread-pending", "evt-pending", "Still pending");
  assert.equal(runtime.store.acceptWake(pending, WHEN), true);
  const pendingId = runtime.store.recentOutbox().find((row) => row.eventType === "thread.run_settled" && row.status === "pending")?.id;
  assert.equal(typeof pendingId, "number");
  const notFailed = await runtime.fetch(postJson(`${PUBLIC}/setup/api/events/retry`, { id: pendingId }, headers));
  assert.equal(notFailed.status, 404);
  const missing = await runtime.fetch(postJson(`${PUBLIC}/setup/api/events/retry`, { id: 9999 }, headers));
  assert.equal(missing.status, 404);
  const bad = await runtime.fetch(postJson(`${PUBLIC}/setup/api/events/retry`, { id: 0 }, headers));
  assert.equal(bad.status, 400);

  up = true;
  hits.length = 0;
  const retried = await runtime.fetch(postJson(`${PUBLIC}/setup/api/events/retry`, { id: failed?.id }, headers));
  assert.equal(retried.status, 200);
  const body = (await retried.json()) as { ok: boolean; event: { status: string; id: number } };
  assert.equal(body.ok, true);
  assert.equal(body.event.id, failed?.id);
  assert.equal(body.event.status, "accepted");
  assert.equal(hits.some((hit) => hit.url === PRIMARY_URL && hit.body.includes("evt-retry")), true);
  const again = await runtime.fetch(postJson(`${PUBLIC}/setup/api/events/retry`, { id: failed?.id }, headers));
  assert.equal(again.status, 404);
});

test("manual sync records lastSyncAt and hides raw sync errors", async () => {
  const { runtime } = harness();
  const pair = await login(runtime);
  const response = await runtime.fetch(postJson(`${PUBLIC}/setup/api/sync`, {}, auth(pair)));
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    ok: boolean;
    ingress: string;
    lastSyncAt: string | null;
    lastSyncError: string | null;
    registrationCount: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.ingress, "poll");
  assert.equal(body.lastSyncAt, WHEN);
  assert.equal(body.lastSyncError, null);
  assert.equal(body.registrationCount, 0);
  assert.equal(runtime.store.lastSyncView().lastSyncAt, WHEN);

  const broken = harness({
    sessionFactory: async () => {
      throw new Error(`sync exploded ${TITLE_SECRET}`);
    },
  }).runtime;
  const brokenPair = await login(broken);
  const failed = await broken.fetch(postJson(`${PUBLIC}/setup/api/sync`, {}, auth(brokenPair)));
  const failedText = await failed.text();
  assert.equal(failed.status, 200);
  const failedBody = JSON.parse(failedText) as { ok: boolean; ingress: string; lastSyncError: string | null; lastSyncAt: string };
  assert.equal(failedBody.ok, true);
  assert.equal(failedBody.ingress, "skipped");
  assert.equal(failedBody.lastSyncError, "sync_failed");
  assert.equal(failedBody.lastSyncAt, WHEN);
  assertNoLeak(failedText, [TITLE_SECRET]);
});

test("human channels enrich a missing title once, and a failed read still delivers", async () => {
  let reads = 0;
  const hits: Hit[] = [];
  const lines: string[] = [];
  const { runtime } = harness({
    hits,
    lines,
    sessionFactory: async () =>
      quietSession({
        readThread: ({ threadId }) => {
          reads += 1;
          if (threadId === "thread-fail") return Promise.reject(new Error(`readThread ${TITLE_SECRET}`));
          if (threadId === "thread-ok") {
            return Promise.resolve({
              available: true as const,
              view: {
                projectId: null,
                title: "From T3",
                link: null,
                status: null,
                latestRunId: null,
                activeRunId: null,
                pendingRequestCount: 0,
                pendingRequests: [],
                recentRuns: [],
              },
            });
          }
          return Promise.resolve({ available: false as const });
        },
      }),
  });
  const pair = await login(runtime);
  const saved = await runtime.fetch(
    postJson(
      `${PUBLIC}/setup/api/webhook`,
      { kind: "feishu", webhookUrl: FEISHU_URL, webhookSecret: FEISHU_SECRET },
      auth(pair),
    ),
  );
  assert.equal(saved.status, 200);
  const extra = await runtime.fetch(
    postJson(
      `${PUBLIC}/setup/api/channels`,
      { name: "desk", kind: "ntfy", url: NTFY_URL, secret: NTFY_SECRET, fanOut: true },
      auth(pair),
    ),
  );
  assert.equal(extra.status, 200);
  runtime.store.upsertRegistration(
    emptyRegistration({
      environmentId: ENV,
      threadId: "thread-stored",
      runId: null,
      projectId: null,
      title: "Stored title",
      link: null,
      registeredAt: WHEN,
    }),
  );
  runtime.store.upsertRegistration(
    emptyRegistration({
      environmentId: ENV,
      threadId: "thread-ok",
      runId: null,
      projectId: null,
      title: null,
      link: null,
      registeredAt: WHEN,
    }),
  );

  async function send(threadId: string, eventId: string): Promise<void> {
    const wake = settledWake(threadId, eventId);
    assert.equal(runtime.store.acceptWake(wake, WHEN), true);
    const id = runtime.store.recentOutbox()[0]?.id ?? 0;
    runtime.store.markOutbox(id, "failed", WHEN, "http 500");
    const result = await replay(runtime, id);
    assert.equal(result.items[0]?.action, "accepted");
  }

  await send("thread-unknown", "evt-unknown");
  await send("thread-stored", "evt-stored");
  assert.equal(reads, 0);
  assert.equal(hits.some((hit) => hit.url === FEISHU_URL && hit.body.includes("Stored title")), true);
  assert.equal(hits.some((hit) => hit.url === NTFY_URL && hit.body.includes("Stored title")), true);

  runtime.store.clearAuthStatus();
  const beforeOk = hits.length;
  await send("thread-ok", "evt-ok");
  assert.equal(reads, 1);
  const okHits = hits.slice(beforeOk);
  assert.equal(okHits.filter((hit) => hit.url === FEISHU_URL && hit.body.includes("From T3")).length, 1);
  assert.equal(okHits.filter((hit) => hit.url === NTFY_URL && (hit.body.includes("From T3") || hit.headers.title === "Coding round finished: From T3")).length, 1);
  assert.equal(
    runtime.store.listRegistrations().find((row) => row.threadId === "thread-ok")?.title,
    "From T3",
  );

  const beforeFail = hits.length;
  await send("thread-fail", "evt-fail");
  assert.equal(reads, 2);
  const failHits = hits.slice(beforeFail);
  assert.equal(failHits.filter((hit) => hit.url === FEISHU_URL).length, 1);
  assert.equal(failHits.filter((hit) => hit.url === NTFY_URL).length, 1);
  assertNoLeak(failHits.map((hit) => hit.body).join("\n"), [TITLE_SECRET]);
  assertNoLeak(lines.join("\n"), [TITLE_SECRET, FEISHU_SECRET, NTFY_SECRET, FEISHU_URL, NTFY_URL]);
});

test("setup UI stays textContent-only and includes the new bilingual controls", () => {
  const html = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
  assert.equal(script.length > 0, true);
  new Function(script);
  assert.equal(html.includes("innerHTML"), false);
  for (const label of [
    "Notifications are paused (muted)",
    "已暂停推送通知（静音中）",
    "Pause notifications",
    "Resume notifications",
    "暂停通知",
    "恢复通知",
    "Add extra channel",
    "添加额外渠道",
    "Add & Test",
    "添加并测试",
    "Also receive all wakes (Fan-out)",
    "同时接收全部唤醒",
    "Fan-out",
    "Delete",
    "删除",
    "Sync Now",
    "立即同步",
    "Retry",
    "重发",
    "Change setup password",
    "修改访问密码",
  ]) {
    assert.equal(html.includes(label), true, label);
  }
});

test("cloudflare sources and channel helpers do not import node builtins", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".ts")) files.push(path);
    }
  };
  await walk(join(root, "src/cf"));
  files.push(join(root, "src/channels.ts"));
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.equal(/\bfrom\s+["']node:/.test(text), false, file);
    assert.equal(/\brequire\(\s*["']node:/.test(text), false, file);
  }
});
