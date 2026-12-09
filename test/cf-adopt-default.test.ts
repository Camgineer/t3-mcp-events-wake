import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import type { CfConfig } from "../src/cf/config.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { MAX_EXTRA_CHANNELS, type ExtraChannel } from "../src/cf/extra-channels.ts";
import { sha256Hex } from "../src/cf/mcp-oauth-server.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { PollPage } from "../src/domain.ts";
import type { FetchLike } from "../src/webhook.ts";

const NOW = Date.parse("2026-11-01T00:00:00.000Z");
const PUBLIC = "https://wake.example";
const SETUP = `${PUBLIC}/setup`;
const ADMIN = "admin-secret-do-not-leak";
const PROXY = "proxy-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const DEFAULT_URL = "https://default.example/hooks/primary";
const DEFAULT_SECRET = "default-secret-value";
const DEFAULT_PATH = "/hooks/primary";
const ENV_URL = "https://env-bearer.example/hooks/env-path";
const ENV_SECRET = "env-bearer-secret-value";
const TG_SECRET = "telegram-bot-token-value";
const TG_CHAT = "chat-77";
const ROTATED = "rotated-default-secret-value";
const CLIENT_A = "client-solo";
const CLIENT_B = "client-other";
const TOKEN_A = "oauth-token-solo-value";
const TOKEN_B = "oauth-token-other-value";
const CLICK =
  `For an inbox of this Bot's own, open ${SETUP}, go to Bots, and click "Use the default channel for this Bot". No copy and paste is needed.`;
const PAGE_CLICK =
  `For an inbox of this Bot's own, open the setup page, go to Bots, and click "Use the default channel for this Bot". No copy and paste is needed.`;
const STEP2 = `Open ${SETUP} and finish Step 2.`;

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
    t3McpUrl: "https://mcp.example/t3",
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: "11111111-1111-4111-8111-111111111111",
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
  hits?: Hit[];
  lines?: string[];
  respond?: (hit: Hit) => Response;
} = {}): { runtime: WakeBridgeRuntime; hits: Hit[]; lines: string[] } {
  const hits = options.hits ?? [];
  const lines = options.lines ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: async () => quietSession(),
    log: { log: (line) => lines.push(line) },
  });
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
  return { runtime, hits, lines };
}

async function plant(runtime: WakeBridgeRuntime, clientId: string, clientName: string, raw: string): Promise<void> {
  runtime.store.saveMcpOAuthClient({
    clientId,
    clientName,
    redirectUris: ["https://client.example/callback"],
    createdAt: NOW,
    lastUsedAt: NOW,
  });
  runtime.store.saveMcpOAuthToken({
    tokenId: `tid-${clientId}`,
    tokenHash: await sha256Hex(raw),
    clientId,
    clientName,
    scope: "mcp",
    resource: `${PUBLIC}/mcp`,
    expiresAt: NOW + 3_600_000,
    createdAt: NOW,
    lastUsedAt: NOW,
    familyId: `fam-${clientId}`,
  });
}

function channel(partial: Partial<ExtraChannel> & Pick<ExtraChannel, "id" | "name">): ExtraChannel {
  return {
    kind: "bearer",
    url: "https://filler.example/hook",
    secret: "filler-secret-value",
    fanOut: false,
    ownerClientId: null,
    ...partial,
  };
}

function adoptRequest(body: unknown, headers: Record<string, string> = {}, raw = false): Request {
  const initHeaders: Record<string, string> = { origin: PUBLIC, ...headers };
  if (!raw) initHeaders["content-type"] = "application/json";
  return new Request(`${PUBLIC}/setup/api/bots/adopt-default`, {
    method: "POST",
    headers: initHeaders,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function readBody(response: Response): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const text = await response.text();
  let body: Record<string, unknown> = {};
  if (text.length > 0) body = JSON.parse(text) as Record<string, unknown>;
  return { status: response.status, body, text };
}

function assertHidden(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, secret);
  }
}

type ToolPayload = Record<string, unknown>;

async function tool(
  runtime: WakeBridgeRuntime,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; payload: ToolPayload }> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  assert.equal(response.status, 200);
  const json = (await response.json()) as { result?: { isError?: boolean; structuredContent?: ToolPayload } };
  return { isError: json.result?.isError === true, payload: json.result?.structuredContent ?? {} };
}

