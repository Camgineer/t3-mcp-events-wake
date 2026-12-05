import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MCP_OAUTH_ACCESS_TTL_SEC,
  MCP_OAUTH_CODE_TTL_SEC,
  MCP_OAUTH_DEFAULT_SCOPE,
  MCP_OAUTH_MAX_CLIENTS,
  MCP_OAUTH_REFRESH_TTL_SEC,
  MCP_OAUTH_REGISTER_LIMIT,
  MCP_OAUTH_REGISTER_WINDOW_MS,
  buildMcpWwwAuthenticate,
  handleMcpOAuthRequest,
  isMcpOAuthPath,
  pkceS256Challenge,
  sha256Hex,
  verifyMcpOAuthAccessToken,
  type McpOAuthHandlerOptions,
  type McpOAuthStore,
  type OAuthAuthCodeRecord,
  type OAuthClientRecord,
  type OAuthRefreshRecord,
  type OAuthSpentRecord,
  type OAuthTokenRecord,
  type RegistrationSlot,
  type SetupPasswordResult,
} from "../src/cf/mcp-oauth-server.ts";

const ISSUER = "https://wake.example";
const REDIRECT = "https://client.example/callback";
const NOW = Date.parse("2026-12-04T00:00:00.000Z");
const SECRET = "csrf-secret-for-tests";
const PASSWORD = "setup-password";
const SESSION_COOKIE = "t3_wake_session=session-token; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=3600";
const VERIFIER = "a".repeat(50);
const WRONG_VERIFIER = "b".repeat(50);
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

const OAUTH_PATHS = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/mcp/bot-alpha",
  "/.well-known/oauth-authorization-server",
  "/mcp-oauth/register",
  "/mcp-oauth/authorize",
  "/mcp-oauth/token",
  "/mcp-oauth/revoke",
];

class MemoryOAuthStore implements McpOAuthStore {
  readonly clients = new Map<string, OAuthClientRecord>();
  readonly codes = new Map<string, OAuthAuthCodeRecord>();
  readonly tokens = new Map<string, OAuthTokenRecord>();
  readonly refreshes = new Map<string, OAuthRefreshRecord>();
  readonly spent = new Map<string, OAuthSpentRecord>();
  private registerHits: number[] = [];

  saveMcpOAuthClient(client: OAuthClientRecord): void {
    this.clients.set(client.clientId, { ...client, redirectUris: [...client.redirectUris] });
  }

  getMcpOAuthClient(clientId: string): OAuthClientRecord | undefined {
    const client = this.clients.get(clientId);
    return client ? { ...client, redirectUris: [...client.redirectUris] } : undefined;
  }

  listMcpOAuthClients(): OAuthClientRecord[] {
    return [...this.clients.values()].map((client) => ({ ...client, redirectUris: [...client.redirectUris] }));
  }

  deleteMcpOAuthClient(clientId: string): boolean {
    for (const [hash, record] of this.spent) {
      if (record.clientId === clientId) this.spent.delete(hash);
    }
    return this.clients.delete(clientId);
  }

  saveMcpOAuthCode(record: OAuthAuthCodeRecord): void {
    this.codes.set(record.codeHash, { ...record });
  }

  consumeMcpOAuthCode(codeHash: string, nowMs: number): OAuthAuthCodeRecord | undefined {
    const record = this.codes.get(codeHash);
    if (!record) return undefined;
    this.codes.delete(codeHash);
    if (record.expiresAt <= nowMs) return undefined;
    return { ...record };
  }

  saveMcpOAuthToken(record: OAuthTokenRecord): void {
    this.tokens.set(record.tokenId, { ...record });
  }

  getMcpOAuthTokenByHash(tokenHash: string): OAuthTokenRecord | undefined {
    for (const record of this.tokens.values()) {
      if (record.tokenHash === tokenHash) return { ...record };
    }
    return undefined;
  }

  touchMcpOAuthToken(tokenId: string, nowMs: number): void {
    const record = this.tokens.get(tokenId);
    if (record) record.lastUsedAt = nowMs;
  }

  listMcpOAuthTokens(): OAuthTokenRecord[] {
    return [...this.tokens.values()].map((record) => ({ ...record }));
  }

  revokeMcpOAuthToken(tokenId: string): boolean {
    return this.tokens.delete(tokenId);
  }

  revokeMcpOAuthTokenByHash(tokenHash: string): boolean {
    for (const [tokenId, record] of this.tokens) {
      if (record.tokenHash === tokenHash) return this.tokens.delete(tokenId);
    }
    return false;
  }

  revokeMcpOAuthTokensByClient(clientId: string): number {
    let count = 0;
    for (const [tokenId, record] of this.tokens) {
      if (record.clientId !== clientId) continue;
      this.tokens.delete(tokenId);
      count += 1;
    }
    return count;
  }

  saveMcpOAuthRefresh(record: OAuthRefreshRecord): void {
    this.refreshes.set(record.tokenId, { ...record });
  }

  consumeMcpOAuthRefresh(tokenHash: string, nowMs: number): OAuthRefreshRecord | undefined {
    for (const [tokenId, record] of this.refreshes) {
      if (record.tokenHash !== tokenHash) continue;
      this.refreshes.delete(tokenId);
      if (record.expiresAt <= nowMs) return undefined;
      return { ...record };
    }
    return undefined;
  }

  revokeMcpOAuthRefreshByHash(tokenHash: string): boolean {
    for (const [tokenId, record] of this.refreshes) {
      if (record.tokenHash === tokenHash) return this.refreshes.delete(tokenId);
    }
    return false;
  }

  revokeMcpOAuthRefreshesByClient(clientId: string): number {
    let count = 0;
    for (const [tokenId, record] of this.refreshes) {
      if (record.clientId !== clientId) continue;
      this.refreshes.delete(tokenId);
      count += 1;
    }
    return count;
  }

  listMcpOAuthRefreshes(): OAuthRefreshRecord[] {
    return [...this.refreshes.values()].map((record) => ({ ...record }));
  }

  noteMcpOAuthSpent(record: OAuthSpentRecord): void {
    this.spent.set(record.tokenHash, { ...record });
  }

  findMcpOAuthSpent(tokenHash: string): OAuthSpentRecord | undefined {
    const record = this.spent.get(tokenHash);
    return record ? { ...record } : undefined;
  }

  revokeMcpOAuthFamily(clientId: string, familyId: string): void {
    for (const [tokenId, record] of this.tokens) {
      if (record.clientId === clientId && record.familyId === familyId) this.tokens.delete(tokenId);
    }
    for (const [tokenId, record] of this.refreshes) {
      if (record.clientId === clientId && record.familyId === familyId) this.refreshes.delete(tokenId);
    }
  }

