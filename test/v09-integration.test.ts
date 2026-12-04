import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import type { CfConfig } from "../src/cf/config.ts";
import { pkceS256Challenge } from "../src/cf/mcp-oauth-server.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { PollPage } from "../src/domain.ts";
import { generateWebhookSecret, signStandardWebhook } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "11111111-1111-4111-8111-111111111111";
const PUBLIC = "https://wake.example";
const T3 = "https://alpha.example/hook/upstream";
const REDIRECT = "https://alpha.example/hook/callback";
const HOOK = "https://alpha.example/hook";
const WHEN = "2026-12-04T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-alpha";
const PROXY = "proxy-alpha";
const UPSTREAM = "upstream-alpha";
const CHANNEL_SECRET = "secret-alpha";
const DENY = "t3_hidden_tool";
const ALPHA_VERIFIER = "verifier-alpha-verifier-alpha-verifier-alpha-verifier";
const BETA_VERIFIER = "verifier-beta-verifier-beta-verifier-beta-verifier-beta";
const RESOURCE = `${PUBLIC}/mcp`;
const CHALLENGE_HEADER = `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`;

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
      if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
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

type Hit = { url: string; method: string; headers: Record<string, string>; body: string };

type ToolResult = {
  result?: {
    isError?: boolean;
    tools?: Array<{ name?: string; description?: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }>;
    structuredContent?: Record<string, unknown>;
  };
};

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function recordingFetch(hits: Hit[], respond: (hit: Hit) => Response): FetchLike {
  return async (url, init) => {
    const hit: Hit = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    hits.push(hit);
    return respond(hit);
  };
}

const emptyPage: PollPage = { events: [], cursor: "cursor-1", hasMore: false, truncated: false, nextPollMs: null };

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: ENV,
    webhookUrl: HOOK,
    webhookSecret: "secret-default",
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
    reauthAlertEnabled: false,
    retentionDays: 30,
    enableMcpProxy: true,
    mcpProxySecret: PROXY,
    mcpProxyDenyTools: [DENY],
    ...overrides,
  };
}

function harness(options: {
  config?: Partial<CfConfig>;
  hits?: Hit[];
  respond?: (hit: Hit) => Response;
  now?: { ms: number };
  session?: BridgeSession;
} = {}): { runtime: WakeBridgeRuntime; hits: Hit[]; now: { ms: number } } {
  const hits = options.hits ?? [];
  const now = options.now ?? { ms: NOW };
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond ?? (() => new Response("ok", { status: 200 }))),
    clock: { now: () => now.ms, sleep: async () => undefined },
    sessionFactory: async () => options.session ?? quietSession(),
  });
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
  return { runtime, hits, now };
}

function quietSession(extra: Partial<BridgeSession> = {}): BridgeSession {
  return {
    listEvents: () => Promise.resolve([]),
    subscribe: () => Promise.resolve({ id: "sub", cursor: null, truncated: false }),
    poll: () => Promise.resolve(emptyPage),
    readThread: () => Promise.resolve({ available: false as const }),
    listThreads: () => Promise.resolve({ available: false as const }),
    close: () => Promise.resolve(),
    ...extra,
  };
}

function hiddenFields(html: string): URLSearchParams {
  const params = new URLSearchParams();
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    params.set(match[1] ?? "", match[2] ?? "");
  }
  return params;
}

function authorizeUrl(clientId: string, verifierChallenge: string, state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: verifierChallenge,
    code_challenge_method: "S256",
    state,
    scope: "mcp",
    resource: RESOURCE,
  });
  return `${PUBLIC}/mcp-oauth/authorize?${params.toString()}`;
}

async function registerClient(runtime: WakeBridgeRuntime, clientName: string): Promise<string> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }),
    }),
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as { client_id?: string; client_name?: string };
  assert.equal(body.client_name, clientName);
  assert.equal(typeof body.client_id, "string");
  return body.client_id ?? "";
}

async function postConsent(
  runtime: WakeBridgeRuntime,
  html: string,
  password: string | undefined,
  cookie?: string,
): Promise<Response> {
  const params = hiddenFields(html);
  params.set("decision", "approve");
  if (password !== undefined) params.set("password", password);
  return runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: PUBLIC,
        ...(cookie ? { cookie } : {}),
      },
      body: params.toString(),
    }),
  );
}

