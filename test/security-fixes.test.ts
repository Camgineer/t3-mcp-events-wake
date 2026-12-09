import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import { cfRedactionSecrets, parseCfConfig, type CfConfig } from "../src/cf/config.ts";
import type { CfEnv, CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { oauthResourceMatches } from "../src/cf/mcp-proxy.ts";
import { buildMcpWwwAuthenticate, sha256Hex } from "../src/cf/mcp-oauth-server.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { setupCopy } from "../src/cf/setup-i18n.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import { WakeBridgeRuntime, type BridgeSession, type FinishAuth, type SessionFactory } from "../src/cf/worker-core.ts";
import type { Clock } from "../src/clock.ts";
import type { PollPage } from "../src/domain.ts";

const ENV = "11111111-1111-4111-8111-111111111111";
const WHEN = "2026-12-04T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const PROXY = "proxy-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const PASSWORD = "correct-horse-battery";
const PUBLIC = "https://wake.example";
const T3 = "https://mcp.example/t3";
const HOOK = "https://hooks.example/hidden-path?token=query-secret";
const CHANNEL_SECRET = "channel-secret-do-not-leak";
const CLAIM = "claim-code-secret";
const CLIENT_A = "mcpc_client_alpha_0000000000000001";
const CLIENT_B = "mcpc_client_beta_00000000000000002";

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

const emptyPage: PollPage = { events: [], cursor: null, hasMore: false, truncated: false, nextPollMs: null };

function quietSession(): BridgeSession {
  return {
    listEvents: () => Promise.resolve([]),
    subscribe: () => Promise.resolve({ id: "sub", cursor: null, truncated: false }),
    poll: () => Promise.resolve(emptyPage),
    readThread: () => Promise.resolve({ available: false as const }),
    listThreads: () => Promise.resolve({ available: false as const }),
    close: () => Promise.resolve(),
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
    enableMcpProxy: true,
    mcpProxySecret: PROXY,
    mcpProxyDenyTools: [],
    ...overrides,
  };
}

function harness(options: {
  config?: Partial<CfConfig>;
  clock?: Clock;
  sessionFactory?: SessionFactory;
  finishAuth?: FinishAuth;
} = {}): WakeBridgeRuntime {
  return new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: async () => new Response("ok", { status: 200 }),
    clock: options.clock ?? { now: () => NOW, sleep: async () => undefined },
    sessionFactory: options.sessionFactory ?? (async () => quietSession()),
    ...(options.finishAuth ? { finishAuth: options.finishAuth } : {}),
  });
}

function saveUpstream(runtime: WakeBridgeRuntime): void {
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
}

function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${PUBLIC}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: PUBLIC, ...headers },
    body: JSON.stringify(body),
  });
}

function cookiePair(response: Response): string {
  const pair = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.match(pair, /^t3_wake_session=/);
  return pair;
}

async function login(runtime: WakeBridgeRuntime, secret: string): Promise<string> {
  const response = await runtime.fetch(postJson("/setup/api/login", { secret }));
  assert.equal(response.status, 200);
  return cookiePair(response);
}

type ToolBody = {
  result?: {
    isError?: boolean;
    structuredContent?: {
      ok?: boolean;
      error?: string;
      needsSecret?: boolean;
      target?: string;
      channel?: { name?: string; secretSet?: boolean; ownerClientId?: string | null; webhookHost?: string };
    };
  };
};

async function mcpCall(
  runtime: WakeBridgeRuntime,
  token: string,
  body: unknown,
  path = "/mcp",
): Promise<{ status: number; www: string | null; json: ToolBody }> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const type = response.headers.get("content-type") ?? "";
  const json = type.includes("json") ? ((await response.json()) as ToolBody) : {};
  return { status: response.status, www: response.headers.get("www-authenticate"), json };
}