  consumeRegistrationSlot(nowMs: number): RegistrationSlot {
    const windowStart = nowMs - MCP_OAUTH_REGISTER_WINDOW_MS;
    this.registerHits = this.registerHits.filter((at) => at >= windowStart);
    if (this.registerHits.length >= MCP_OAUTH_REGISTER_LIMIT) {
      const oldest = this.registerHits[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + MCP_OAUTH_REGISTER_WINDOW_MS - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    this.registerHits.push(nowMs);
    return { allowed: true };
  }

  pruneExpiredMcpOAuth(nowMs: number): void {
    for (const [hash, record] of this.codes) {
      if (record.expiresAt <= nowMs) this.codes.delete(hash);
    }
    for (const [tokenId, record] of this.tokens) {
      if (record.expiresAt <= nowMs) this.tokens.delete(tokenId);
    }
    for (const [tokenId, record] of this.refreshes) {
      if (record.expiresAt <= nowMs) this.refreshes.delete(tokenId);
    }
    for (const [hash, record] of this.spent) {
      if (record.expiresAt != null && record.expiresAt <= nowMs) this.spent.delete(hash);
    }
  }
}

type HandlerExtras = {
  store?: McpOAuthStore;
  nowMs?: number;
  proxyEnabled?: boolean;
  publicBaseUrl?: string;
  isSetupInitialized?: boolean;
  isSetupAuthorized?: () => Promise<boolean>;
  verifySetupPassword?: (password: string) => Promise<SetupPasswordResult>;
  denyTools?: readonly string[];
  extraTargets?: readonly string[];
  csrfSecret?: () => string;
  log?: (line: string) => void;
};

function call(request: Request, extras: HandlerExtras = {}): Promise<Response> {
  const options: McpOAuthHandlerOptions = {
    request,
    url: new URL(request.url),
    publicBaseUrl: extras.publicBaseUrl ?? ISSUER,
    proxyEnabled: extras.proxyEnabled ?? true,
    store: extras.store ?? new MemoryOAuthStore(),
    nowMs: extras.nowMs ?? NOW,
    isSetupInitialized: extras.isSetupInitialized ?? true,
    isSetupAuthorized: extras.isSetupAuthorized ?? (async () => false),
    verifySetupPassword: extras.verifySetupPassword ?? (async () => ({ ok: false })),
    csrfSecret: extras.csrfSecret ?? (() => SECRET),
    denyTools: extras.denyTools ?? [],
    extraTargets: extras.extraTargets,
    ...(extras.log ? { log: extras.log } : {}),
  };
  return handleMcpOAuthRequest(options);
}

function get(path: string, headers?: Record<string, string>): Request {
  return new Request(`${ISSUER}${path}`, { method: "GET", headers });
}

function postForm(path: string, fields: Record<string, string>, options?: { origin?: string | null; contentType?: string }): Request {
  const headers = new Headers({ "content-type": options?.contentType ?? "application/x-www-form-urlencoded" });
  if (options?.origin !== null) headers.set("origin", options?.origin ?? ISSUER);
  return new Request(`${ISSUER}${path}`, { method: "POST", headers, body: new URLSearchParams(fields).toString() });
}

function postJson(path: string, body: unknown): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ISSUER },
    body: JSON.stringify(body),
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  assert.equal(typeof body, "object");
  assert.notEqual(body, null);
  assert.equal(Array.isArray(body), false);
  return body as Record<string, unknown>;
}

function decodeHtml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function hiddenFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    const name = match[1];
    const value = match[2];
    if (name === undefined || value === undefined) continue;
    fields[name] = decodeHtml(value);
  }
  return fields;
}

function authorizePath(params: Record<string, string>): string {
  const url = new URL(`${ISSUER}/mcp-oauth/authorize`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return `${url.pathname}${url.search}`;
}

async function registerClient(
  store: MemoryOAuthStore,
  body: Record<string, unknown>,
  nowMs = NOW,
): Promise<Record<string, unknown>> {
  const response = await call(postJson("/mcp-oauth/register", body), { store, nowMs });
  assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  return readJson(response);
}

function passwordChecker(options?: { lockAfter?: number }): {
  check: (password: string) => Promise<SetupPasswordResult>;
  calls: string[];
} {
  const calls: string[] = [];
  const lockAfter = options?.lockAfter ?? Number.POSITIVE_INFINITY;
  return {
    calls,
    check: (password) => {
      calls.push(password);
      if (calls.length >= lockAfter) return Promise.resolve({ ok: false, lockedRetryAfterSec: 42 });
      if (password === PASSWORD) return Promise.resolve({ ok: true, setCookie: SESSION_COOKIE });
      return Promise.resolve({ ok: false });
    },
  };
}

async function consentHtml(
  store: MemoryOAuthStore,
  clientId: string,
  challenge: string,
  extras: HandlerExtras & { params?: Record<string, string>; headers?: Record<string, string> } = {},
): Promise<{ response: Response; html: string; fields: Record<string, string> }> {
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "a b&c",
    ...extras.params,
  };
  const { params: _params, headers, ...handler } = extras;
  const response = await call(get(authorizePath(params), headers), { store, ...handler });
  const html = await response.text();
  return { response, html, fields: hiddenFields(html) };
}

test("sha256Hex and PKCE S256 match known vectors without padding", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  assert.equal(await pkceS256Challenge(verifier), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.equal((await pkceS256Challenge(verifier)).includes("="), false);
});

test("buildMcpWwwAuthenticate points at the protected-resource metadata URL", () => {
  assert.equal(
    buildMcpWwwAuthenticate("https://wake.example", "/mcp"),
    'Bearer resource_metadata="https://wake.example/.well-known/oauth-protected-resource/mcp"',
  );
  assert.equal(
    buildMcpWwwAuthenticate("https://wake.example/", "/mcp/bot-alpha"),
    'Bearer resource_metadata="https://wake.example/.well-known/oauth-protected-resource/mcp/bot-alpha"',
  );
  assert.equal(
    buildMcpWwwAuthenticate("https://wake.example", "/setup"),
    'Bearer resource_metadata="https://wake.example/.well-known/oauth-protected-resource"',
  );
  assert.equal(buildMcpWwwAuthenticate("http://wake.example", "/mcp"), "Bearer");
  assert.equal(buildMcpWwwAuthenticate("https://user:pass@wake.example/mcp", "/mcp"), "Bearer");
  assert.equal(buildMcpWwwAuthenticate("not a url", "/mcp"), "Bearer");
});

test("isMcpOAuthPath matches only the authorization-server routes", () => {
  for (const path of OAUTH_PATHS) assert.equal(isMcpOAuthPath(path), true, path);
  for (const path of [
    "/mcp",
    "/mcp/bot-alpha",
    "/setup",
    "/.well-known/oauth-protected-resource/mcp/",
    "/.well-known/oauth-protected-resource/mcp/bad/extra",
    "/.well-known/oauth-protected-resource/mcp/has space",
    "/.well-known/oauth-authorization-server/",
    "/mcp-oauth/authorize/extra",
    "/mcp-oauth/token/extra",
  ]) {
    assert.equal(isMcpOAuthPath(path), false, path);
  }
});