test("adopt copies the default channel onto the OAuth client and hides the secret", async () => {
  const { runtime, hits, lines } = harness({
    config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
  });
  await plant(runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const hidden = [DEFAULT_SECRET, DEFAULT_URL, DEFAULT_PATH];

  const before = await tool(runtime, PROXY, "t3_wake_status", {});
  assert.equal(before.isError, false);
  assert.deepEqual(before.payload, { ok: true, bots: [] });

  const adopted = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(adopted.status, 200);
  assert.deepEqual(adopted.body, { ok: true, name: "Solo-Bot", ping: { outcome: "accepted" } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, DEFAULT_URL);
  assertHidden(adopted.text, hidden);

  const saved = runtime.store.getExtraChannels();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.name, "Solo-Bot");
  assert.equal(saved[0]?.ownerClientId, CLIENT_A);
  assert.equal(saved[0]?.fanOut, false);
  assert.equal(saved[0]?.kind, "bearer");
  assert.equal(saved[0]?.url, DEFAULT_URL);
  assert.equal(saved[0]?.secret, DEFAULT_SECRET);

  const status = await tool(runtime, TOKEN_A, "t3_wake_status", {});
  const bots = status.payload.bots as Array<Record<string, unknown>>;
  assert.equal(status.isError, false);
  assert.equal(status.payload.ownsChannel, undefined);
  assert.equal(status.payload.defaultChannel, undefined);
  assert.equal(status.payload.nextSteps, undefined);
  assert.equal(bots.length, 1);
  assert.equal(bots[0]?.name, "Solo-Bot");
  assert.equal(bots[0]?.configured, true);
  assert.equal(bots[0]?.needsSecret, false);
  assert.equal(bots[0]?.host, "default.example");
  assert.equal(bots[0]?.setupUrl, SETUP);
  assertHidden(JSON.stringify(status.payload), hidden);

  const inbox = await tool(runtime, TOKEN_A, "t3_wake_inbox", {});
  assert.deepEqual(inbox.payload.items, []);
  assert.equal(Object.hasOwn(inbox.payload, "note"), false);

  const state = await readBody(
    await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { authorization: `Bearer ${ADMIN}` } })),
  );
  assert.equal(state.status, 200);
  assertHidden(state.text, hidden);
  const listed = (state.body.extraChannels as Array<Record<string, unknown>>).find((item) => item.name === "Solo-Bot");
  assert.equal(listed?.ownerClientId, CLIENT_A);
  assert.equal(listed?.webhookHost, "default.example");

  const again = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: false }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(again.status, 409);
  assert.deepEqual(again.body, { error: "client already owns a channel" });
  assert.equal(runtime.store.getExtraChannels().length, 1);

  runtime.store.setSetupOverrides({ webhookSecret: ROTATED });
  assert.equal(runtime.store.getExtraChannels()[0]?.secret, DEFAULT_SECRET);
  assert.equal(runtime.store.getExtraChannels()[0]?.url, DEFAULT_URL);

  const staticStatus = await tool(runtime, PROXY, "t3_wake_status", {});
  assert.equal(staticStatus.payload.ownsChannel, undefined);
  assert.equal(staticStatus.payload.defaultChannel, undefined);
  assert.equal(staticStatus.payload.nextSteps, undefined);
  assert.equal((staticStatus.payload.bots as Array<Record<string, unknown>>)[0]?.name, "Solo-Bot");
  const staticInbox = await tool(runtime, PROXY, "t3_wake_inbox", {});
  assert.equal(Object.hasOwn(staticInbox.payload, "note"), false);
  assertHidden(lines.join("\n"), hidden);
  assertHidden(JSON.stringify(staticStatus.payload), hidden);
});

test("adopt copies a setup-override telegram default and ignores the env bearer", async () => {
  const { runtime, hits, lines } = harness({
    config: { webhookUrl: ENV_URL, webhookSecret: ENV_SECRET },
  });
  runtime.store.setSetupOverrides({
    webhookKind: "telegram",
    webhookSecret: TG_SECRET,
    webhookChatId: TG_CHAT,
  });
  await plant(runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const adopted = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: false }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(adopted.status, 200);
  assert.deepEqual(adopted.body, { ok: true, name: "Solo-Bot" });
  assert.equal(hits.length, 0);
  const saved = runtime.store.getExtraChannels()[0];
  assert.equal(saved?.kind, "telegram");
  assert.equal(saved?.secret, TG_SECRET);
  assert.equal(saved?.chatId, TG_CHAT);
  assert.equal(saved?.url, "");
  assert.equal(saved?.fanOut, false);
  assert.equal(saved?.ownerClientId, CLIENT_A);
  assert.notEqual(saved?.secret, ENV_SECRET);
  const status = await tool(runtime, TOKEN_A, "t3_wake_status", {});
  const bot = (status.payload.bots as Array<Record<string, unknown>>)[0];
  assert.equal(bot?.configured, true);
  assert.equal(bot?.host, "");
  const hidden = [TG_SECRET, ENV_SECRET, ENV_URL, "/hooks/env-path"];
  assertHidden(adopted.text, hidden);
  assertHidden(JSON.stringify(status.payload), hidden);
  assertHidden(lines.join("\n"), hidden);
});