function sessionCookie(response: Response): string {
  const pair = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.match(pair, /^t3_wake_session=/);
  return pair;
}

function authorizationCode(response: Response): string {
  assert.equal(response.status, 302);
  const location = response.headers.get("location");
  assert.ok(location);
  const code = new URL(location).searchParams.get("code");
  assert.equal(typeof code, "string");
  assert.ok(code && code.length > 0);
  return code ?? "";
}

async function exchangeCode(
  runtime: WakeBridgeRuntime,
  clientId: string,
  code: string,
  verifier: string,
): Promise<{ access_token: string; refresh_token: string }> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        resource: RESOURCE,
      }).toString(),
    }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { access_token?: string; refresh_token?: string; token_type?: string };
  assert.equal(body.token_type, "Bearer");
  assert.equal(typeof body.access_token, "string");
  assert.equal(typeof body.refresh_token, "string");
  return { access_token: body.access_token ?? "", refresh_token: body.refresh_token ?? "" };
}

function mcp(body: unknown, token: string): Request {
  return new Request(`${PUBLIC}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("MCP OAuth 2.1 authorizes proxy clients and setup can revoke one client", async () => {
  const hits: Hit[] = [];
  const now = { ms: NOW };
  const { runtime } = harness({
    hits,
    now,
    respond: (hit) => {
      if (!hit.url.startsWith(T3)) return new Response("ok", { status: 200 });
      const rpc = JSON.parse(hit.body) as {
        id?: number | string;
        method?: string;
        params?: { name?: string };
      };
      if (rpc.method === "tools/list" || rpc.params?.name === undefined) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: {
              tools: [
                { name: "t3_thread_read", description: "read a thread" },
                { name: DENY, description: "hidden" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(rpc.params?.name, "t3_thread_launch");
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: {
            structuredContent: {
              threadId: "thread-alpha",
              environmentId: ENV,
              projectId: "proj-alpha",
              title: "alpha notes",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const denied = await runtime.fetch(
    new Request(`${PUBLIC}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("www-authenticate"), CHALLENGE_HEADER);
  assert.deepEqual(await denied.json(), { error: "unauthorized" });

  const protectedResource = await runtime.fetch(new Request(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`));
  assert.equal(protectedResource.status, 200);
  const resourceBody = (await protectedResource.json()) as { resource?: string; authorization_servers?: string[] };
  assert.equal(resourceBody.resource, RESOURCE);
  assert.deepEqual(resourceBody.authorization_servers, [PUBLIC]);

  const metadata = await runtime.fetch(new Request(`${PUBLIC}/.well-known/oauth-authorization-server`));
  assert.equal(metadata.status, 200);
  const metadataBody = (await metadata.json()) as {
    issuer?: string;
    authorization_endpoint?: string;
    token_endpoint?: string;
    registration_endpoint?: string;
  };
  assert.equal(metadataBody.issuer, PUBLIC);
  assert.equal(metadataBody.authorization_endpoint, `${PUBLIC}/mcp-oauth/authorize`);
  assert.equal(metadataBody.token_endpoint, `${PUBLIC}/mcp-oauth/token`);
  assert.equal(metadataBody.registration_endpoint, `${PUBLIC}/mcp-oauth/register`);

  const alphaId = await registerClient(runtime, "bot-alpha");
  const alphaChallenge = await pkceS256Challenge(ALPHA_VERIFIER);
  let html = await (await runtime.fetch(new Request(authorizeUrl(alphaId, alphaChallenge, "state-alpha")))).text();
  assert.match(html, /bot-alpha/);
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const wrong = await postConsent(runtime, html, "wrong-alpha");
    assert.equal(wrong.status, 401, `attempt ${attempt}`);
    html = await wrong.text();
    assert.match(html, /Incorrect password/);
  }
  const locked = await postConsent(runtime, html, "wrong-alpha");
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get("retry-after"), "60");
  html = await locked.text();
  const duringLock = await postConsent(runtime, html, ADMIN);
  assert.equal(duringLock.status, 302);
  assert.match(duringLock.headers.get("set-cookie") ?? "", /t3_wake_session=/);
  assert.ok(duringLock.headers.get("location"));
  await duringLock.text();

  now.ms += 60_000;
  html = await (await runtime.fetch(new Request(authorizeUrl(alphaId, alphaChallenge, "state-alpha")))).text();
  const approved = await postConsent(runtime, html, ADMIN);
  const alphaCode = authorizationCode(approved);
  assert.equal(new URL(approved.headers.get("location") ?? "").searchParams.get("state"), "state-alpha");
  const cookie = sessionCookie(approved);

  const betaId = await registerClient(runtime, "bot-beta");
  const betaChallenge = await pkceS256Challenge(BETA_VERIFIER);
  const betaPage = await runtime.fetch(
    new Request(authorizeUrl(betaId, betaChallenge, "state-beta"), { headers: { cookie } }),
  );
  assert.equal(betaPage.status, 200);
  const betaHtml = await betaPage.text();
  assert.match(betaHtml, /bot-beta/);
  assert.equal(betaHtml.includes('name="password"'), false);
  const betaApproved = await postConsent(runtime, betaHtml, undefined, cookie);
  const betaCode = authorizationCode(betaApproved);
  assert.equal(betaApproved.headers.get("set-cookie"), null);

  const alphaTokens = await exchangeCode(runtime, alphaId, alphaCode, ALPHA_VERIFIER);
  const replay = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: alphaCode,
        client_id: alphaId,
        redirect_uri: REDIRECT,
        code_verifier: ALPHA_VERIFIER,
        resource: RESOURCE,
      }).toString(),
    }),
  );
  assert.equal(replay.status, 400);
  assert.deepEqual(await replay.json(), { error: "invalid_grant" });
  const revokedByReplay = await runtime.fetch(
    mcp({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} }, alphaTokens.access_token),
  );
  assert.equal(revokedByReplay.status, 401);
  await revokedByReplay.json();
  const reauthPage = await runtime.fetch(
    new Request(authorizeUrl(alphaId, alphaChallenge, "state-alpha-2"), { headers: { cookie } }),
  );
  assert.equal(reauthPage.status, 200);
  const freshAlpha = await exchangeCode(
    runtime,
    alphaId,
    authorizationCode(await postConsent(runtime, await reauthPage.text(), undefined, cookie)),
    ALPHA_VERIFIER,
  );
  const betaTokens = await exchangeCode(runtime, betaId, betaCode, BETA_VERIFIER);

  hits.length = 0;
  const listed = await runtime.fetch(
    mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, freshAlpha.access_token),
  );
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as ToolResult;
  const names = (listedBody.result?.tools ?? []).map((tool) => tool.name);
  assert.deepEqual(names, [
    "t3_thread_read",
    "t3_wake_register_channel",
    "t3_wake_bind_thread",
    "t3_wake_inbox",
    "t3_wake_ack",
    "t3_wake_status",
  ]);
  const registerTool = listedBody.result?.tools?.find((tool) => tool.name === "t3_wake_register_channel");
  assert.equal(typeof registerTool?.inputSchema?.properties?.projectIds, "object");
  assert.equal(typeof registerTool?.inputSchema?.properties?.titlePrefixes, "object");
  assert.match(registerTool?.description ?? "", /projectIds/);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url.startsWith(T3), true);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${UPSTREAM}`);
  assert.equal(hits[0]?.headers.authorization?.includes(freshAlpha.access_token), false);

  hits.length = 0;
  const registered = await runtime.fetch(
    mcp(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "t3_wake_register_channel",
          arguments: {
            name: "bot-alpha",
            webhookUrl: HOOK,
            webhookSecret: CHANNEL_SECRET,
            projectIds: ["proj-alpha"],
            titlePrefixes: ["[alpha]"],
          },
        },
      },
      freshAlpha.access_token,
    ),
  );
  assert.equal(registered.status, 200);
  const registeredText = await registered.text();
  const registeredBody = JSON.parse(registeredText) as ToolResult;
  const channel = registeredBody.result?.structuredContent?.channel as
    | { name?: string; projectIds?: string[]; titlePrefixes?: string[] }
    | undefined;
  assert.equal(registeredBody.result?.structuredContent?.ok, true);
  assert.equal(channel?.name, "bot-alpha");
  assert.deepEqual(channel?.projectIds, ["proj-alpha"]);
  assert.deepEqual(channel?.titlePrefixes, ["[alpha]"]);
  assert.deepEqual(registeredBody.result?.structuredContent?.ping, { outcome: "accepted" });
  assert.equal(registeredText.includes(CHANNEL_SECRET), false);
  assert.equal(hits.some((hit) => hit.url === HOOK), true);
  assert.equal(hits.some((hit) => hit.url.startsWith(T3)), false);
  const stored = runtime.store.getExtraChannels().find((item) => item.name === "bot-alpha");
  assert.deepEqual(stored?.projectIds, ["proj-alpha"]);
  assert.deepEqual(stored?.titlePrefixes, ["[alpha]"]);

  hits.length = 0;
  const launched = await runtime.fetch(
    mcp(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "t3_thread_launch", arguments: { title: "alpha notes", projectId: "proj-alpha" } },
      },
      freshAlpha.access_token,
    ),
  );
  assert.equal(launched.status, 200);
  await launched.text();
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${UPSTREAM}`);
  const registration = runtime.store.listRegistrations().find((row) => row.threadId === "thread-alpha");
  assert.ok(registration);
  assert.equal(registration?.environmentId, ENV);
  assert.equal(registration?.projectId, "proj-alpha");

  hits.length = 0;
  const staticCall = await runtime.fetch(mcp({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }, PROXY));
  assert.equal(staticCall.status, 200);
  await staticCall.text();
  assert.equal(hits[0]?.headers.authorization, `Bearer ${UPSTREAM}`);

  const stateResponse = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/state`, { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(stateResponse.status, 200);
  const stateText = await stateResponse.text();
  const state = JSON.parse(stateText) as {
    oauthClients?: Array<Record<string, unknown>>;
  };
  const clients = state.oauthClients ?? [];
  assert.deepEqual(
    clients.map((client) => client.clientName),
    ["bot-alpha", "bot-beta"],
  );
  for (const client of clients) {
    assert.deepEqual(Object.keys(client).sort(), ["clientId", "clientName", "createdAt", "lastUsedAt", "tokenCount"]);
    assert.equal(client.tokenCount, 1);
    assert.equal(typeof client.createdAt, "string");
    assert.equal(typeof client.lastUsedAt, "string");
  }
  for (const secret of [ADMIN, PROXY, UPSTREAM, CHANNEL_SECRET, alphaTokens.access_token, alphaTokens.refresh_token, freshAlpha.access_token, freshAlpha.refresh_token, betaTokens.access_token, betaTokens.refresh_token, REDIRECT]) {
    assert.equal(stateText.includes(secret), false, secret);
  }

  const alphaClientId = String(clients[0]?.clientId);
  const revoked = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/oauth/revoke`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN}`,
        "content-type": "application/json",
        origin: PUBLIC,
      },
      body: JSON.stringify({ clientId: alphaClientId }),
    }),
  );
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { ok: true, revokedTokens: 1 });

  const alphaRejected = await runtime.fetch(
    mcp({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, freshAlpha.access_token),
  );
  assert.equal(alphaRejected.status, 401);
  assert.deepEqual(await alphaRejected.json(), { error: "unauthorized" });
  const refreshRejected = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: freshAlpha.refresh_token,
        client_id: alphaId,
      }).toString(),
    }),
  );
  assert.equal(refreshRejected.status, 400);
  assert.deepEqual(await refreshRejected.json(), { error: "invalid_grant" });

  const betaStill = await runtime.fetch(
    mcp({ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} }, betaTokens.access_token),
  );
  assert.equal(betaStill.status, 200);
  await betaStill.text();
  const after = (await (
    await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { authorization: `Bearer ${ADMIN}` } }))
  ).json()) as { oauthClients?: Array<{ clientName?: string; tokenCount?: number }> };
  assert.deepEqual(
    (after.oauthClients ?? []).map((client) => ({ name: client.clientName, tokenCount: client.tokenCount })),
    [
      { name: "bot-alpha", tokenCount: 0 },
      { name: "bot-beta", tokenCount: 1 },
    ],
  );
});