test("protected-resource and authorization-server metadata advertise this issuer", async () => {
  const store = new MemoryOAuthStore();
  const cases = [
    ["/.well-known/oauth-protected-resource", `${ISSUER}/mcp`],
    ["/.well-known/oauth-protected-resource/mcp", `${ISSUER}/mcp`],
    ["/.well-known/oauth-protected-resource/mcp/bot-alpha", `${ISSUER}/mcp/bot-alpha`],
  ] as const;
  for (const [path, resource] of cases) {
    const response = await call(get(path), { store });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await readJson(response), {
      resource,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: [MCP_OAUTH_DEFAULT_SCOPE],
    });
  }
  const metadata = await call(get("/.well-known/oauth-authorization-server"), { store });
  assert.equal(metadata.headers.get("cache-control"), "no-store");
  assert.deepEqual(await readJson(metadata), {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/mcp-oauth/authorize`,
    token_endpoint: `${ISSUER}/mcp-oauth/token`,
    registration_endpoint: `${ISSUER}/mcp-oauth/register`,
    revocation_endpoint: `${ISSUER}/mcp-oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp"],
    revocation_endpoint_auth_methods_supported: ["none"],
  });
  const slashed = await call(get("/.well-known/oauth-authorization-server"), { publicBaseUrl: "https://wake.example/" });
  assert.equal((await readJson(slashed)).issuer, ISSUER);
  const overridden = await readJson(await call(get("/.well-known/oauth-authorization-server"), { publicBaseUrl: "https://client.example" }));
  assert.equal(overridden.issuer, "https://client.example");
  assert.equal(overridden.authorization_endpoint, "https://client.example/mcp-oauth/authorize");
  const insecure = await call(get("/.well-known/oauth-authorization-server"), { publicBaseUrl: "http://wake.example" });
  assert.equal((await readJson(insecure)).issuer, ISSUER);
});

test("CORS preflight is 204 on metadata, register, token, and revoke", async () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/mcp-oauth/register",
    "/mcp-oauth/token",
    "/mcp-oauth/revoke",
  ]) {
    const response = await call(new Request(`${ISSUER}${path}`, { method: "OPTIONS" }));
    assert.equal(response.status, 204, path);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
    assert.equal(response.headers.get("access-control-allow-headers"), "authorization, content-type, mcp-protocol-version");
    assert.equal(await response.text(), "");
  }
  const authorize = await call(new Request(`${ISSUER}/mcp-oauth/authorize`, { method: "OPTIONS" }));
  assert.equal(authorize.status, 405);
  assert.equal(authorize.headers.get("allow"), "GET, POST");
});

test("a disabled MCP proxy returns 404 on every OAuth route", async () => {
  for (const path of OAUTH_PATHS) {
    for (const method of ["GET", "POST", "OPTIONS"]) {
      const response = await call(new Request(`${ISSUER}${path}`, { method }), { proxyEnabled: false });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.match(response.headers.get("content-type") ?? "", /application\/json/);
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(await readJson(response), { error: "not found" });
    }
  }
});

test("dynamic client registration accepts https, loopback, and private-use schemes", async () => {
  const store = new MemoryOAuthStore();
  const redirects = [
    REDIRECT,
    "https://client.example/callback/extra",
    "http://localhost/callback",
    "http://127.0.0.1:8787/callback",
    "http://[::1]/callback",
    "grokbot://callback",
  ];
  const created = await registerClient(store, { client_name: "  bot-alpha  ", redirect_uris: redirects });
  assert.equal(created.client_name, "bot-alpha");
  assert.deepEqual(created.redirect_uris, redirects);
  assert.deepEqual(created.grant_types, ["authorization_code", "refresh_token"]);
  assert.deepEqual(created.response_types, ["code"]);
  assert.equal(created.token_endpoint_auth_method, "none");
  assert.match(String(created.client_id), /^mcpc_[0-9a-f]{32}$/);
  assert.equal(created.client_id_issued_at, Math.floor(NOW / 1000));
  assert.equal(store.clients.size, 1);

  const fallback = await registerClient(store, { redirect_uris: [REDIRECT], client_name: "   " }, NOW + 1);
  assert.equal(fallback.client_name, "MCP Client");

  const eight = Array.from({ length: 8 }, (_, index) => `https://client.example/callback/${index}`);
  const capped = await registerClient(store, { client_name: "bot-beta", redirect_uris: eight }, NOW + 2);
  assert.deepEqual(capped.redirect_uris, eight);
});

test("dynamic client registration rejects unsafe redirect URIs and bad metadata", async () => {
  const store = new MemoryOAuthStore();
  const rejected = [
    [],
    ["javascript:alert(1)"],
    ["JavaScript:alert(1)"],
    ["data:text/html,hi"],
    ["vbscript:msgbox(1)"],
    ["file:///tmp/callback"],
    ["blob:https://client.example/id"],
    ["about:blank"],
    ["https://user:pass@client.example/callback"],
    ["http://user@localhost/callback"],
    ["http://client.example/callback"],
    ["http://localhost.client.example/callback"],
    ["https://client.example/callback extra"],
    [REDIRECT, REDIRECT],
    Array.from({ length: 9 }, (_, index) => `https://client.example/callback/${index}`),
    REDIRECT,
  ];
  for (const redirectUris of rejected) {
    const response = await call(postJson("/mcp-oauth/register", { client_name: "bot-alpha", redirect_uris: redirectUris }), { store });
    assert.equal(response.status, 400, JSON.stringify(redirectUris));
    assert.equal((await readJson(response)).error, "invalid_redirect_uri");
  }
  const longName = await call(postJson("/mcp-oauth/register", { client_name: "b".repeat(121), redirect_uris: [REDIRECT] }), { store });
  assert.equal(longName.status, 400);
  assert.equal((await readJson(longName)).error, "invalid_client_metadata");
  const notJson = await call(postForm("/mcp-oauth/register", { client_name: "bot-alpha" }), { store });
  assert.equal(notJson.status, 400);
  assert.equal(store.clients.size, 0);
  const wrongMethod = await call(get("/mcp-oauth/register"), { store });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST, OPTIONS");
});