async function tool(
  runtime: WakeBridgeRuntime,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolBody> {
  const result = await mcpCall(runtime, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.equal(result.status, 200);
  return result.json;
}

async function plantClient(runtime: WakeBridgeRuntime, clientId: string, clientName: string): Promise<void> {
  runtime.store.saveMcpOAuthClient({
    clientId,
    clientName,
    redirectUris: ["https://client.example/callback"],
    createdAt: NOW,
    lastUsedAt: NOW,
  });
}

async function plantToken(
  runtime: WakeBridgeRuntime,
  raw: string,
  clientId: string,
  resource: string | null,
): Promise<void> {
  runtime.store.saveMcpOAuthToken({
    tokenId: `tid-${raw.slice(-12)}`,
    tokenHash: await sha256Hex(raw),
    clientId,
    clientName: clientId,
    scope: "mcp",
    resource,
    expiresAt: NOW + 3_600_000,
    createdAt: NOW,
    lastUsedAt: NOW,
    familyId: `fam-${clientId}`,
  });
  runtime.store.saveMcpOAuthRefresh({
    tokenId: `rid-${raw.slice(-12)}`,
    tokenHash: await sha256Hex(`refresh-${raw}`),
    clientId,
    clientName: clientId,
    scope: "mcp",
    resource,
    expiresAt: NOW + 86_400_000,
    createdAt: NOW,
    familyId: `fam-${clientId}`,
  });
}

test("oauth resource matching ignores a trailing slash and requires the same origin", () => {
  const base = new URL(`${PUBLIC}/mcp`);
  const named = new URL(`${PUBLIC}/mcp/bot-alpha`);
  const slashed = new URL(`${PUBLIC}/mcp/`);
  assert.equal(oauthResourceMatches(null, base), true);
  assert.equal(oauthResourceMatches("  ", base), true);
  assert.equal(oauthResourceMatches(null, named), false);
  assert.equal(oauthResourceMatches(`${PUBLIC}/mcp`, base), true);
  assert.equal(oauthResourceMatches(`${PUBLIC}/mcp/`, base), true);
  assert.equal(oauthResourceMatches(`${PUBLIC}/mcp`, slashed), true);
  assert.equal(oauthResourceMatches(`${PUBLIC}/mcp/bot-alpha`, named), true);
  assert.equal(oauthResourceMatches(`${PUBLIC}/mcp/bot-alpha/`, named), true);
  assert.equal(oauthResourceMatches(`${PUBLIC}/mcp`, named), false);
  assert.equal(oauthResourceMatches("https://evil.example/mcp", base), false);
  assert.equal(oauthResourceMatches("not a url", base), false);
});

test("SETUP_CLAIM_CODE is optional, redacted, and required only when set", async () => {
  const parsed = parseCfConfig({ SETUP_CLAIM_CODE: CLAIM, ADMIN_SECRET: ADMIN } as unknown as CfEnv);
  assert.equal(parsed.setupClaimCode, CLAIM);
  assert.equal(cfRedactionSecrets(parsed).includes(CLAIM), true);
  const open = harness({ config: { adminSecret: "", mcpProxySecret: "", enableMcpProxy: false } });
  const created = await open.fetch(postJson("/setup/api/bootstrap", { password: PASSWORD }));
  assert.equal(created.status, 200);
  assert.equal(open.store.getPasswordCreatedAt(), WHEN);

  const gated = harness({
    config: { adminSecret: "", mcpProxySecret: "", enableMcpProxy: false, setupClaimCode: CLAIM },
  });
  const missing = await gated.fetch(postJson("/setup/api/bootstrap", { password: PASSWORD }));
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: "invalid claim code" });
  const wrong = await gated.fetch(postJson("/setup/api/bootstrap", { password: PASSWORD, claimCode: "nope" }));
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "invalid claim code" });
  assert.equal(gated.store.getSetupPasswordHash(), null);
  const before = await (await gated.fetch(new Request(`${PUBLIC}/setup`))).text();
  assert.match(before, /data-setup-mode="bootstrap"/);
  assert.match(before, /data-claim-code-required="true"/);
  assert.match(before, /data-password-created-at=""/);
  assert.match(before, /setup-claim-code/);
  assert.equal(before.includes(CLAIM), false);

  const accepted = await gated.fetch(postJson("/setup/api/bootstrap", { password: PASSWORD, claimCode: CLAIM }));
  assert.equal(accepted.status, 200);
  assert.equal(gated.store.getPasswordCreatedAt(), WHEN);
  const loginPage = await (await gated.fetch(new Request(`${PUBLIC}/setup`))).text();
  assert.match(loginPage, /data-setup-mode="login"/);
  assert.match(loginPage, new RegExp(`data-password-created-at="${WHEN}"`));
  assert.match(loginPage, /passwordCreatedAt/);
  assert.equal(loginPage.includes(CLAIM), false);
  const plain = renderSetupHtml({ initialized: false, adminSecretConfigured: false });
  assert.match(plain, /data-claim-code-required="false"/);
  assert.equal(typeof setupCopy.en.claimCode, "string");
  assert.equal(setupCopy.en.channelOwnerYou, "you");
  assert.notEqual(setupCopy.en.channelHost, setupCopy.zh.channelHost);
});

