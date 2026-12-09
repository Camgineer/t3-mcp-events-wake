import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import { derivePurposeKey } from "../src/cf/auth-crypto.ts";
import type { CfConfig } from "../src/cf/config.ts";
import type { CfDurableObjectNamespace, CfEnv, CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import worker, { WakeBridgeDO } from "../src/cf/index.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import {
  isPlaceholderUrl,
  isPlaceholderUuid,
  SETUP_COOKIE_NAME,
  SETUP_SESSION_PURPOSE,
  WakeBridgeRuntime,
  type BridgeSession,
  type FinishAuth,
  type SessionFactory,
} from "../src/cf/worker-core.ts";
import type { Clock } from "../src/clock.ts";
import type { PollPage, ThreadListItem } from "../src/domain.ts";
import { ReauthRequiredError } from "../src/session.ts";
import { REAUTH_LINK_PURPOSE, signedLinkToken, verifySignedLinkToken } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const PLACEHOLDER_ENV = "00000000-0000-4000-8000-000000000000";
const ENV = "11111111-1111-4111-8111-111111111111";
const DISCOVERED = "22222222-2222-4222-8222-222222222222";
const THREAD = "thread-discovered";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const T3 = "https://mcp.example/t3";
const LIVE_T3 = "https://mcp.example/live";
const PUBLIC_BASE = "https://my-worker.example";
const PLACEHOLDER_BASE = "https://wake.example.invalid";
const HOOK = "https://receiver.example/hooks/wake";
const HOOK_SECRET = "sqlite-webhook-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const ENV_PROXY = "env-proxy-secret-do-not-leak";
const LABEL = "desk-mac";

const OAUTH_METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC_BASE}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

const CSP =
  "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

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

function fixedClock(): Clock {
  return { now: () => NOW, sleep: async () => undefined };
}

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: "https://wake.example",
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
    return respond ? respond(hit) : new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
}

const emptyPage: PollPage = {
  events: [],
  cursor: "cursor-1",
  hasMore: false,
  truncated: false,
  nextPollMs: null,
};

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
  hits?: Hit[];
  respond?: (hit: Hit) => Response;
  sessionFactory?: SessionFactory;
  finishAuth?: FinishAuth;
  lines?: string[];
} = {}): { runtime: WakeBridgeRuntime; lines: string[]; hits: Hit[] } {
  const lines = options.lines ?? [];
  const hits = options.hits ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond),
    clock: fixedClock(),
    sessionFactory: options.sessionFactory ?? (async () => quietSession()),
    ...(options.finishAuth ? { finishAuth: options.finishAuth } : {}),
    log: { log: (line) => lines.push(line) },
  });
  return { runtime, lines, hits };
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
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

async function login(runtime: WakeBridgeRuntime, url = "https://wake.example.invalid/setup/api/login"): Promise<string> {
  const response = await runtime.fetch(postJson(url, { secret: ADMIN }));
  assert.equal(response.status, 200);
  const pair = cookiePair(response);
  const raw = response.headers.get("set-cookie") ?? "";
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /Secure/);
  assert.match(raw, /SameSite=Strict/);
  assert.match(raw, /Path=\//);
  assert.match(raw, /Max-Age=43200/);
  assert.equal(raw.includes(ADMIN), false);
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(ADMIN, SETUP_SESSION_PURPOSE),
      token: cookieToken(pair),
      purpose: SETUP_SESSION_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );
  return pair;
}

function authHeaders(pair: string, extra: Record<string, string> = {}): Record<string, string> {
  return { cookie: pair, ...extra };
}