test("registration evicts the oldest idle client and refuses when every client is active", async () => {
  const store = new MemoryOAuthStore();
  const ids: string[] = [];
  for (let index = 0; index < MCP_OAUTH_MAX_CLIENTS; index += 1) {
    const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: [REDIRECT] }, NOW + index);
    ids.push(String(created.client_id));
  }
  assert.equal(store.clients.size, 64);
  const invalid = await call(postJson("/mcp-oauth/register", { redirect_uris: [] }), { store, nowMs: NOW + 64 });
  assert.equal(invalid.status, 400);
  assert.equal(store.clients.size, 64);

  store.saveMcpOAuthToken({
    tokenId: "mcp_tid_active",
    tokenHash: "hash-active",
    clientId: ids[0] ?? "",
    clientName: "bot-alpha",
    scope: "mcp",
    resource: null,
    expiresAt: NOW + 64 + 60_000,
    createdAt: NOW,
    lastUsedAt: NOW,
  });
  store.saveMcpOAuthToken({
    tokenId: "mcp_tid_expired",
    tokenHash: "hash-expired",
    clientId: ids[1] ?? "",
    clientName: "bot-alpha",
    scope: "mcp",
    resource: null,
    expiresAt: NOW + 64,
    createdAt: NOW,
    lastUsedAt: NOW,
  });
  store.saveMcpOAuthRefresh({
    tokenId: "mcp_rtid_idle",
    tokenHash: "hash-refresh",
    clientId: ids[1] ?? "",
    clientName: "bot-alpha",
    scope: "mcp",
    resource: null,
    expiresAt: NOW + 64 + 60_000,
    createdAt: NOW,
  });
  const evicted = await registerClient(store, { client_name: "bot-beta", redirect_uris: [REDIRECT] }, NOW + 64);
  assert.equal(store.clients.size, 64);
  assert.ok(store.getMcpOAuthClient(ids[0] ?? ""));
  assert.ok(store.getMcpOAuthClient(ids[1] ?? ""));
  assert.equal(store.getMcpOAuthClient(ids[2] ?? ""), undefined);
  assert.equal(store.getMcpOAuthClient(String(evicted.client_id))?.clientName, "bot-beta");
  assert.equal(store.refreshes.size, 1);
  assert.equal(store.tokens.size, 1);
  assert.equal(store.tokens.get("mcp_tid_active")?.clientId, ids[0]);
  assert.equal(store.tokens.has("mcp_tid_expired"), false);

  const blockedStore = new MemoryOAuthStore();
  const activeIds: string[] = [];
  for (let index = 0; index < MCP_OAUTH_MAX_CLIENTS; index += 1) {
    const created = await registerClient(blockedStore, { client_name: "bot-alpha", redirect_uris: [REDIRECT] }, NOW + index);
    activeIds.push(String(created.client_id));
    blockedStore.saveMcpOAuthToken({
      tokenId: `mcp_tid_${index}`,
      tokenHash: `hash-${index}`,
      clientId: String(created.client_id),
      clientName: "bot-alpha",
      scope: "mcp",
      resource: null,
      expiresAt: NOW + MCP_OAUTH_MAX_CLIENTS + 60_000,
      createdAt: NOW + index,
      lastUsedAt: NOW + index,
    });
  }
  const blocked = await call(postJson("/mcp-oauth/register", { client_name: "bot-beta", redirect_uris: [REDIRECT] }), {
    store: blockedStore,
    nowMs: NOW + MCP_OAUTH_MAX_CLIENTS,
  });
  assert.equal(blocked.status, 429);
  assert.equal((await readJson(blocked)).error, "too_many_clients");
  assert.equal(blockedStore.clients.size, 64);
  assert.equal(blockedStore.getMcpOAuthClient(activeIds[0] ?? "")?.clientName, "bot-alpha");
  assert.equal([...blockedStore.clients.values()].some((client) => client.clientName === "bot-beta"), false);
});

test("pruneExpiredMcpOAuth drops expired codes before the next request", async () => {
  const store = new MemoryOAuthStore();
  store.saveMcpOAuthCode({
    codeHash: "expired-code",
    clientId: "mcpc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    redirectUri: REDIRECT,
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    resource: null,
    scope: "mcp",
    expiresAt: NOW,
    createdAt: NOW - 1,
  });
  const response = await call(get("/.well-known/oauth-authorization-server"), { store, nowMs: NOW });
  assert.equal(response.status, 200);
  assert.equal(store.codes.size, 0);
});

test("a signed-in session approves in one click and can exchange the code", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, {
    client_name: "bot-alpha",
    redirect_uris: [REDIRECT, "https://client.example/callback?ready=1&x=2#section"],
  });
  const clientId = String(created.client_id);
  const challenge = await pkceS256Challenge(VERIFIER);
  let authorizedChecks = 0;
  const checker = passwordChecker();
  const page = await consentHtml(store, clientId, challenge, {
    isSetupAuthorized: async () => {
      authorizedChecks += 1;
      return true;
    },
    verifySetupPassword: checker.check,
    denyTools: ["alpha", "<b>beta</b>"],
    extraTargets: ["bot-alpha", "bot-beta", "bad name"],
    params: { redirect_uri: "https://client.example/callback?ready=1&x=2#section", resource: `${ISSUER}/mcp/bot-alpha` },
  });
  assert.equal(page.response.status, 200);
  assert.equal(page.response.headers.get("content-security-policy"), HTML_CSP);
  assert.equal(page.response.headers.get("cache-control"), "no-store");
  assert.equal(page.response.headers.get("referrer-policy"), "same-origin");
  assert.equal(page.html.includes("<script"), false);
  assert.equal(page.html.includes('name="password"'), false);
  assert.match(page.html, />Approve</);
  assert.match(page.html, /value="deny" formnovalidate/);
  assert.match(page.html, /Sends the sign-in result to:/);
  assert.match(page.html, /<code>https:\/\/client\.example<\/code>/);
  assert.match(page.html, /<strong>bot-alpha<\/strong>/);
  assert.match(page.html, /https:\/\/wake\.example\/mcp\/bot-alpha/);
  assert.match(page.html, /alpha, &lt;b&gt;beta&lt;\/b&gt;/);
  assert.equal(page.html.includes("<b>"), false);
  assert.match(page.html, /bot-beta/);
  assert.equal(page.html.includes("bad name"), false);
  assert.equal(checker.calls.length, 0);

  const approved = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "approve" }), {
    store,
    isSetupAuthorized: async () => true,
    verifySetupPassword: checker.check,
    extraTargets: ["bot-alpha", "bot-beta"],
  });
  assert.equal(approved.status, 302);
  assert.equal(approved.headers.get("set-cookie"), null);
  const location = approved.headers.get("location") ?? "";
  assert.equal(location.startsWith("https://client.example/callback?ready=1&x=2"), true);
  assert.equal(location.endsWith("#section"), true);
  const redirected = new URL(location);
  const code = redirected.searchParams.get("code") ?? "";
  assert.match(code, /^mcp_code_[0-9a-f]{48}$/);
  assert.equal(redirected.searchParams.get("state"), "a b&c");
  assert.equal(redirected.searchParams.get("error"), null);
  assert.equal(checker.calls.length, 0);
  assert.equal(authorizedChecks, 1);
  const codeRecord = store.codes.get(await sha256Hex(code));
  assert.equal(codeRecord?.resource, `${ISSUER}/mcp/bot-alpha`);
  assert.equal(JSON.stringify([...store.codes.values()]).includes(code), false);

  const tokenResponse = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: "https://client.example/callback?ready=1&x=2#section",
      code_verifier: VERIFIER,
      resource: `${ISSUER}/mcp/bot-alpha`,
    }),
    { store },
  );
  assert.equal(tokenResponse.status, 200);
  assert.equal(tokenResponse.headers.get("cache-control"), "no-store");
  assert.equal(tokenResponse.headers.get("pragma"), "no-cache");
  const token = await readJson(tokenResponse);
  const accessToken = String(token.access_token);
  const refreshToken = String(token.refresh_token);
  assert.equal(token.token_type, "Bearer");
  assert.equal(token.expires_in, MCP_OAUTH_ACCESS_TTL_SEC);
  assert.equal(token.scope, "mcp");
  assert.match(accessToken, /^mcp_at_[0-9a-f]{64}$/);
  assert.match(refreshToken, /^mcp_rt_[0-9a-f]{64}$/);
  assert.equal(store.codes.size, 0);
  assert.equal(JSON.stringify(store.listMcpOAuthTokens()).includes(accessToken), false);
  assert.equal(JSON.stringify([...store.refreshes.values()]).includes(refreshToken), false);
  const stored = store.getMcpOAuthTokenByHash(await sha256Hex(accessToken));
  assert.equal(stored?.clientName, "bot-alpha");
  assert.equal(stored?.resource, `${ISSUER}/mcp/bot-alpha`);
  assert.match(stored?.tokenId ?? "", /^mcp_tid_[0-9a-f]{32}$/);

  const fresh = await verifyMcpOAuthAccessToken(accessToken, store, NOW + 5_000);
  assert.equal(fresh.valid, true);
  if (fresh.valid) {
    assert.equal(fresh.clientId, clientId);
    assert.equal(fresh.clientName, "bot-alpha");
    assert.equal(fresh.tokenId, stored?.tokenId);
    assert.equal(fresh.resource, `${ISSUER}/mcp/bot-alpha`);
  }
  assert.equal(store.listMcpOAuthTokens()[0]?.lastUsedAt, NOW + 5_000);
  const expiresAt = stored?.expiresAt ?? 0;
  assert.deepEqual(await verifyMcpOAuthAccessToken(accessToken, store, expiresAt - 1), fresh.valid ? {
    valid: true,
    tokenId: fresh.tokenId,
    clientId,
    clientName: "bot-alpha",
    resource: `${ISSUER}/mcp/bot-alpha`,
  } : { valid: false });
  assert.deepEqual(await verifyMcpOAuthAccessToken(accessToken, store, expiresAt), { valid: false });
  assert.deepEqual(await verifyMcpOAuthAccessToken("", store, NOW), { valid: false });
  assert.deepEqual(await verifyMcpOAuthAccessToken("mcp_at_missing", store, NOW), { valid: false });
});