test("parallel wrong guesses reserve at most five attempts, and admin bypasses a lock", async () => {
  const runtime = harness({ config: { adminSecret: "", mcpProxySecret: "", enableMcpProxy: false } });
  const created = await runtime.fetch(postJson("/setup/api/bootstrap", { password: PASSWORD }));
  assert.equal(created.status, 200);
  await created.json();
  const invalid = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PUBLIC },
      body: "{",
    }),
  );
  assert.equal(invalid.status, 400);
  assert.equal(runtime.store.getMeta("setup:login_failures"), null);

  const responses = await Promise.all(
    Array.from({ length: 12 }, () => runtime.fetch(postJson("/setup/api/login", { secret: "not-the-password" }))),
  );
  const statuses = await Promise.all(responses.map(async (response) => response.status));
  assert.equal(runtime.store.getMeta("setup:login_failures"), "5");
  assert.equal(statuses.filter((status) => status === 401).length, 4);
  assert.equal(statuses.filter((status) => status === 429).length, 8);
  const during = await runtime.fetch(postJson("/setup/api/login", { secret: PASSWORD }));
  assert.equal(during.status, 429);
  assert.equal(runtime.store.getMeta("setup:login_failures"), "5");
  await during.json();

  const admin = harness();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await admin.fetch(postJson("/setup/api/login", { secret: "nope" }));
    await response.json();
  }
  assert.equal(admin.store.getMeta("setup:login_failures"), "5");
  const bypass = await admin.fetch(postJson("/setup/api/login", { secret: ADMIN }));
  assert.equal(bypass.status, 200);
  assert.equal(admin.store.getMeta("setup:login_failures"), null);
  await bypass.json();
  assert.equal(admin.store.listMcpOAuthTokens().length, 0);
});