test("placeholder helpers and effective config keep real env values", () => {
  assert.equal(isPlaceholderUrl(""), true);
  assert.equal(isPlaceholderUrl("   "), true);
  assert.equal(isPlaceholderUrl("https://wake.example.invalid"), true);
  assert.equal(isPlaceholderUrl("https://wake.example.invalid/path"), true);
  assert.equal(isPlaceholderUrl("https://foo.example.invalid"), true);
  assert.equal(isPlaceholderUrl("https://wake.example"), false);
  assert.equal(isPlaceholderUrl("https://example.invalid"), false);
  assert.equal(isPlaceholderUrl("not a url"), false);
  assert.equal(isPlaceholderUuid(""), true);
  assert.equal(isPlaceholderUuid("  "), true);
  assert.equal(isPlaceholderUuid(PLACEHOLDER_ENV), true);
  assert.equal(isPlaceholderUuid(PLACEHOLDER_ENV.toUpperCase()), true);
  assert.equal(isPlaceholderUuid("00000000-0000-4000-8000-000000000001"), false);

  const kept = harness({
    config: {
      publicBaseUrl: "https://wake.example",
      t3McpUrl: T3,
      environmentId: ENV,
      webhookUrl: "https://hook.example/do-not-leak-url",
      webhookSecret: "webhook-secret-do-not-leak",
      enrollment: { projectIds: ["proj"], titlePrefixes: [], environmentIds: [ENV] },
    },
  }).runtime.effectiveConfig();
  assert.equal(kept.publicBaseUrl, "https://wake.example");
  assert.equal(kept.t3McpUrl, T3);
  assert.equal(kept.environmentId, ENV);
  assert.equal(kept.webhookUrl, "https://hook.example/do-not-leak-url");
  assert.deepEqual(kept.enrollment.environmentIds, [ENV]);

  const stripped = harness({
    config: {
      publicBaseUrl: PLACEHOLDER_BASE,
      t3McpUrl: "https://mcp.example.invalid/t3",
      environmentId: PLACEHOLDER_ENV,
      webhookUrl: "https://hook.example.invalid/secret-path",
      webhookSecret: "keep-env-secret",
    },
  }).runtime;
  const empty = stripped.effectiveConfig();
  assert.equal(empty.publicBaseUrl, "");
  assert.equal(empty.t3McpUrl, "");
  assert.equal(empty.environmentId, "");
  assert.equal(empty.webhookUrl, "");
  assert.equal(empty.webhookSecret, "keep-env-secret");
  assert.deepEqual(empty.enrollment.environmentIds, []);

  stripped.store.setSetupOverrides({
    t3McpUrl: LIVE_T3,
    publicBaseUrl: PUBLIC_BASE,
    environmentId: DISCOVERED,
    webhookUrl: HOOK,
    webhookSecret: HOOK_SECRET,
    enableMcpProxy: true,
    mcpProxySecret: "sqlite-proxy-secret-value",
    mcpProxyDenyTools: ["danger_tool"],
  });
  const over = stripped.effectiveConfig();
  assert.equal(over.t3McpUrl, LIVE_T3);
  assert.equal(over.publicBaseUrl, PUBLIC_BASE);
  assert.equal(over.environmentId, DISCOVERED);
  assert.equal(over.webhookUrl, HOOK);
  assert.equal(over.webhookSecret, HOOK_SECRET);
  assert.equal(over.enableMcpProxy, true);
  assert.equal(over.mcpProxySecret, "sqlite-proxy-secret-value");
  assert.deepEqual(over.mcpProxyDenyTools, ["danger_tool"]);
  assert.deepEqual(over.enrollment.environmentIds, [DISCOVERED]);

  stripped.store.setSetupOverrides({ autoEnrollAll: "false" });
  assert.deepEqual(stripped.effectiveConfig().enrollment.environmentIds, []);
  stripped.store.setSetupOverrides({ autoEnrollAll: "true", environmentId: "" });
  stripped.store.setSetupOverrides({ environmentId: DISCOVERED });
  stripped.store.setSetupOverrides({ autoEnrollAll: "false" });
  assert.equal(stripped.effectiveConfig().enrollment.environmentIds.includes(DISCOVERED), false);
});

test("GET / redirects to /setup and the setup page is a locked-down document", async () => {
  const { runtime } = harness();
  const root = await runtime.fetch(new Request("https://wake.example/"));
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/setup");

  const page = await runtime.fetch(new Request("https://wake.example/setup"));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(page.headers.get("content-security-policy"), CSP);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const html = await page.text();
  assert.equal(html.includes("innerHTML"), false);
  assert.match(html, /Save & Connect T3/);
  assert.match(html, /Watch all threads/);
  assert.match(html, /Save & Send Test Wake/);
  assert.match(html, /pull_request_merge/);
  assert.match(html, /data-admin-configured="true"/);
  assert.match(html, /data-setup-mode="login"/);
  assert.match(html, /Setup password/);
  assert.match(html, /Enter your setup password \(stays signed in for 12 hours\)\./);
  assert.equal(html.includes(ADMIN), false);
  assert.equal(html.includes("ADMIN_SECRET"), false);
  assert.equal(html.includes("fonts.googleapis"), false);
  assert.equal(html.includes("cdn.jsdelivr"), false);

  const bare = harness({ config: { adminSecret: "" } }).runtime;
  const closed = await bare.fetch(new Request("https://wake.example/setup"));
  const closedHtml = await closed.text();
  assert.match(closedHtml, /data-admin-configured="false"/);
  assert.match(closedHtml, /data-setup-mode="bootstrap"/);
  assert.match(closedHtml, /Create a setup password/);
  assert.match(closedHtml, /Choose a password \(at least 8 characters\) to lock this setup page\. You only set this once\./);
  assert.equal(closedHtml.includes("ADMIN_SECRET"), false);

  const rendered = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  const script = rendered.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  new Function(script);
  assert.match(rendered, /color-scheme:\s*light dark/);
  assert.match(rendered, /prefers-color-scheme:\s*dark/);
  assert.match(rendered, /"current-password"/);
});