test("the consent page signs in with the setup password, locks out, and retries", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-beta", redirect_uris: [REDIRECT, "grokbot://callback"] });
  const clientId = String(created.client_id);
  const challenge = await pkceS256Challenge(VERIFIER);
  const checker = passwordChecker();
  const english = await consentHtml(store, clientId, challenge, {
    verifySetupPassword: checker.check,
    headers: { "accept-language": "en-US,zh;q=0.9" },
  });
  assert.equal(english.response.status, 200);
  assert.match(english.html, /lang="en"/);
  assert.match(english.html, /type="password"/);
  assert.match(english.html, /name="password"/);
  assert.match(english.html, /autocomplete="current-password"/);
  assert.match(english.html, /Sign in &amp; Approve/);
  assert.match(english.html, /value="deny" formnovalidate/);
  assert.equal(english.html.includes(">Approve<"), false);
  assert.equal(english.html.includes("允许连接"), false);
  assert.equal(checker.calls.length, 0);

  const chinese = await consentHtml(store, clientId, challenge, {
    headers: { "accept-language": "ZH-cn,en;q=0.2" },
  });
  assert.match(chinese.html, /lang="zh"/);
  assert.match(chinese.html, /允许连接|登录并允许/);
  assert.match(chinese.html, /登录结果将发送到：/);
  assert.match(chinese.html, /登录并允许/);
  assert.match(chinese.html, />拒绝</);
  assert.equal(chinese.html.includes(">Approve<"), false);

  const wrong = await call(postForm("/mcp-oauth/authorize", { ...english.fields, decision: "approve", password: "nope" }), {
    store,
    verifySetupPassword: checker.check,
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("location"), null);
  assert.equal(wrong.headers.get("set-cookie"), null);
  const wrongHtml = await wrong.text();
  assert.match(wrongHtml, /Incorrect password\./);
  assert.equal(wrongHtml.includes('value="nope"'), false);
  assert.equal(store.codes.size, 0);
  assert.deepEqual(checker.calls, ["nope"]);

  const retryFields = hiddenFields(wrongHtml);
  const corrected = await call(postForm("/mcp-oauth/authorize", { ...retryFields, decision: "approve", password: PASSWORD }), {
    store,
    verifySetupPassword: checker.check,
  });
  assert.equal(corrected.status, 302);
  assert.equal(corrected.headers.get("set-cookie"), SESSION_COOKIE);
  const code = new URL(corrected.headers.get("location") ?? "").searchParams.get("code") ?? "";
  assert.match(code, /^mcp_code_/);
  assert.deepEqual(checker.calls, ["nope", PASSWORD]);

  const lockedChecker = passwordChecker({ lockAfter: 1 });
  const lockedPage = await consentHtml(store, clientId, challenge, { verifySetupPassword: lockedChecker.check });
  const locked = await call(
    postForm("/mcp-oauth/authorize", { ...lockedPage.fields, decision: "approve", password: "nope" }),
    { store, verifySetupPassword: lockedChecker.check },
  );
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get("retry-after"), "42");
  assert.equal(locked.headers.get("location"), null);
  const lockedHtml = await locked.text();
  assert.match(lockedHtml, /Too many attempts\. Try again in 42s\./);
  assert.match(lockedHtml, /name="password"/);
  assert.equal(store.codes.size, 1);

  const logs: string[] = [];
  const custom = await consentHtml(store, clientId, challenge, {
    isSetupAuthorized: async () => true,
    params: { redirect_uri: "grokbot://callback", state: "state-1" },
  });
  const customApproved = await call(postForm("/mcp-oauth/authorize", { ...custom.fields, decision: "approve" }), {
    store,
    isSetupAuthorized: async () => true,
    log: (line) => logs.push(line),
  });
  assert.equal(customApproved.status, 200);
  const customHtml = await customApproved.text();
  assert.match(customHtml, /Approved — returning to client/);
  const hrefMatch = /href="(grokbot:\/\/callback\?[^"]+)"/.exec(customHtml);
  assert.ok(hrefMatch?.[1]);
  const customLocation = hrefMatch[1].replaceAll("&amp;", "&");
  const customUrl = new URL(customLocation);
  const issuedCode = customUrl.searchParams.get("code") ?? "";
  assert.match(issuedCode, /^mcp_code_/);
  assert.equal(customUrl.searchParams.get("state"), "state-1");
  assert.match(customHtml, /<meta http-equiv="refresh" content="0;url=grokbot:\/\/callback\?/);
  assert.deepEqual(logs, ["mcp oauth authorize post status=200 scheme=grokbot"]);
  assert.equal(logs.join("\n").includes(issuedCode), false);
});