test("adopt rejects an unknown client, an owner, an unconfigured default, and a bad body", async () => {
  const { runtime } = harness({
    config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
  });
  await plant(runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const unknown = await readBody(
    await runtime.fetch(adoptRequest({ clientId: "missing-client" }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { error: "client not found" });
  assert.equal(runtime.store.getExtraChannels().length, 0);

  runtime.store.setExtraChannels([
    channel({ id: "owned-1", name: "Already", ownerClientId: CLIENT_A, secret: "already-secret-value", url: "https://already.example/hook" }),
  ]);
  const owned = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(owned.status, 409);
  assert.deepEqual(owned.body, { error: "client already owns a channel" });
  assert.equal(runtime.store.getExtraChannels().length, 1);
  assert.equal(runtime.store.getExtraChannels()[0]?.name, "Already");
  assertHidden(owned.text, ["already-secret-value", DEFAULT_SECRET, DEFAULT_URL]);

  const bare = harness();
  await plant(bare.runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const missing = await readBody(
    await bare.runtime.fetch(adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body, { error: "default channel is not configured" });
  assert.equal(bare.runtime.store.getExtraChannels().length, 0);

  const badId = await readBody(
    await runtime.fetch(adoptRequest({ clientId: "" }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(badId.status, 400);
  assert.deepEqual(badId.body, { error: "clientId is required" });
  const badTest = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: "yes" }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(badTest.status, 400);
  assert.deepEqual(badTest.body, { error: "test must be a boolean" });
  const badJson = await readBody(
    await runtime.fetch(adoptRequest("{", { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(badJson.status, 400);
  assert.deepEqual(badJson.body, { error: "invalid json" });
});

test("adopt requires admin auth and rejects a cross-origin post", async () => {
  const { runtime } = harness({
    config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
  });
  await plant(runtime, CLIENT_A, "Solo Bot", TOKEN_A);

  const open = await readBody(await runtime.fetch(adoptRequest({ clientId: CLIENT_A })));
  assert.equal(open.status, 401);
  assert.deepEqual(open.body, { error: "unauthorized" });

  const oauth = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${TOKEN_A}` })),
  );
  assert.equal(oauth.status, 401);
  assert.deepEqual(oauth.body, { error: "unauthorized" });

  const crossed = await readBody(
    await runtime.fetch(
      adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${ADMIN}`, origin: "https://evil.example" }),
    ),
  );
  assert.equal(crossed.status, 403);
  assert.deepEqual(crossed.body, { error: "origin mismatch" });

  const text = await readBody(
    await runtime.fetch(
      adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${ADMIN}` }, true),
    ),
  );
  assert.equal(text.status, 415);
  assert.deepEqual(text.body, { error: "content type" });
  assert.equal(runtime.store.getExtraChannels().length, 0);

  const login = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PUBLIC },
      body: JSON.stringify({ secret: ADMIN }),
    }),
  );
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.match(cookie, /^t3_wake_session=/);
  const viaCookie = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: false }, { cookie })),
  );
  assert.equal(viaCookie.status, 200);
  assert.equal(viaCookie.body.name, "Solo-Bot");
  assert.equal(runtime.store.getExtraChannels()[0]?.ownerClientId, CLIENT_A);
  assertHidden(viaCookie.text, [DEFAULT_SECRET, DEFAULT_URL, DEFAULT_PATH]);
});

test("a second client cannot see or take the first client's channel", async () => {
  const { runtime } = harness({
    config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
  });
  await plant(runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  await plant(runtime, CLIENT_B, "Other Bot", TOKEN_B);
  const first = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: false }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(first.status, 200);
  assert.equal(first.body.name, "Solo-Bot");

  const statusB = await tool(runtime, TOKEN_B, "t3_wake_status", {});
  assert.equal(statusB.isError, false);
  assert.deepEqual(statusB.payload.bots, []);
  assert.equal(statusB.payload.ownsChannel, false);
  assert.equal(JSON.stringify(statusB.payload).includes("Solo-Bot"), false);
  const inboxB = await tool(runtime, TOKEN_B, "t3_wake_inbox", {});
  assert.deepEqual(inboxB.payload.items, []);
  assert.equal(JSON.stringify(inboxB.payload).includes("Solo-Bot"), false);
  const stolen = await tool(runtime, TOKEN_B, "t3_wake_status", { target: "Solo-Bot" });
  assert.equal(stolen.isError, true);
  assert.equal(stolen.payload.error, "channel owned by another client");
  assert.equal(stolen.payload.ownsChannel, undefined);
  assert.equal(stolen.payload.nextSteps, undefined);

  const oauthPost = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A }, { authorization: `Bearer ${TOKEN_B}` })),
  );
  assert.equal(oauthPost.status, 401);

  const second = await readBody(
    await runtime.fetch(
      adoptRequest(
        { clientId: CLIENT_B, name: "Solo-Bot", secret: "stolen-secret-value", test: false },
        { authorization: `Bearer ${ADMIN}` },
      ),
    ),
  );
  assert.equal(second.status, 200);
  assert.equal(second.body.name, "Other-Bot");
  assert.notEqual(second.body.name, "Solo-Bot");
  const channels = runtime.store.getExtraChannels();
  assert.deepEqual(
    channels.map((item) => ({ name: item.name, ownerClientId: item.ownerClientId, secret: item.secret })),
    [
      { name: "Solo-Bot", ownerClientId: CLIENT_A, secret: DEFAULT_SECRET },
      { name: "Other-Bot", ownerClientId: CLIENT_B, secret: DEFAULT_SECRET },
    ],
  );
  const seen = await tool(runtime, TOKEN_B, "t3_wake_status", {});
  assert.deepEqual((seen.payload.bots as Array<Record<string, unknown>>).map((item) => item.name), ["Other-Bot"]);
  assert.equal(JSON.stringify(seen.payload).includes("Solo-Bot"), false);

  runtime.store.setSetupOverrides({ webhookKind: "ntfy" });
  const blocked = await readBody(
    await runtime.fetch(adoptRequest({ clientId: "client-third", name: "Solo-Bot" }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(blocked.status, 404);
  await plant(runtime, "client-third", "Third Bot", "oauth-token-third-value");
  const unconfigured = await readBody(
    await runtime.fetch(adoptRequest({ clientId: "client-third", name: "Solo-Bot" }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(unconfigured.status, 400);
  assert.deepEqual(unconfigured.body, { error: "default channel is not configured" });
  assert.equal(runtime.store.getExtraChannels().find((item) => item.name === "Solo-Bot")?.ownerClientId, CLIENT_A);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.ownerClientId === "client-third"), false);
});

test("status and inbox tell a channel-less OAuth caller how to adopt the default", async () => {
  const ready = harness({ config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET } });
  await plant(ready.runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const status = await tool(ready.runtime, TOKEN_A, "t3_wake_status", {});
  assert.equal(status.isError, false);
  assert.deepEqual(status.payload, {
    ok: true,
    bots: [],
    ownsChannel: false,
    defaultChannel: { configured: true, host: "default.example" },
    nextSteps: ["Wakes already reach the default channel.", CLICK],
  });
  const inbox = await tool(ready.runtime, TOKEN_A, "t3_wake_inbox", {});
  assert.deepEqual(inbox.payload, {
    ok: true,
    untrusted: true,
    instruction: "Verify with t3_thread_read before acting",
    items: [],
    note: CLICK,
  });
  const ack = await tool(ready.runtime, TOKEN_A, "t3_wake_ack", { ids: [1] });
  assert.deepEqual(ack.payload, { ok: true, acked: 0, missing: 1 });
  const unknown = await tool(ready.runtime, TOKEN_A, "t3_wake_status", { target: "missing" });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.payload.error, "unknown target");
  assert.equal(unknown.payload.nextSteps, undefined);

  const idle = harness();
  await plant(idle.runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const idleStatus = await tool(idle.runtime, TOKEN_A, "t3_wake_status", {});
  assert.deepEqual(idleStatus.payload, {
    ok: true,
    bots: [],
    ownsChannel: false,
    defaultChannel: { configured: false, host: "" },
    nextSteps: [STEP2],
  });
  const idleInbox = await tool(idle.runtime, TOKEN_A, "t3_wake_inbox", {});
  assert.equal(idleInbox.payload.note, STEP2);
  assert.deepEqual(idleInbox.payload.items, []);
  const staticIdle = await tool(idle.runtime, PROXY, "t3_wake_status", {});
  assert.deepEqual(staticIdle.payload, { ok: true, bots: [] });
  const staticInbox = await tool(idle.runtime, PROXY, "t3_wake_inbox", {});
  assert.equal(Object.hasOwn(staticInbox.payload, "note"), false);
  assert.equal(Object.hasOwn(staticInbox.payload, "ownsChannel"), false);

  const http = harness({
    config: { publicBaseUrl: "http://wake.example", webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
  });
  await plant(http.runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const httpStatus = await tool(http.runtime, TOKEN_A, "t3_wake_status", {});
  assert.deepEqual(httpStatus.payload.nextSteps, ["Wakes already reach the default channel.", PAGE_CLICK]);
  assert.equal(JSON.stringify(httpStatus.payload).includes("http://"), false);
  assert.equal(JSON.stringify(httpStatus.payload).includes("https://"), false);
  const httpInbox = await tool(http.runtime, TOKEN_A, "t3_wake_inbox", {});
  assert.equal(httpInbox.payload.note, PAGE_CLICK);
});

test("adopt respects the 16 channel cap", async () => {
  const { runtime } = harness({
    config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
  });
  await plant(runtime, CLIENT_A, "Solo Bot", TOKEN_A);
  const fillers: ExtraChannel[] = [];
  for (let index = 0; index < MAX_EXTRA_CHANNELS; index += 1) {
    fillers.push(channel({ id: `fill-${index}`, name: `fill-${index}` }));
  }
  runtime.store.setExtraChannels(fillers);
  const full = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: false }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(full.status, 400);
  assert.deepEqual(full.body, { error: "too many channels" });
  assert.equal(runtime.store.getExtraChannels().length, MAX_EXTRA_CHANNELS);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.ownerClientId === CLIENT_A), false);
  assertHidden(full.text, [DEFAULT_SECRET, DEFAULT_URL]);

  runtime.store.setExtraChannels(fillers.slice(0, MAX_EXTRA_CHANNELS - 1));
  const adopted = await readBody(
    await runtime.fetch(adoptRequest({ clientId: CLIENT_A, test: false }, { authorization: `Bearer ${ADMIN}` })),
  );
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.name, "Solo-Bot");
  const saved = runtime.store.getExtraChannels();
  assert.equal(saved.length, MAX_EXTRA_CHANNELS);
  assert.equal(saved.find((item) => item.name === "Solo-Bot")?.ownerClientId, CLIENT_A);
});

test("setup page and wake tool descriptions name the one-click button", async () => {
  const { runtime } = harness({
    config: { webhookUrl: DEFAULT_URL, webhookSecret: DEFAULT_SECRET },
    respond: (hit) => {
      const rpc = JSON.parse(hit.body) as { id?: number | string };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: { tools: [{ name: "t3_thread_read", description: "read a thread" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const page = await runtime.fetch(new Request(`${PUBLIC}/setup`));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Use the default channel for this Bot/);
  assert.match(html, /让这个 Bot 使用默认通道/);
  assert.match(html, /\/setup\/api\/bots\/adopt-default/);
  assert.match(html, /The default channel is not set yet\. Finish Step 2 first\./);
  assert.match(html, /默认通道还没设置。请先完成第 2 步。/);
  assert.match(html, /Changing the default channel later does not update it\./);

  const listed = await runtime.fetch(
    new Request(`${PUBLIC}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as { result?: { tools?: Array<{ name?: string; description?: string }> } };
  const tools = body.result?.tools ?? [];
  const status = tools.find((item) => item.name === "t3_wake_status")?.description ?? "";
  const inbox = tools.find((item) => item.name === "t3_wake_inbox")?.description ?? "";
  assert.match(status, /Use the default channel for this Bot/);
  assert.match(status, /The result never includes a webhook URL or secret/);
  assert.match(status, /static bearer/i);
  assert.match(inbox, /Use the default channel for this Bot/);
  assert.match(inbox, /finish Step 2/);
});