test("setup login is fail-closed and the session cookie authorizes state", async () => {
  const open = harness({ config: { adminSecret: "" } }).runtime;
  const missing = await open.fetch(postJson("https://wake.example/setup/api/login", { secret: "anything" }));
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("set-cookie"), null);
  assert.equal((await open.fetch(new Request("https://wake.example/setup/api/state"))).status, 401);

  const { runtime } = harness();
  const wrong = await runtime.fetch(postJson("https://wake.example.invalid/setup/api/login", { secret: "nope" }));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);

  const pair = await login(runtime);
  const byCookie = await runtime.fetch(
    new Request("https://wake.example.invalid/setup/api/state", { headers: authHeaders(pair) }),
  );
  assert.equal(byCookie.status, 200);
  const cookieState = (await byCookie.json()) as { authenticated?: boolean; webhookSecretSet?: boolean; autoEnrollAll?: boolean };
  assert.equal(cookieState.authenticated, true);
  assert.equal(cookieState.autoEnrollAll, true);
  assert.equal(cookieState.webhookSecretSet, false);

  const byBearer = await runtime.fetch(
    new Request("https://wake.example.invalid/setup/api/state", { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(byBearer.status, 200);

  const loggedOut = await runtime.fetch(
    postJson("https://wake.example.invalid/setup/api/logout", {}, authHeaders(pair)),
  );
  assert.equal(loggedOut.status, 200);
  const cleared = loggedOut.headers.get("set-cookie") ?? "";
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /Secure/);
  assert.match(cleared, /SameSite=Strict/);
  assert.equal((await runtime.fetch(new Request("https://wake.example.invalid/setup/api/state"))).status, 401);

  const password = "correct-horse-battery";
  const hits: Hit[] = [];
  const fresh = harness({
    hits,
    config: {
      adminSecret: "",
      publicBaseUrl: PLACEHOLDER_BASE,
      environmentId: ENV,
      webhookUrl: "",
      webhookSecret: "",
      t3McpUrl: T3,
      enableMcpProxy: false,
      mcpProxySecret: "",
    },
  }).runtime;
  const freshPage = await fresh.fetch(new Request(`${PUBLIC_BASE}/setup`));
  assert.match(await freshPage.text(), /data-setup-mode="bootstrap"/);
  const short = await fresh.fetch(postJson(`${PUBLIC_BASE}/setup/api/bootstrap`, { password: "short" }));
  assert.equal(short.status, 400);
  assert.equal(short.headers.get("cache-control"), "no-store");
  assert.deepEqual(await short.json(), { error: "password must be at least 8 characters" });
  assert.equal(fresh.store.getSetupPasswordHash(), null);
  const blank = await fresh.fetch(postJson(`${PUBLIC_BASE}/setup/api/bootstrap`, { password: "        " }));
  assert.equal(blank.status, 400);
  const invalid = await fresh.fetch(
    new Request(`${PUBLIC_BASE}/setup/api/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PUBLIC_BASE },
      body: "{",
    }),
  );
  assert.equal(invalid.status, 400);
  const csrf = await fresh.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/bootstrap`, { password }, { origin: "https://evil.example" }),
  );
  assert.equal(csrf.status, 403);
  assert.deepEqual(await csrf.json(), { error: "origin mismatch" });
  assert.equal(fresh.store.getSetupPasswordHash(), null);

  const created = await fresh.fetch(postJson(`${PUBLIC_BASE}/setup/api/bootstrap`, { password }, { origin: PUBLIC_BASE }));
  assert.equal(created.status, 200);
  assert.equal(created.headers.get("cache-control"), "no-store");
  assert.deepEqual(await created.json(), { ok: true });
  const createdCookie = created.headers.get("set-cookie") ?? "";
  assert.match(createdCookie, /HttpOnly/);
  assert.match(createdCookie, /Secure/);
  assert.match(createdCookie, /SameSite=Strict/);
  assert.match(createdCookie, /Path=\//);
  assert.match(createdCookie, /Max-Age=43200/);
  assert.equal(createdCookie.includes(password), false);
  const bootstrapPair = cookiePair(created);
  const hash = fresh.store.getSetupPasswordHash() ?? "";
  const sessionKey = fresh.store.getSetupSessionKey() ?? "";
  assert.match(hash, /^pbkdf2_sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal(hash.includes(password), false);
  assert.match(sessionKey, /^[0-9a-f]{64}$/);
  assert.equal(sessionKey.includes(password), false);
  assert.equal(fresh.store.claimSetupPassword("other-hash", "other-key"), false);
  assert.equal(fresh.store.getSetupPasswordHash(), hash);
  assert.equal(fresh.store.getSetupSessionKey(), sessionKey);
  assert.equal(fresh.store.getMeta("setup:public_base_url"), PUBLIC_BASE);
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(sessionKey, SETUP_SESSION_PURPOSE),
      token: cookieToken(bootstrapPair),
      purpose: SETUP_SESSION_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );

  const again = await fresh.fetch(postJson(`${PUBLIC_BASE}/setup/api/bootstrap`, { password }, { origin: PUBLIC_BASE }));
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: "already initialized" });
  assert.equal(fresh.store.getSetupPasswordHash(), hash);

  const lockedPage = await fresh.fetch(new Request(`${PUBLIC_BASE}/setup`));
  const lockedHtml = await lockedPage.text();
  assert.match(lockedHtml, /data-setup-mode="login"/);
  assert.match(lockedHtml, /data-admin-configured="false"/);
  assert.equal(lockedHtml.includes("ADMIN_SECRET"), false);

  const wrongPassword = await fresh.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/login`, { secret: "not-the-password" }, { origin: PUBLIC_BASE }),
  );
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.headers.get("set-cookie"), null);
  const signedIn = await fresh.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/login`, { secret: password }, { origin: PUBLIC_BASE }),
  );
  assert.equal(signedIn.status, 200);
  const loginPair = cookiePair(signedIn);
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(sessionKey, SETUP_SESSION_PURPOSE),
      token: cookieToken(loginPair),
      purpose: SETUP_SESSION_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );

  const stateResponse = await fresh.fetch(new Request(`${PUBLIC_BASE}/setup/api/state`, { headers: authHeaders(loginPair) }));
  assert.equal(stateResponse.status, 200);
  const state = (await stateResponse.json()) as { authenticated?: boolean; publicBaseUrl?: string; t3McpUrl?: string };
  assert.equal(state.authenticated, true);
  assert.equal(state.publicBaseUrl, PUBLIC_BASE);
  assert.equal(state.t3McpUrl, T3);
  const headers = authHeaders(loginPair, { origin: PUBLIC_BASE });
  const savedT3 = await fresh.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/t3`, { t3McpUrl: LIVE_T3, autoEnrollAll: true }, headers),
  );
  assert.equal(savedT3.status, 200);
  assert.deepEqual(await savedT3.json(), { ok: true, oauthStartUrl: "/oauth/start" });
  const savedHook = await fresh.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/webhook`, { webhookUrl: HOOK, webhookSecret: HOOK_SECRET, test: true }, headers),
  );
  assert.equal(savedHook.status, 200);
  assert.deepEqual(await savedHook.json(), { ok: true, ping: { outcome: "accepted" } });
  assert.equal(hits[0]?.headers.authorization, `Bearer ${HOOK_SECRET}`);
  const savedProxy = await fresh.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/proxy`, { enableMcpProxy: true, denyTools: ["pull_request_merge"] }, headers),
  );
  assert.equal(savedProxy.status, 200);
  const proxyBody = (await savedProxy.json()) as { ok?: boolean; generatedSecret?: string; mcpUrl?: string };
  assert.equal(proxyBody.ok, true);
  assert.match(proxyBody.generatedSecret ?? "", /^[0-9a-f]{64}$/);
  assert.equal(proxyBody.mcpUrl, `${PUBLIC_BASE}/mcp`);
  assert.equal((await fresh.fetch(new Request(`${PUBLIC_BASE}/admin/status`))).status, 401);
  assert.equal((await fresh.fetch(new Request(`${PUBLIC_BASE}/admin/sync`, { method: "POST" }))).status, 401);

  const configured = harness().runtime;
  const blockedBootstrap = await configured.fetch(
    postJson("https://wake.example/setup/api/bootstrap", { password }, { origin: "https://wake.example" }),
  );
  assert.equal(blockedBootstrap.status, 409);
  assert.deepEqual(await blockedBootstrap.json(), { error: "already initialized" });
  assert.equal(configured.store.getSetupPasswordHash(), null);
  const adminLogin = await configured.fetch(
    postJson("https://wake.example/setup/api/login", { secret: ADMIN }, { origin: "https://wake.example" }),
  );
  assert.equal(adminLogin.status, 200);
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(ADMIN, SETUP_SESSION_PURPOSE),
      token: cookieToken(cookiePair(adminLogin)),
      purpose: SETUP_SESSION_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );
});

test("setup posts reject a mismatched origin and a non-JSON content type", async () => {
  const { runtime } = harness();
  const pair = await login(runtime);
  const paths = [
    "/setup/api/login",
    "/setup/api/logout",
    "/setup/api/bootstrap",
    "/setup/api/t3",
    "/setup/api/webhook",
    "/setup/api/proxy",
  ];
  for (const path of paths) {
    const rejected = await runtime.fetch(
      postJson(`https://my-worker.example${path}`, { secret: ADMIN }, { origin: "https://evil.example", cookie: pair }),
    );
    assert.equal(rejected.status, 403, path);
    assert.deepEqual(await rejected.json(), { error: "origin mismatch" });
  }
  const text = await runtime.fetch(
    new Request("https://my-worker.example/setup/api/login", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://my-worker.example" },
      body: JSON.stringify({ secret: ADMIN }),
    }),
  );
  assert.equal(text.status, 415);
  assert.deepEqual(await text.json(), { error: "content type" });
  const t3 = await runtime.fetch(
    new Request("https://my-worker.example/setup/api/t3", {
      method: "POST",
      headers: { "content-type": "text/plain", cookie: pair },
      body: "t3McpUrl=https://mcp.example/t3",
    }),
  );
  assert.equal(t3.status, 415);

  const allowed = await runtime.fetch(
    postJson("https://my-worker.example/setup/api/login", { secret: ADMIN }, { origin: PUBLIC_BASE }),
  );
  assert.equal(allowed.status, 200);
});