test("extra channel routing rules select the wake target ahead of the default channel", async () => {
  const hits: Hit[] = [];
  let pollPage: PollPage = emptyPage;
  const { runtime } = harness({
    hits,
    config: { enableMcpProxy: false, ingressMode: "poll", mcpProxySecret: "", mcpProxyDenyTools: [] },
    session: quietSession({
      listEvents: () =>
        Promise.resolve([
          { name: "thread.run_settled", delivery: ["poll"] },
          { name: "thread.needs_input", delivery: ["poll"] },
        ]),
      poll: (request) => Promise.resolve(request.name === "thread.run_settled" && request.cursor === null ? pollPage : emptyPage),
    }),
  });
  assert.equal((await runtime.fetch(new Request(`${PUBLIC}/mcp`, { method: "POST" }))).status, 404);

  const setup = (path: string, body: unknown) =>
    runtime.fetch(
      new Request(`${PUBLIC}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ADMIN}`,
          "content-type": "application/json",
          origin: PUBLIC,
        },
        body: JSON.stringify(body),
      }),
    );
  const alpha = await setup("/setup/api/channels", {
    name: "bot-alpha",
    kind: "bearer",
    url: `${HOOK}/bot-alpha`,
    secret: "secret-alpha",
    fanOut: false,
    projectIds: ["proj-alpha"],
  });
  assert.equal(alpha.status, 200);
  const beta = await setup("/setup/api/channels", {
    name: "bot-beta",
    kind: "bearer",
    url: `${HOOK}/bot-beta`,
    secret: "secret-beta",
    fanOut: false,
    titlePrefixes: ["[beta]"],
  });
  assert.equal(beta.status, 200);
  const gamma = await setup("/setup/api/channels", {
    name: "bot-gamma",
    kind: "bearer",
    url: `${HOOK}/bot-gamma`,
    secret: "secret-gamma",
    fanOut: false,
  });
  assert.equal(gamma.status, 200);

  const register = (body: Record<string, unknown>) =>
    runtime.fetch(
      new Request(`${PUBLIC}/admin/register`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
        body: JSON.stringify({ environmentId: ENV, ...body }),
      }),
    );
  assert.equal((await register({ threadId: "thread-alpha", projectId: "proj-alpha", title: "alpha notes" })).status, 200);
  assert.equal((await register({ threadId: "thread-beta", title: "[BETA] Fix bug" })).status, 200);
  assert.equal(
    (
      await register({
        threadId: "thread-override",
        projectId: "proj-alpha",
        title: "[BETA] Fix bug",
        webhookTarget: "bot-gamma",
      })
    ).status,
    200,
  );
  assert.equal((await register({ threadId: "thread-default", title: "Fix bug" })).status, 200);
  assert.equal((await register({ threadId: "thread-poll", projectId: "proj-alpha" })).status, 200);
  for (const response of [alpha, beta, gamma]) await response.text().catch(() => undefined);

  const secret = generateWebhookSecret();
  runtime.store.setSigningSecret(secret);
  const deliver = async (eventId: string, threadId: string, runId: string, projectId?: string) => {
    const event = {
      eventId,
      name: "thread.run_settled",
      timestamp: WHEN,
      data: {
        threadId,
        runId,
        outcome: "completed",
        occurredAt: WHEN,
        environmentId: ENV,
        ...(projectId ? { projectId } : {}),
      },
    };
    const raw = JSON.stringify(event);
    const timestampSec = Math.floor(NOW / 1000);
    const signature = await signStandardWebhook({ secret, webhookId: eventId, timestampSec, rawBody: raw });
    hits.length = 0;
    const response = await runtime.fetch(
      new Request(`${PUBLIC}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": String(timestampSec),
          "webhook-signature": signature,
        },
        body: raw,
      }),
    );
    assert.equal(response.status, 200);
    await response.text();
    return hits.map((hit) => hit.url);
  };

  assert.deepEqual(await deliver("evt-alpha", "thread-alpha", "run-alpha", "proj-alpha"), [`${HOOK}/bot-alpha`]);
  assert.deepEqual(await deliver("evt-beta", "thread-beta", "run-beta"), [`${HOOK}/bot-beta`]);
  assert.deepEqual(await deliver("evt-override", "thread-override", "run-override", "proj-alpha"), [`${HOOK}/bot-gamma`]);
  assert.deepEqual(await deliver("evt-default", "thread-default", "run-default"), [HOOK]);

  pollPage = {
    events: [
      {
        eventId: "evt-poll",
        timestamp: WHEN,
        data: {
          threadId: "thread-poll",
          runId: "run-poll",
          outcome: "completed",
          occurredAt: WHEN,
          environmentId: ENV,
          projectId: "proj-alpha",
        },
      },
    ],
    cursor: "cursor-poll",
    hasMore: false,
    truncated: false,
    nextPollMs: null,
  };
  hits.length = 0;
  const sync = await runtime.syncTick();
  assert.equal(sync.ingress, "poll");
  assert.deepEqual(hits.map((hit) => hit.url), [`${HOOK}/bot-alpha`]);
});