test("deny does not ask for the setup password", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: [REDIRECT] });
  const checker = passwordChecker();
  const page = await consentHtml(store, String(created.client_id), await pkceS256Challenge(VERIFIER), {
    verifySetupPassword: checker.check,
  });
  const denied = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "deny" }), {
    store,
    verifySetupPassword: checker.check,
  });
  assert.equal(denied.status, 302);
  const location = new URL(denied.headers.get("location") ?? "");
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "a b&c");
  assert.equal(location.searchParams.get("code"), null);
  assert.equal(checker.calls.length, 0);
  assert.equal(store.codes.size, 0);
});

test("setup must exist before a consent form is shown", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: [REDIRECT] });
  const page = await consentHtml(store, String(created.client_id), await pkceS256Challenge(VERIFIER), {
    isSetupInitialized: false,
    headers: { "accept-language": "zh-CN" },
  });
  assert.equal(page.response.status, 200);
  assert.match(page.html, /Open \/setup first and create a setup password before connecting an MCP client\./);
  assert.match(page.html, /请先打开 \/setup 创建密码，然后再连接 MCP 客户端。/);
  assert.match(page.html, /href="\/setup"/);
  assert.equal(page.html.includes('name="csrf"'), false);
  assert.equal(page.response.headers.get("location"), null);
  const badClient = await call(
    get(authorizePath({ response_type: "code", client_id: "<script>", redirect_uri: "https://client.example/steal" })),
    { store, isSetupInitialized: false },
  );
  assert.equal(badClient.status, 400);
  const badHtml = await badClient.text();
  assert.equal(badHtml.includes("<script"), false);
  assert.equal(badHtml.includes("client.example/steal"), false);
  assert.equal(badHtml.includes("请先打开 /setup"), false);
});

test("invalid clients and redirect URIs are never redirected", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: [REDIRECT] });
  const challenge = await pkceS256Challenge(VERIFIER);
  const unknown = await call(
    get(authorizePath({
      response_type: "code",
      client_id: "mcpc_missing",
      redirect_uri: "https://client.example/steal",
      code_challenge: challenge,
      code_challenge_method: "S256",
    })),
    { store },
  );
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get("location"), null);
  assert.match(unknown.headers.get("content-type") ?? "", /text\/html/);
  const unknownHtml = await unknown.text();
  assert.match(unknownHtml, /not registered/);
  assert.equal(unknownHtml.includes("client.example/steal"), false);
  assert.equal(unknownHtml.includes("<script"), false);

  const mismatched = await call(
    get(authorizePath({
      response_type: "code",
      client_id: String(created.client_id),
      redirect_uri: "https://client.example/steal",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "state-1",
    })),
    { store },
  );
  assert.equal(mismatched.status, 400);
  assert.equal(mismatched.headers.get("location"), null);
  assert.equal((await mismatched.text()).includes("client.example/steal"), false);

  const badType = await call(
    get(authorizePath({
      response_type: "token",
      client_id: String(created.client_id),
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "state-1",
    })),
    { store },
  );
  assert.equal(badType.status, 302);
  const badTypeLocation = new URL(badType.headers.get("location") ?? "");
  assert.equal(`${badTypeLocation.origin}${badTypeLocation.pathname}`, REDIRECT);
  assert.equal(badTypeLocation.searchParams.get("error"), "invalid_request");
  assert.equal(badTypeLocation.searchParams.get("state"), "state-1");
  assert.equal(badTypeLocation.searchParams.get("code"), null);

  const badChallenge = await call(
    get(authorizePath({
      response_type: "code",
      client_id: String(created.client_id),
      redirect_uri: REDIRECT,
      code_challenge: "not-a-challenge",
      code_challenge_method: "plain",
    })),
    { store },
  );
  assert.equal(badChallenge.status, 302);
  assert.equal(new URL(badChallenge.headers.get("location") ?? "").searchParams.get("error"), "invalid_request");

  const badResource = await call(
    get(authorizePath({
      response_type: "code",
      client_id: String(created.client_id),
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: "https://client.example/mcp",
    })),
    { store, extraTargets: ["bot-beta"] },
  );
  assert.equal(badResource.status, 302);
  assert.equal(new URL(badResource.headers.get("location") ?? "").searchParams.get("error"), "invalid_request");
  const unknownTarget = await call(
    get(authorizePath({
      response_type: "code",
      client_id: String(created.client_id),
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${ISSUER}/mcp/bot-alpha`,
    })),
    { store, extraTargets: ["bot-beta"] },
  );
  assert.equal(unknownTarget.status, 302);
  assert.equal(new URL(unknownTarget.headers.get("location") ?? "").searchParams.get("error"), "invalid_request");
});

test("consent rejects a tampered or expired CSRF token and a foreign origin", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, {
    client_name: `"><script>alert(1)</script>`,
    redirect_uris: [REDIRECT, "https://client.example/callback/beta"],
  });
  const clientId = String(created.client_id);
  const page = await consentHtml(store, clientId, await pkceS256Challenge(VERIFIER), {
    isSetupAuthorized: async () => true,
  });
  assert.equal(page.html.includes("<script"), false);
  assert.equal(page.html.includes(`"><script>alert(1)</script>`), false);
  assert.match(page.html, /&lt;script&gt;/);
  assert.match(page.html, /&quot;&gt;&lt;script&gt;/);

  const tampered = await call(
    postForm("/mcp-oauth/authorize", { ...page.fields, csrf: `${page.fields.csrf ?? ""}x`, decision: "approve" }),
    { store, isSetupAuthorized: async () => true },
  );
  assert.equal(tampered.status, 400);
  assert.equal(tampered.headers.get("location"), null);
  assert.match(await tampered.text(), /Consent could not be confirmed/);
  assert.equal(store.codes.size, 0);

  const swapped = await call(
    postForm("/mcp-oauth/authorize", {
      ...page.fields,
      redirect_uri: "https://client.example/callback/beta",
      decision: "approve",
    }),
    { store, isSetupAuthorized: async () => true },
  );
  assert.equal(swapped.status, 400);
  assert.equal(swapped.headers.get("location"), null);
  assert.equal(store.codes.size, 0);

  const expired = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "approve" }), {
    store,
    nowMs: NOW + 6 * 60 * 1000,
    isSetupAuthorized: async () => true,
  });
  assert.equal(expired.status, 400);
  assert.equal(expired.headers.get("location"), null);

  const foreign = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "approve" }, { origin: "https://client.example" }), {
    store,
    isSetupAuthorized: async () => true,
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("location"), null);
  assert.match(await foreign.text(), /origin was rejected/i);

  const noOrigin = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "approve" }, { origin: null }), {
    store,
    isSetupAuthorized: async () => true,
  });
  assert.equal(noOrigin.status, 302);
  assert.match(noOrigin.headers.get("location") ?? "", /^https:\/\/client\.example\/callback\?code=/);

  const nullOriginSameSite = await call(
    new Request(`${ISSUER}/mcp-oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        "sec-fetch-site": "same-origin",
      },
      body: new URLSearchParams({ ...page.fields, decision: "approve" }).toString(),
    }),
    { store, isSetupAuthorized: async () => true },
  );
  assert.equal(nullOriginSameSite.status, 302);
  assert.match(nullOriginSameSite.headers.get("location") ?? "", /^https:\/\/client\.example\/callback\?code=/);

  const nullOriginCrossSite = await call(
    new Request(`${ISSUER}/mcp-oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        "sec-fetch-site": "cross-site",
      },
      body: new URLSearchParams({ ...page.fields, decision: "approve" }).toString(),
    }),
    { store, isSetupAuthorized: async () => true },
  );
  assert.equal(nullOriginCrossSite.status, 403);
  assert.equal(nullOriginCrossSite.headers.get("location"), null);
});