test("public base URL is discovered from HTTPS setup traffic and never from internal cron", async () => {
  const { runtime } = harness({
    config: { publicBaseUrl: PLACEHOLDER_BASE, environmentId: ENV },
  });
  const pair = await login(runtime);
  const httpState = await runtime.fetch(
    new Request("http://my-worker.example/setup/api/state", { headers: authHeaders(pair) }),
  );
  assert.equal(httpState.status, 200);
  assert.equal(((await httpState.json()) as { publicBaseUrl?: string }).publicBaseUrl, "");
  assert.equal(runtime.store.getMeta("setup:public_base_url"), null);

  const internal = await runtime.fetch(
    new Request("https://wake-bridge.internal/admin/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}` },
    }),
  );
  assert.equal(internal.status, 200);
  assert.equal(runtime.store.getMeta("setup:public_base_url"), null);

  const discovered = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/setup/api/state`, { headers: authHeaders(pair) }),
  );
  assert.equal(discovered.status, 200);
  const body = (await discovered.json()) as { publicBaseUrl?: string };
  assert.equal(body.publicBaseUrl, PUBLIC_BASE);
  assert.equal(runtime.store.getMeta("setup:public_base_url"), PUBLIC_BASE);

  const again = await runtime.fetch(
    new Request("https://wake-bridge.internal/admin/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}` },
    }),
  );
  assert.equal(again.status, 200);
  assert.equal(runtime.store.getMeta("setup:public_base_url"), PUBLIC_BASE);

  const other = await runtime.fetch(
    new Request("https://other.example/admin/status", { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(other.status, 200);
  assert.equal(runtime.store.getMeta("setup:public_base_url"), PUBLIC_BASE);
});

test("sync discovers the environment and auto-enrolls before the next poll", async () => {
  const order: string[] = [];
  const thread: ThreadListItem = {
    environmentId: DISCOVERED,
    threadId: THREAD,
    projectId: null,
    title: "Inbox",
    link: null,
    latestRunId: null,
  };
  const session = quietSession({
    readEnvironment: () => {
      order.push("readEnvironment");
      return Promise.resolve({ available: true, environmentId: DISCOVERED, label: LABEL, serverVersion: "9" });
    },
    listThreads: (input) => {
      order.push(`listThreads:${input.environmentId}`);
      return Promise.resolve({ available: true, threads: [thread] });
    },
    listEvents: () => {
      order.push("listEvents");
      return Promise.resolve([
        { name: "thread.run_settled", delivery: ["poll"] },
        { name: "thread.needs_input", delivery: ["poll"] },
      ]);
    },
  });
  const { runtime } = harness({
    config: { environmentId: PLACEHOLDER_ENV, publicBaseUrl: "https://wake.example" },
    sessionFactory: async () => session,
  });
  const result = await runtime.syncTick();
  assert.deepEqual(result, { ingress: "poll", auth: "ok" });
  assert.deepEqual(order.slice(0, 3), ["readEnvironment", `listThreads:${DISCOVERED}`, "listEvents"]);
  assert.equal(runtime.store.getMeta("setup:environment_id"), DISCOVERED);
  assert.equal(runtime.store.getMeta("setup:environment_label"), LABEL);
  assert.equal(runtime.effectiveConfig().environmentId, DISCOVERED);
  assert.equal(runtime.effectiveConfig().enrollment.environmentIds.includes(DISCOVERED), true);
  assert.equal(runtime.store.listRegistrations().length, 1);
  assert.equal(runtime.store.listRegistrations()[0]?.threadId, THREAD);

  const skipped = harness({
    config: { environmentId: PLACEHOLDER_ENV },
    sessionFactory: async () =>
      quietSession({
        readEnvironment: () => Promise.resolve({ available: false }),
        listThreads: () => {
          throw new Error("listThreads");
        },
      }),
  }).runtime;
  skipped.store.setSetupOverrides({ environmentId: DISCOVERED, autoEnrollAll: "false" });
  assert.deepEqual(await skipped.syncTick(), { ingress: "poll", auth: "ok" });
  assert.equal(skipped.store.listRegistrations().length, 0);

  let listedEnv = "";
  const enrolled = harness({
    config: { environmentId: ENV },
    sessionFactory: async () =>
      quietSession({
        readEnvironment: () => {
          throw new Error("readEnvironment");
        },
        listThreads: (input) => {
          listedEnv = input.environmentId;
          return Promise.resolve({
            available: true,
            threads: [{ ...thread, environmentId: ENV, threadId: "env-thread" }],
          });
        },
      }),
  }).runtime;
  enrolled.store.setSetupOverrides({ autoEnrollAll: "true" });
  assert.deepEqual(await enrolled.syncTick(), { ingress: "poll", auth: "ok" });
  assert.equal(listedEnv, ENV);
  assert.equal(enrolled.store.listRegistrations()[0]?.threadId, "env-thread");

  const steady = harness({
    config: { environmentId: ENV },
    sessionFactory: async () =>
      quietSession({
        readEnvironment: () => {
          throw new Error("readEnvironment");
        },
        listThreads: () => {
          throw new Error("listThreads");
        },
      }),
  }).runtime;
  assert.deepEqual(await steady.syncTick(), { ingress: "poll", auth: "ok" });

  const reauth = harness({
    config: { environmentId: PLACEHOLDER_ENV },
    sessionFactory: async () =>
      quietSession({
        readEnvironment: () => Promise.reject(new ReauthRequiredError(401)),
      }),
  }).runtime;
  assert.deepEqual(await reauth.syncTick(), { ingress: "skipped", auth: "reauth_required" });
  assert.equal(reauth.store.getMeta("setup:environment_id"), null);
});

test("step 1 saves the T3 URL and the callback still says Signed in", async () => {
  const seen: string[] = [];
  let finishUrl = "";
  const { runtime } = harness({
    config: { t3McpUrl: T3, publicBaseUrl: PUBLIC_BASE, environmentId: ENV },
    sessionFactory: async (provider, live) => {
      seen.push(live?.t3McpUrl ?? "");
      if (!provider.state || !provider.redirectToAuthorization) throw new Error("oauth provider is incomplete");
      const state = provider.state();
      provider.redirectToAuthorization(new URL(`https://auth.example/authorize?state=${state}`));
      return quietSession({
        readEnvironment: () => {
          throw new Error("readEnvironment");
        },
      });
    },
    finishAuth: async (_provider, params, live) => {
      finishUrl = live?.t3McpUrl ?? "";
      assert.equal(params.get("code"), "fixture-code");
    },
  });
  const pair = await login(runtime, `${PUBLIC_BASE}/setup/api/login`);
  const saved = await runtime.fetch(
    postJson(
      `${PUBLIC_BASE}/setup/api/t3`,
      { t3McpUrl: LIVE_T3, autoEnrollAll: false },
      authHeaders(pair, { origin: PUBLIC_BASE }),
    ),
  );
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ok: true, oauthStartUrl: "/oauth/start" });
  assert.equal(runtime.store.getMeta("setup:t3_mcp_url"), LIVE_T3);

  const started = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/start`, { headers: authHeaders(pair) }),
  );
  assert.equal(started.status, 302);
  const location = started.headers.get("location") ?? "";
  const state = new URL(location).searchParams.get("state") ?? "";
  assert.equal(seen.at(-1), LIVE_T3);

  const callback = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`),
  );
  assert.equal(callback.status, 200);
  const html = await callback.text();
  assert.equal(html.includes("Signed in"), true);
  assert.match(html, /<meta http-equiv="refresh" content="1;url=\/setup\?oauth=ok">/);
  assert.match(html, /<a href="\/setup\?oauth=ok">Return to Setup<\/a>/);
  assert.equal(html.includes(ADMIN), false);
  assert.equal(html.includes("fixture-code"), false);
  assert.equal(finishUrl, LIVE_T3);
  assert.equal(runtime.store.authView().status, "ok");

  const rejected = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/callback?state=wrong-state&code=fixture-code`),
  );
  assert.equal(rejected.status, 400);
  const rejectedHtml = await rejected.text();
  assert.match(rejectedHtml, /rejected/);
  assert.equal(rejectedHtml.includes("/setup?oauth=ok"), false);

  const bearer = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/start`, { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(bearer.status, 302);
  const nowSec = Math.floor(NOW / 1000);
  const link = await signedLinkToken({
    secret: await derivePurposeKey(ADMIN, REAUTH_LINK_PURPOSE),
    purpose: REAUTH_LINK_PURPOSE,
    expSec: nowSec + 900,
  });
  const linked = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/start?token=${encodeURIComponent(link)}`, {
      headers: { authorization: "Bearer wrong-token", accept: "application/json" },
    }),
  );
  assert.equal(linked.status, 200);
  const denied = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/oauth/start`, { headers: { authorization: "Bearer wrong-token" } }),
  );
  assert.equal(denied.status, 401);

  const invalidUrl = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/t3`, { t3McpUrl: "http://mcp.example/t3" }, authHeaders(pair, { origin: PUBLIC_BASE })),
  );
  assert.equal(invalidUrl.status, 400);
  const userinfo = await runtime.fetch(
    postJson(
      `${PUBLIC_BASE}/setup/api/t3`,
      { t3McpUrl: "https://user:pass@mcp.example/t3" },
      authHeaders(pair, { origin: PUBLIC_BASE }),
    ),
  );
  assert.equal(userinfo.status, 400);
  const badId = await runtime.fetch(
    postJson(
      `${PUBLIC_BASE}/setup/api/t3`,
      { t3McpUrl: LIVE_T3, environmentId: "not-a-uuid" },
      authHeaders(pair, { origin: PUBLIC_BASE }),
    ),
  );
  assert.equal(badId.status, 400);
  runtime.store.setSetupOverrides({ environmentId: DISCOVERED });
  const omitted = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/t3`, { t3McpUrl: LIVE_T3 }, authHeaders(pair, { origin: PUBLIC_BASE })),
  );
  assert.equal(omitted.status, 200);
  assert.equal(runtime.store.getMeta("setup:environment_id"), DISCOVERED);
});