test("password changes and admin recovery share lockout, revoke grants, and rotate the proxy secret", async () => {
  const runtime = harness();
  saveUpstream(runtime);
  await plantClient(runtime, CLIENT_A, "Alpha Bot");
  await plantToken(runtime, "mcp_at_alpha_token_value", CLIENT_A, `${PUBLIC}/mcp`);
  const cookie = await login(runtime, ADMIN);
  assert.equal(runtime.store.getSessionEpoch(), 0);
  assert.equal(runtime.store.listMcpOAuthTokens().length, 1);
  const savedChannel = await runtime.fetch(
    postJson(
      "/setup/api/channels",
      { name: "bot-alpha", kind: "bearer", webhookUrl: HOOK, webhookSecret: CHANNEL_SECRET, fanOut: false },
      { cookie },
    ),
  );
  assert.equal(savedChannel.status, 200);
  const before = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.ok(before);
  assert.equal(before.ownerClientId, null);
  const stateText = await (await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie } }))).text();
  assert.equal(stateText.includes("hooks.example"), true);
  assert.equal(stateText.includes("hidden-path"), false);
  assert.equal(stateText.includes(CHANNEL_SECRET), false);
  assert.equal(stateText.includes("query-secret"), false);

  const granted = runtime.store.listMcpOAuthTokens().length;
  assert.equal(granted, 1);
  const changed = await runtime.fetch(
    postJson(
      "/setup/api/password",
      { currentSecret: ADMIN, newPassword: "new-password-1" },
      { cookie },
    ),
  );
  assert.equal(changed.status, 200);
  const changedBody = (await changed.json()) as { ok?: boolean; generatedSecret?: string };
  assert.equal(changedBody.ok, true);
  assert.match(changedBody.generatedSecret ?? "", /^[0-9a-f]{64}$/);
  const next = cookiePair(changed);
  assert.equal(runtime.store.getSessionEpoch(), 1);
  assert.equal(runtime.store.listMcpOAuthTokens().length, 0);
  assert.equal(runtime.store.listMcpOAuthRefreshes().length, 0);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie } }))).status, 401);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie: next } }))).status, 200);
  const after = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.equal(after?.secret, CHANNEL_SECRET);
  assert.equal(after?.url, HOOK);
  assert.equal(after?.ownerClientId, null);
  const oldProxy = await mcpCall(runtime, PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(oldProxy.status, 401);
  assert.equal(oldProxy.www, buildMcpWwwAuthenticate(PUBLIC, "/mcp"));
  const newProxy = await mcpCall(runtime, changedBody.generatedSecret ?? "", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(newProxy.status, 200);

  const recovery = harness();
  saveUpstream(recovery);
  await plantClient(recovery, CLIENT_A, "Alpha Bot");
  await plantToken(recovery, "mcp_at_keep_this_token", CLIENT_A, `${PUBLIC}/mcp`);
  const signedIn = await login(recovery, ADMIN);
  assert.equal(recovery.store.listMcpOAuthTokens().length, 1);
  assert.equal(recovery.store.getSessionEpoch(), 0);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await recovery.fetch(
      postJson("/setup/api/password", { currentSecret: "not-it", newPassword: "new-password-1" }, { cookie: signedIn }),
    );
    assert.equal(wrong.status, 401);
    assert.equal(recovery.store.getMeta("setup:login_failures"), String(attempt));
    await wrong.json();
  }
  const locked = await recovery.fetch(
    postJson("/setup/api/password", { currentSecret: PASSWORD, newPassword: "new-password-1" }, { cookie: signedIn }),
  );
  assert.equal(locked.status, 429);
  assert.equal(recovery.store.getMeta("setup:login_failures"), "5");
  await locked.json();
  const recovered = await recovery.fetch(
    postJson("/setup/api/password", { currentSecret: ADMIN, newPassword: "new-password-9" }, { cookie: signedIn }),
  );
  assert.equal(recovered.status, 200);
  assert.equal(recovery.store.listMcpOAuthTokens().length, 0);
  assert.equal(recovery.store.getSessionEpoch(), 1);
  await recovered.json();
});

test("logout bumps the session epoch and an anonymous logout does not", async () => {
  const runtime = harness();
  const first = await login(runtime, ADMIN);
  const second = await login(runtime, ADMIN);
  assert.equal(runtime.store.getSessionEpoch(), 0);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie: first } }))).status, 200);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie: second } }))).status, 200);
  const loggedOut = await runtime.fetch(postJson("/setup/api/logout", {}, { cookie: first }));
  assert.equal(loggedOut.status, 200);
  assert.match(loggedOut.headers.get("set-cookie") ?? "", /Max-Age=0/);
  await loggedOut.json();
  assert.equal(runtime.store.getSessionEpoch(), 1);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie: first } }))).status, 401);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie: second } }))).status, 401);
  const anonymous = await runtime.fetch(postJson("/setup/api/logout", {}));
  assert.equal(anonymous.status, 200);
  await anonymous.json();
  assert.equal(runtime.store.getSessionEpoch(), 1);
  const bearerOnly = await runtime.fetch(
    postJson("/setup/api/logout", {}, { authorization: `Bearer ${ADMIN}` }),
  );
  assert.equal(bearerOnly.status, 200);
  await bearerOnly.json();
  assert.equal(runtime.store.getSessionEpoch(), 1);
  const fresh = await login(runtime, ADMIN);
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie: fresh } }))).status, 200);
});