test("PKCE failures, replay, resource mismatch, and expiry burn the authorization code", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: [REDIRECT, "https://client.example/callback/beta"] });
  const clientId = String(created.client_id);
  const other = await registerClient(store, { client_name: "bot-beta", redirect_uris: [REDIRECT] }, NOW + 1);
  const challenge = await pkceS256Challenge(VERIFIER);

  async function issue(nowMs: number, resource?: string): Promise<string> {
    const page = await consentHtml(store, clientId, challenge, {
      nowMs,
      isSetupAuthorized: async () => true,
      params: resource ? { resource } : {},
    });
    const approved = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "approve" }), {
      store,
      nowMs,
      isSetupAuthorized: async () => true,
    });
    return new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
  }

  const shortCode = await issue(NOW + 10);
  const short = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: shortCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: "a".repeat(42),
    }),
    { store, nowMs: NOW + 10 },
  );
  assert.equal(short.status, 400);
  assert.equal((await readJson(short)).error, "invalid_request");
  assert.equal(store.codes.size, 1);

  const wrong = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: shortCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: WRONG_VERIFIER,
    }),
    { store, nowMs: NOW + 10 },
  );
  assert.equal(wrong.status, 400);
  assert.equal((await readJson(wrong)).error, "invalid_grant");
  assert.equal(store.codes.size, 0);
  assert.equal(store.tokens.size, 0);
  const replayWrong = await call(
    postJson("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: shortCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 10 },
  );
  assert.equal(replayWrong.status, 400);
  assert.equal((await readJson(replayWrong)).error, "invalid_grant");

  const goodCode = await issue(NOW + 20);
  const good = await call(
    postJson("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: goodCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 20 },
  );
  assert.equal(good.status, 200);
  const goodBody = await readJson(good);
  const replay = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: goodCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 20 },
  );
  assert.equal(replay.status, 400);
  assert.equal((await readJson(replay)).error, "invalid_grant");
  assert.equal(store.tokens.size, 0);
  assert.equal((await verifyMcpOAuthAccessToken(String(goodBody.access_token), store, NOW + 20)).valid, false);

  const mismatchCode = await issue(NOW + 30, `${ISSUER}/mcp/bot-alpha`);
  const mismatched = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: mismatchCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      resource: `${ISSUER}/mcp`,
    }),
    { store, nowMs: NOW + 30 },
  );
  assert.equal(mismatched.status, 400);
  assert.equal((await readJson(mismatched)).error, "invalid_grant");
  assert.equal(store.codes.size, 0);

  const omitted = await issue(NOW + 40, `${ISSUER}/mcp/bot-beta`);
  const omittedResource = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: omitted,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 40 },
  );
  assert.equal(omittedResource.status, 200);
  assert.equal(store.listMcpOAuthTokens().at(-1)?.resource, `${ISSUER}/mcp/bot-beta`);

  const foreignCode = await issue(NOW + 50);
  const foreignClient = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: foreignCode,
      client_id: String(other.client_id),
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 50 },
  );
  assert.equal((await readJson(foreignClient)).error, "invalid_grant");
  const foreignReplay = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: foreignCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 50 },
  );
  assert.equal((await readJson(foreignReplay)).error, "invalid_grant");

  const redirectCode = await issue(NOW + 60);
  const redirectMismatch = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: redirectCode,
      client_id: clientId,
      redirect_uri: "https://client.example/callback/beta",
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 60 },
  );
  assert.equal((await readJson(redirectMismatch)).error, "invalid_grant");

  const expiring = await issue(NOW + 70);
  const stillValid = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: expiring,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 70 + MCP_OAUTH_CODE_TTL_SEC * 1000 - 1 },
  );
  assert.equal(stillValid.status, 200);
  const expiredCode = await issue(NOW + 80);
  const expired = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "authorization_code",
      code: expiredCode,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    { store, nowMs: NOW + 80 + MCP_OAUTH_CODE_TTL_SEC * 1000 },
  );
  assert.equal(expired.status, 400);
  assert.equal((await readJson(expired)).error, "invalid_grant");

  const unsupported = await call(postForm("/mcp-oauth/token", { grant_type: "client_credentials" }), { store });
  assert.equal(unsupported.status, 400);
  assert.equal((await readJson(unsupported)).error, "unsupported_grant_type");
  const missing = await call(postForm("/mcp-oauth/token", { code: "mcp_code_missing" }), { store });
  assert.equal(missing.status, 400);
  assert.equal((await readJson(missing)).error, "invalid_request");
});