test("step 2 stores the webhook, pings it, and redacts the dynamic secret", async () => {
  const hits: Hit[] = [];
  const lines: string[] = [];
  const { runtime } = harness({
    hits,
    lines,
    config: { publicBaseUrl: PUBLIC_BASE, environmentId: ENV, webhookUrl: "", webhookSecret: "" },
  });
  const pair = await login(runtime, `${PUBLIC_BASE}/setup/api/login`);
  const headers = authHeaders(pair, { origin: PUBLIC_BASE });
  const saved = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/webhook`, { webhookUrl: HOOK, webhookSecret: HOOK_SECRET, test: true }, headers),
  );
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("cache-control"), "no-store");
  const savedText = await saved.text();
  assert.deepEqual(JSON.parse(savedText), { ok: true, ping: { outcome: "accepted" } });
  assert.equal(savedText.includes(HOOK), false);
  assert.equal(savedText.includes(HOOK_SECRET), false);
  assert.equal(runtime.store.getMeta("setup:webhook_url"), HOOK);
  assert.equal(runtime.store.getMeta("setup:webhook_secret"), HOOK_SECRET);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, HOOK);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${HOOK_SECRET}`);
  assert.equal(hits[0]?.headers["idempotency-key"], `ping:${NOW}`);
  const ping = JSON.parse(hits[0]?.body ?? "{}") as { eventType?: string; environmentId?: string };
  assert.equal(ping.eventType, "daemon.ping");
  assert.equal(ping.environmentId, ENV);
  const logged = lines.join("\n");
  assert.equal(logged.includes("daemon.ping target=default"), true);
  assert.equal(logged.includes(HOOK), false);
  assert.equal(logged.includes(HOOK_SECRET), false);

  const errLines: string[] = [];
  const failing = harness({
    lines: errLines,
    config: { publicBaseUrl: PUBLIC_BASE, environmentId: ENV, webhookUrl: "", webhookSecret: "" },
    respond: () => {
      throw new Error(`connect failed ${HOOK} ${HOOK_SECRET}`);
    },
  });
  const errPair = await login(failing.runtime, `${PUBLIC_BASE}/setup/api/login`);
  const errRes = await failing.runtime.fetch(
    postJson(
      `${PUBLIC_BASE}/setup/api/webhook`,
      { webhookUrl: HOOK, webhookSecret: HOOK_SECRET, test: true },
      authHeaders(errPair, { origin: PUBLIC_BASE }),
    ),
  );
  assert.equal(errRes.status, 200);
  assert.equal(errRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(await errRes.json(), { ok: true, ping: { outcome: "failed" } });
  const errLogged = errLines.join("\n");
  assert.equal(errLogged.includes("daemon.ping target=default"), true);
  assert.equal(errLogged.includes(HOOK), false);
  assert.equal(errLogged.includes(HOOK_SECRET), false);

  const stateResponse = await runtime.fetch(new Request(`${PUBLIC_BASE}/setup/api/state`, { headers: authHeaders(pair) }));
  const stateText = await stateResponse.text();
  const state = JSON.parse(stateText) as Record<string, unknown>;
  for (const key of [
    "authenticated",
    "t3McpUrl",
    "publicBaseUrl",
    "environmentId",
    "environmentLabel",
    "autoEnrollAll",
    "webhookConfigured",
    "webhookSecretSet",
    "mcpProxyEnabled",
    "mcpProxySecretSet",
    "mcpProxyDenyTools",
    "activeIngress",
    "auth",
    "subscriptions",
    "outbox",
    "registrationCount",
  ]) {
    assert.equal(Object.hasOwn(state, key), true, key);
  }
  assert.equal(state.webhookConfigured, true);
  assert.equal(state.webhookSecretSet, true);
  assert.equal(stateText.includes(HOOK), false);
  assert.equal(stateText.includes(HOOK_SECRET), false);
  assert.equal("webhookUrl" in state, false);
  assert.equal("webhookSecret" in state, false);

  const again = await runtime.fetch(postJson(`${PUBLIC_BASE}/setup/api/webhook`, { test: true }, headers));
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, ping: { outcome: "accepted" } });
  const bad = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/webhook`, { webhookUrl: "http://receiver.example/hook" }, headers),
  );
  assert.equal(bad.status, 400);
});

function mcpCall(secret: string, name: string): Request {
  return new Request(`${PUBLIC_BASE}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  });
}