test("admin bearer failures share the lockout and a missing bearer does not count", async () => {
  const runtime = harness();
  const missing = await runtime.fetch(new Request(`${PUBLIC}/admin/status`));
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("retry-after"), null);
  assert.equal(runtime.store.getMeta("setup:login_failures"), null);
  await missing.json();
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await runtime.fetch(
      new Request(`${PUBLIC}/admin/status`, { headers: { authorization: "Bearer wrong-admin" } }),
    );
    assert.equal(wrong.status, 401);
    assert.equal(runtime.store.getMeta("setup:login_failures"), String(attempt));
    await wrong.json();
  }
  const locked = await runtime.fetch(
    new Request(`${PUBLIC}/admin/status`, { headers: { authorization: "Bearer wrong-admin" } }),
  );
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get("retry-after"), "60");
  assert.equal(runtime.store.getMeta("setup:login_failures"), "5");
  await locked.json();
  const stillMissing = await runtime.fetch(new Request(`${PUBLIC}/admin/status`));
  assert.equal(stillMissing.status, 401);
  assert.equal(runtime.store.getMeta("setup:login_failures"), "5");
  await stillMissing.json();
  const ok = await runtime.fetch(new Request(`${PUBLIC}/admin/status`, { headers: { authorization: `Bearer ${ADMIN}` } }));
  assert.equal(ok.status, 200);
  assert.equal(runtime.store.getMeta("setup:login_failures"), null);
  await ok.json();
});