test("refresh tokens rotate once and revocation kills access and refresh tokens", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: [REDIRECT] });
  const clientId = String(created.client_id);
  const other = await registerClient(store, { client_name: "bot-beta", redirect_uris: [REDIRECT] }, NOW + 1);
  const page = await consentHtml(store, clientId, await pkceS256Challenge(VERIFIER), {
    isSetupAuthorized: async () => true,
  });
  const approved = await call(postForm("/mcp-oauth/authorize", { ...page.fields, decision: "approve" }), {
    store,
    isSetupAuthorized: async () => true,
  });
  const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const first = await readJson(
    await call(
      postForm("/mcp-oauth/token", {
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      }),
      { store },
    ),
  );
  const accessToken = String(first.access_token);
  const refreshToken = String(first.refresh_token);
  assert.equal((await verifyMcpOAuthAccessToken(accessToken, store, NOW)).valid, true);

  const rotated = await readJson(
    await call(postJson("/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }), {
      store,
      nowMs: NOW + 1_000,
    }),
  );
  assert.match(String(rotated.access_token), /^mcp_at_/);
  assert.notEqual(rotated.access_token, accessToken);
  assert.notEqual(rotated.refresh_token, refreshToken);
  assert.equal(rotated.expires_in, MCP_OAUTH_ACCESS_TTL_SEC);
  assert.equal((await verifyMcpOAuthAccessToken(accessToken, store, NOW + 1_000)).valid, true);
  assert.equal((await verifyMcpOAuthAccessToken(String(rotated.access_token), store, NOW + 1_000)).valid, true);

  const replay = await call(postForm("/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }), {
    store,
    nowMs: NOW + 2_000,
  });
  assert.equal(replay.status, 400);
  assert.equal((await readJson(replay)).error, "invalid_grant");
  assert.equal((await verifyMcpOAuthAccessToken(accessToken, store, NOW + 2_000)).valid, false);
  assert.equal((await verifyMcpOAuthAccessToken(String(rotated.access_token), store, NOW + 2_000)).valid, false);

  const stolen = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "refresh_token",
      refresh_token: String(rotated.refresh_token),
      client_id: String(other.client_id),
    }),
    { store, nowMs: NOW + 3_000 },
  );
  assert.equal((await readJson(stolen)).error, "invalid_grant");
  const stolenReplay = await call(
    postForm("/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: String(rotated.refresh_token), client_id: clientId }),
    { store, nowMs: NOW + 4_000 },
  );
  assert.equal((await readJson(stolenReplay)).error, "invalid_grant");

  const again = await consentHtml(store, clientId, await pkceS256Challenge(VERIFIER), {
    nowMs: NOW + 5_000,
    isSetupAuthorized: async () => true,
  });
  const againApproved = await call(postForm("/mcp-oauth/authorize", { ...again.fields, decision: "approve" }), {
    store,
    nowMs: NOW + 5_000,
    isSetupAuthorized: async () => true,
  });
  const againCode = new URL(againApproved.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const second = await readJson(
    await call(
      postForm("/mcp-oauth/token", {
        grant_type: "authorization_code",
        code: againCode,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      }),
      { store, nowMs: NOW + 5_000 },
    ),
  );
  const liveAccess = String(second.access_token);
  const liveRefresh = String(second.refresh_token);
  const revokedAccess = await call(postJson("/mcp-oauth/revoke", { token: liveAccess }), { store, nowMs: NOW + 6_000 });
  assert.equal(revokedAccess.status, 200);
  assert.deepEqual(await readJson(revokedAccess), { ok: true });
  assert.deepEqual(await verifyMcpOAuthAccessToken(liveAccess, store, NOW + 6_000), { valid: false });
  const revokedRefresh = await call(postForm("/mcp-oauth/revoke", { token: liveRefresh }), { store, nowMs: NOW + 7_000 });
  assert.deepEqual(await readJson(revokedRefresh), { ok: true });
  const afterRevoke = await call(
    postForm("/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: liveRefresh, client_id: clientId }),
    { store, nowMs: NOW + 8_000 },
  );
  assert.equal((await readJson(afterRevoke)).error, "invalid_grant");
  const unknown = await call(postJson("/mcp-oauth/revoke", { token: "mcp_at_missing" }), { store });
  assert.deepEqual(await readJson(unknown), { ok: true });

  const boundaryCodePage = await consentHtml(store, clientId, await pkceS256Challenge(VERIFIER), {
    nowMs: NOW + 9_000,
    isSetupAuthorized: async () => true,
  });
  const boundaryApproved = await call(postForm("/mcp-oauth/authorize", { ...boundaryCodePage.fields, decision: "approve" }), {
    store,
    nowMs: NOW + 9_000,
    isSetupAuthorized: async () => true,
  });
  const boundaryCode = new URL(boundaryApproved.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const boundary = await readJson(
    await call(
      postForm("/mcp-oauth/token", {
        grant_type: "authorization_code",
        code: boundaryCode,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
      }),
      { store, nowMs: NOW + 9_000 },
    ),
  );
  const refreshExpiresAt = NOW + 9_000 + MCP_OAUTH_REFRESH_TTL_SEC * 1000;
  const beforeExpiry = await call(
    postForm("/mcp-oauth/token", {
      grant_type: "refresh_token",
      refresh_token: String(boundary.refresh_token),
      client_id: clientId,
    }),
    { store, nowMs: refreshExpiresAt - 1 },
  );
  assert.equal(beforeExpiry.status, 200);
  const expiredRefresh = String((await readJson(beforeExpiry)).refresh_token);
  const atExpiry = await call(
    postForm("/mcp-oauth/token", { grant_type: "refresh_token", refresh_token: expiredRefresh, client_id: clientId }),
    { store, nowMs: refreshExpiresAt - 1 + MCP_OAUTH_REFRESH_TTL_SEC * 1000 },
  );
  assert.equal(atExpiry.status, 400);
  assert.equal((await readJson(atExpiry)).error, "invalid_grant");
});

test("the OAuth server module stays on the Workers runtime", async () => {
  const source = await readFile(fileURLToPath(new URL("../src/cf/mcp-oauth-server.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /from\s+["']node:/);
  assert.doesNotMatch(source, /import\s*\(\s*["']/);
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.match(source, /function escapeHtml\(/);
  let seenBody = false;
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    if (trimmed.startsWith("import ")) {
      assert.equal(seenBody, false, trimmed);
      continue;
    }
    seenBody = true;
  }
});

test("the consent page shows where the sign-in result is sent", async () => {
  const store = new MemoryOAuthStore();
  const created = await registerClient(store, { client_name: "bot-alpha", redirect_uris: ["grokbot://callback"] });
  const page = await consentHtml(store, String(created.client_id), await pkceS256Challenge(VERIFIER), {
    isSetupAuthorized: async () => true,
    params: { redirect_uri: "grokbot://callback" },
  });
  assert.equal(page.response.status, 200);
  assert.match(page.html, /Sends the sign-in result to:/);
  assert.match(page.html, /<code>grokbot:<\/code>/);
  assert.match(page.html, /value="grokbot:\/\/callback"/);
});

test("unauthenticated registration is rate limited per store", async () => {
  const store = new MemoryOAuthStore();
  for (let index = 0; index < MCP_OAUTH_REGISTER_LIMIT; index += 1) {
    const response = await call(postJson("/mcp-oauth/register", { redirect_uris: [] }), { store, nowMs: NOW });
    assert.equal(response.status, 400, `slot ${index}`);
    assert.equal((await readJson(response)).error, "invalid_redirect_uri");
  }
  const limited = await call(postJson("/mcp-oauth/register", { client_name: "bot-alpha", redirect_uris: [REDIRECT] }), {
    store,
    nowMs: NOW,
  });
  assert.equal(limited.status, 429);
  assert.equal((await readJson(limited)).error, "rate_limited");
  assert.equal(limited.headers.get("retry-after"), "600");
  assert.equal(store.clients.size, 0);

  const later = await call(postJson("/mcp-oauth/register", { client_name: "bot-alpha", redirect_uris: [REDIRECT] }), {
    store,
    nowMs: NOW + MCP_OAUTH_REGISTER_WINDOW_MS + 1,
  });
  assert.equal(later.status, 201);
  assert.equal(store.clients.size, 1);
});