function saveUpstreamToken(runtime: WakeBridgeRuntime): void {
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
}

test("step 3 generates a proxy secret once and enforces the deny list", async () => {
  const hits: Hit[] = [];
  const deny = ["pull_request_merge", "pull_request_create", "t3_project_delete"];
  const { runtime } = harness({
    hits,
    config: { publicBaseUrl: PUBLIC_BASE, t3McpUrl: T3, enableMcpProxy: false, mcpProxySecret: "" },
    respond: () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const pair = await login(runtime, `${PUBLIC_BASE}/setup/api/login`);
  const headers = authHeaders(pair, { origin: PUBLIC_BASE });
  const enabled = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/proxy`, { enableMcpProxy: true, denyTools: deny }, headers),
  );
  assert.equal(enabled.status, 200);
  const first = (await enabled.json()) as { ok?: boolean; generatedSecret?: string; mcpUrl?: string };
  assert.equal(first.ok, true);
  assert.match(first.generatedSecret ?? "", /^[0-9a-f]{64}$/);
  assert.equal(first.mcpUrl, `${PUBLIC_BASE}/mcp`);
  const secret = first.generatedSecret ?? "";
  assert.notEqual(secret, ADMIN);

  const kept = await runtime.fetch(postJson(`${PUBLIC_BASE}/setup/api/proxy`, { enableMcpProxy: true }, headers));
  const keptBody = (await kept.json()) as Record<string, unknown>;
  assert.equal(kept.status, 200);
  assert.equal(keptBody.ok, true);
  assert.equal("generatedSecret" in keptBody, false);

  saveUpstreamToken(runtime);
  const blocked = await runtime.fetch(mcpCall(secret, "pull_request_merge"));
  assert.equal(blocked.status, 200);
  assert.deepEqual(await blocked.json(), {
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32003, message: "tool disabled by proxy policy" },
  });
  assert.equal(hits.length, 0);
  const allowed = await runtime.fetch(mcpCall(secret, "t3_thread_read"));
  assert.equal(allowed.status, 200);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, T3);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${UPSTREAM}`);

  const stateResponse = await runtime.fetch(new Request(`${PUBLIC_BASE}/setup/api/state`, { headers: authHeaders(pair) }));
  const stateText = await stateResponse.text();
  const state = JSON.parse(stateText) as { mcpProxyEnabled?: boolean; mcpProxySecretSet?: boolean; mcpProxyDenyTools?: string[] };
  assert.equal(state.mcpProxyEnabled, true);
  assert.equal(state.mcpProxySecretSet, true);
  assert.deepEqual(state.mcpProxyDenyTools, deny);
  assert.equal(stateText.includes(secret), false);

  const cleared = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/proxy`, { enableMcpProxy: true, denyTools: [] }, headers),
  );
  assert.equal("generatedSecret" in ((await cleared.json()) as Record<string, unknown>), false);
  const clearedState = (await (
    await runtime.fetch(new Request(`${PUBLIC_BASE}/setup/api/state`, { headers: authHeaders(pair) }))
  ).json()) as { mcpProxyDenyTools?: string[] };
  assert.deepEqual(clearedState.mcpProxyDenyTools, []);

  const rotated = await runtime.fetch(
    postJson(`${PUBLIC_BASE}/setup/api/proxy`, { enableMcpProxy: true, denyTools: deny, rotateSecret: true }, headers),
  );
  const next = (await rotated.json()) as { generatedSecret?: string; mcpUrl?: string };
  assert.match(next.generatedSecret ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(next.generatedSecret, secret);
  assert.equal(next.mcpUrl, `${PUBLIC_BASE}/mcp`);
  const oldCall = await runtime.fetch(mcpCall(secret, "t3_thread_read"));
  assert.equal(oldCall.status, 401);
  const newCall = await runtime.fetch(mcpCall(next.generatedSecret ?? "", "t3_thread_read"));
  assert.equal(newCall.status, 200);
  const finalText = await (
    await runtime.fetch(new Request(`${PUBLIC_BASE}/setup/api/state`, { headers: authHeaders(pair) }))
  ).text();
  assert.equal(finalText.includes(secret), false);
  assert.equal(finalText.includes(next.generatedSecret ?? "missing-secret"), false);

  const fallbackHits: Hit[] = [];
  const fallback = harness({
    hits: fallbackHits,
    config: { publicBaseUrl: PUBLIC_BASE, t3McpUrl: T3, enableMcpProxy: false, mcpProxySecret: ADMIN },
    respond: () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  }).runtime;
  const fallbackCookie = await login(fallback, `${PUBLIC_BASE}/setup/api/login`);
  const generated = await fallback.fetch(
    postJson(
      `${PUBLIC_BASE}/setup/api/proxy`,
      { enableMcpProxy: true },
      authHeaders(fallbackCookie, { origin: PUBLIC_BASE }),
    ),
  );
  const generatedBody = (await generated.json()) as { generatedSecret?: string };
  assert.match(generatedBody.generatedSecret ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(generatedBody.generatedSecret, ADMIN);
  saveUpstreamToken(fallback);
  assert.equal((await fallback.fetch(mcpCall(ADMIN, "t3_thread_read"))).status, 401);
  assert.equal((await fallback.fetch(mcpCall(generatedBody.generatedSecret ?? "", "t3_thread_read"))).status, 200);

  const dedicatedHits: Hit[] = [];
  const dedicated = harness({
    hits: dedicatedHits,
    config: { publicBaseUrl: PUBLIC_BASE, t3McpUrl: T3, enableMcpProxy: false, mcpProxySecret: ENV_PROXY },
    respond: () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  }).runtime;
  const dedicatedCookie = await login(dedicated, `${PUBLIC_BASE}/setup/api/login`);
  const reused = await dedicated.fetch(
    postJson(
      `${PUBLIC_BASE}/setup/api/proxy`,
      { enableMcpProxy: true },
      authHeaders(dedicatedCookie, { origin: PUBLIC_BASE }),
    ),
  );
  const reusedBody = (await reused.json()) as Record<string, unknown>;
  assert.equal(reused.status, 200);
  assert.equal("generatedSecret" in reusedBody, false);
  saveUpstreamToken(dedicated);
  assert.equal((await dedicated.fetch(mcpCall(ENV_PROXY, "t3_thread_read"))).status, 200);
  assert.equal(dedicatedHits[0]?.headers.authorization, `Bearer ${UPSTREAM}`);
});

test("external internal hostnames are rejected and cron sync works after password bootstrap", async () => {
  const seen: Request[] = [];
  const bridge: CfDurableObjectNamespace = {
    idFromName: (name) => ({ toString: () => name }),
    get: () => ({
      fetch: async (request: Request) => {
        seen.push(request);
        return new Response("forwarded", { status: 500 });
      },
    }),
  };
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
  const env = { WAKE_BRIDGE: bridge } as CfEnv;
  const external = await worker.fetch(new Request("https://wake-bridge.internal/admin/sync", { method: "POST" }), env, ctx);
  assert.equal(external.status, 404);
  assert.deepEqual(await external.json(), { error: "not found" });
  const nested = await worker.fetch(new Request("https://evil.example.internal/setup"), env, ctx);
  assert.equal(nested.status, 404);
  assert.equal(seen.length, 0);
  const forwarded = await worker.fetch(new Request("https://my-worker.example/setup"), env, ctx);
  assert.equal(forwarded.status, 500);
  assert.equal(seen.length, 1);

  const server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mcp mock has no port");
  try {
    const sql = new NodeSqlStorage(new DatabaseSync(":memory:"));
    let durable: WakeBridgeDO;
    const cronEnv = {
      WAKE_BRIDGE: {
        idFromName: (name: string) => {
          assert.equal(name, "default");
          return { toString: () => name };
        },
        get: () => durable,
      },
      T3_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
    } as CfEnv;
    durable = new WakeBridgeDO(
      { storage: { sql, setAlarm: async () => undefined }, id: { toString: () => "default" } },
      cronEnv,
    );
    await assert.rejects(
      () => worker.scheduled({ scheduledTime: NOW, cron: "*/40 * * * *" }, cronEnv, ctx),
      /sync failed status=401/,
    );
    const boot = await durable.fetch(
      postJson(`${PUBLIC_BASE}/setup/api/bootstrap`, { password: "bootstrap-password" }),
    );
    assert.equal(boot.status, 200);
    assert.equal((await durable.fetch(new Request(`${PUBLIC_BASE}/admin/sync`, { method: "POST" }))).status, 401);
    await worker.scheduled({ scheduledTime: NOW, cron: "*/40 * * * *" }, cronEnv, ctx);
    const internal = await durable.fetch(
      new Request("https://wake-bridge.internal/admin/sync", { method: "POST" }),
    );
    assert.equal(internal.status, 200);
    const body = (await internal.json()) as { ok?: boolean; ingress?: string; auth?: string };
    assert.equal(body.ok, true);
    assert.equal(body.auth, "reauth_required");
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("cloudflare runtime sources do not import node builtins", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".ts")) files.push(path);
    }
  };
  await walk(join(root, "src", "cf"));
  files.push(
    join(root, "src", "standard-webhooks.ts"),
    join(root, "src", "subscribe.ts"),
    join(root, "src", "registration-state.ts"),
  );
  const pattern = /(?:from\s+|require\(\s*|import\(\s*)["']node:/;
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.equal(pattern.test(text), false, file);
  }
  assert.equal(files.length > 4, true);
});