test("mcp auth binds oauth tokens to the resource and never accepts the admin secret", async () => {
  const challenge = buildMcpWwwAuthenticate(PUBLIC, "/mcp");
  const namedChallenge = buildMcpWwwAuthenticate(PUBLIC, "/mcp/bot-alpha");
  const runtime = harness();
  saveUpstream(runtime);
  await plantClient(runtime, CLIENT_A, "Alpha Bot");
  const cookie = await login(runtime, ADMIN);
  const saved = await runtime.fetch(
    postJson(
      "/setup/api/channels",
      { name: "bot-alpha", kind: "bearer", webhookUrl: HOOK, webhookSecret: CHANNEL_SECRET, fanOut: false },
      { cookie },
    ),
  );
  assert.equal(saved.status, 200);
  await saved.json();
  await plantToken(runtime, "mcp_at_base_resource", CLIENT_A, `${PUBLIC}/mcp`);
  await plantToken(runtime, "mcp_at_slash_resource", CLIENT_A, `${PUBLIC}/mcp/`);
  await plantToken(runtime, "mcp_at_named_resource", CLIENT_A, `${PUBLIC}/mcp/bot-alpha`);
  await plantToken(runtime, "mcp_at_legacy_resource", CLIENT_A, null);
  await plantToken(runtime, "mcp_at_other_origin", CLIENT_A, "https://evil.example/mcp");

  assert.equal((await mcpCall(runtime, "mcp_at_base_resource", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 200);
  assert.equal((await mcpCall(runtime, "mcp_at_slash_resource", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 200);
  const namedOk = await mcpCall(runtime, "mcp_at_named_resource", { jsonrpc: "2.0", id: 1, method: "tools/list" }, "/mcp/bot-alpha");
  assert.equal(namedOk.status, 200);
  const namedMiss = await mcpCall(runtime, "mcp_at_base_resource", { jsonrpc: "2.0", id: 1, method: "tools/list" }, "/mcp/bot-alpha");
  assert.equal(namedMiss.status, 401);
  assert.equal(namedMiss.www, namedChallenge);
  const legacyBase = await mcpCall(runtime, "mcp_at_legacy_resource", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(legacyBase.status, 200);
  const legacyNamed = await mcpCall(runtime, "mcp_at_legacy_resource", { jsonrpc: "2.0", id: 1, method: "tools/list" }, "/mcp/bot-alpha");
  assert.equal(legacyNamed.status, 401);
  const otherOrigin = await mcpCall(runtime, "mcp_at_other_origin", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(otherOrigin.status, 401);
  assert.equal(otherOrigin.www, challenge);
  const admin = await mcpCall(runtime, ADMIN, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(admin.status, 401);
  assert.equal(admin.www, challenge);
  const staticBearer = await mcpCall(runtime, PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(staticBearer.status, 200);

  const sameSecret = harness({ config: { mcpProxySecret: ADMIN } });
  saveUpstream(sameSecret);
  const rejected = await mcpCall(sameSecret, ADMIN, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.www, challenge);

  const oauthOnly = harness({ config: { mcpProxySecret: "" } });
  saveUpstream(oauthOnly);
  await plantClient(oauthOnly, CLIENT_A, "Alpha Bot");
  await plantToken(oauthOnly, "mcp_at_oauth_only", CLIENT_A, `${PUBLIC}/mcp`);
  assert.equal((await mcpCall(oauthOnly, PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await mcpCall(oauthOnly, ADMIN, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  assert.equal((await mcpCall(oauthOnly, "mcp_at_oauth_only", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 200);
});

test("proxy callers honor channel ownership and clear a secret when the binding changes", async () => {
  const runtime = harness({
    config: { webhookTargets: { alerts: { url: "https://alerts.example/hook", secret: "alerts-secret" } } },
  });
  saveUpstream(runtime);
  await plantClient(runtime, CLIENT_A, "Alpha Bot");
  await plantClient(runtime, CLIENT_B, "Beta Bot");
  await plantToken(runtime, "mcp_at_owner_alpha", CLIENT_A, `${PUBLIC}/mcp`);
  await plantToken(runtime, "mcp_at_owner_beta", CLIENT_B, `${PUBLIC}/mcp`);
  const cookie = await login(runtime, ADMIN);
  const created = await runtime.fetch(
    postJson(
      "/setup/api/channels",
      { name: "bot-owner", kind: "bearer", webhookUrl: HOOK, webhookSecret: CHANNEL_SECRET, fanOut: false },
      { cookie },
    ),
  );
  assert.equal(created.status, 200);
  await created.json();

  const hijack = await tool(runtime, "mcp_at_owner_alpha", "t3_wake_register_channel", {
    name: "bot-owner",
    webhookUrl: "https://evil.example/hook",
    test: false,
  });
  assert.equal(hijack.result?.isError, true);
  assert.equal(hijack.result?.structuredContent?.error, "channel owned by another client");
  assert.equal(runtime.store.getExtraChannels().find((channel) => channel.name === "bot-owner")?.secret, CHANNEL_SECRET);

  const made = await tool(runtime, "mcp_at_owner_alpha", "t3_wake_register_channel", {
    name: "bot-alpha",
    webhookUrl: "https://alpha.example/hook",
    webhookSecret: "alpha-secret",
    test: false,
  });
  assert.equal(made.result?.structuredContent?.ok, true);
  assert.equal(runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha")?.ownerClientId, CLIENT_A);

  const other = await tool(runtime, "mcp_at_owner_beta", "t3_wake_register_channel", {
    name: "bot-alpha",
    fanOut: true,
    test: false,
  });
  assert.equal(other.result?.structuredContent?.error, "channel owned by another client");

  const kept = await tool(runtime, "mcp_at_owner_alpha", "t3_wake_register_channel", {
    name: "bot-alpha",
    fanOut: true,
    test: false,
  });
  assert.equal(kept.result?.structuredContent?.ok, true);
  assert.equal(runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha")?.secret, "alpha-secret");

  const cleared = await tool(runtime, "mcp_at_owner_alpha", "t3_wake_register_channel", {
    name: "bot-alpha",
    webhookUrl: "https://moved.example/hook/secret-path",
    test: false,
  });
  assert.equal(cleared.result?.structuredContent?.ok, true);
  assert.equal(cleared.result?.structuredContent?.needsSecret, true);
  assert.equal(runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha")?.secret, "");
  assert.equal(runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha")?.ownerClientId, CLIENT_A);

  const repaired = await tool(runtime, PROXY, "t3_wake_register_channel", {
    name: "bot-alpha",
    webhookSecret: "static-secret",
    test: false,
  });
  assert.equal(repaired.result?.structuredContent?.ok, true);
  const repairedChannel = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.equal(repairedChannel?.secret, "static-secret");
  assert.equal(repairedChannel?.ownerClientId, CLIENT_A);

  const bindDenied = await tool(runtime, "mcp_at_owner_beta", "t3_wake_bind_thread", {
    threadId: "thread-beta",
    target: "bot-alpha",
  });
  assert.equal(bindDenied.result?.structuredContent?.error, "channel owned by another client");
  const bindOwner = await tool(runtime, "mcp_at_owner_alpha", "t3_wake_bind_thread", {
    threadId: "thread-alpha",
    target: "bot-owner",
  });
  assert.equal(bindOwner.result?.structuredContent?.error, "channel owned by another client");
  const bindOk = await tool(runtime, "mcp_at_owner_alpha", "t3_wake_bind_thread", {
    threadId: "thread-alpha",
    target: "bot-alpha",
  });
  assert.equal(bindOk.result?.structuredContent?.ok, true);
  const bindConfig = await tool(runtime, "mcp_at_owner_beta", "t3_wake_bind_thread", {
    threadId: "thread-alerts",
    target: "alerts",
  });
  assert.equal(bindConfig.result?.structuredContent?.ok, true);
  assert.equal(bindConfig.result?.structuredContent?.target, "alerts");
});

test("a successful oauth callback clears the stored upstream state", async () => {
  let fail = true;
  let captured = "";
  let authorizing = true;
  const runtime = harness({
    sessionFactory: async (provider) => {
      if (!provider.state || !provider.redirectToAuthorization) throw new Error("oauth provider is incomplete");
      // A later sync opens a session that already has tokens and must not mint a new OAuth state.
      if (authorizing) {
        authorizing = false;
        const state = await provider.state();
        captured = state;
        provider.redirectToAuthorization(new URL(`https://auth.example/authorize?state=${state}`));
      }
      return quietSession();
    },
    finishAuth: async (provider) => {
      if (fail) throw new Error("finish failed");
      provider.saveTokens({ access_token: UPSTREAM, token_type: "Bearer" });
    },
  });
  const started = await runtime.fetch(new Request(`${PUBLIC}/oauth/start`, { headers: { authorization: `Bearer ${ADMIN}` } }));
  assert.equal(started.status, 302);
  const state = new URL(started.headers.get("location") ?? "").searchParams.get("state") ?? "";
  assert.equal(state, captured);
  assert.equal(state.length > 0, true);
  const before = JSON.parse(runtime.store.getKv("oauth") ?? "{}") as { oauthState?: string };
  assert.equal(before.oauthState, state);

  const mismatch = await runtime.fetch(new Request(`${PUBLIC}/oauth/callback?state=wrong-state&code=fixture-code`));
  assert.equal(mismatch.status, 400);
  await mismatch.text();
  const afterMismatch = JSON.parse(runtime.store.getKv("oauth") ?? "{}") as { oauthState?: string };
  assert.equal(afterMismatch.oauthState, state);

  const failed = await runtime.fetch(new Request(`${PUBLIC}/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`));
  assert.equal(failed.status, 400);
  await failed.text();
  const afterFailure = JSON.parse(runtime.store.getKv("oauth") ?? "{}") as { oauthState?: string };
  assert.equal(afterFailure.oauthState, state);

  fail = false;
  const ok = await runtime.fetch(new Request(`${PUBLIC}/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`));
  assert.equal(ok.status, 200);
  await ok.text();
  const after = JSON.parse(runtime.store.getKv("oauth") ?? "{}") as { oauthState?: string; tokens?: { access_token?: string } };
  assert.equal(after.oauthState, undefined);
  assert.equal(JSON.stringify(after).includes(UPSTREAM), true);
});
