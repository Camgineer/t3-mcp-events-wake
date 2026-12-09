import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import type { CfConfig } from "../src/cf/config.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { matchExtraChannelTarget } from "../src/cf/extra-channels.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { PollPage, Wake } from "../src/domain.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "11111111-1111-4111-8111-111111111111";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret";
const PUBLIC = "https://wake.example";
const T3 = "https://wake.example/t3";
const PROXY = "proxy-secret";
const UPSTREAM = "upstream-access-token";
const HOOK = "https://alpha.example/hook";
const ALPHA_SECRET = "alpha-secret";
const ALPHA_RAW_SECRET = `Authorization: Bearer ${ALPHA_SECRET}`;
const BETA_SECRET = "beta-secret";
const DEFAULT_SECRET = "default-secret";
const CHAT_ID = "10001";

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

type ChannelView = {
  name: string;
  kind: string;
  fanOut: boolean;
  configured: boolean;
  secretSet: boolean;
  chatIdSet: boolean;
  mcpPath: string;
  projectIds: string[];
  titlePrefixes: string[];
};

type ToolResult = {
  result?: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent: {
      ok?: boolean;
      error?: string;
      needsSecret?: boolean;
      setupUrl?: string;
      mcpUrl?: string;
      channel?: ChannelView;
      ping?: { outcome?: string; reason?: string };
    };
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

function recordingFetch(hits: Hit[]): FetchLike {
  return async (url, init) => {
    hits.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return new Response("ok", { status: 200 });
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

function harness(options: { config?: Partial<CfConfig>; lines?: string[] } = {}): {
  runtime: WakeBridgeRuntime;
  hits: Hit[];
  lines: string[];
} {
  const hits: Hit[] = [];
  const lines = options.lines ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits),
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

function mcp(body: unknown): Request {
  return new Request(`${PUBLIC}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function registerCall(id: number, args: Record<string, unknown>): Request {
  return mcp({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "t3_wake_register_channel", arguments: args },
  });
}

async function register(
  runtime: WakeBridgeRuntime,
  id: number,
  args: Record<string, unknown>,
): Promise<{ text: string; body: ToolResult }> {
  const response = await runtime.fetch(registerCall(id, args));
  const text = await response.text();
  return { text, body: JSON.parse(text) as ToolResult };
}

function setupPost(runtime: WakeBridgeRuntime, body: unknown): Promise<Response> {
  return runtime.fetch(
    new Request(`${PUBLIC}/setup/api/channels`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN}`,
        "content-type": "application/json",
        origin: PUBLIC,
      },
      body: JSON.stringify(body),
    }),
  );
}

function settledWake(eventId: string): Wake {
  return {
    dedupKey: `settled:${eventId}`,
    body: {
      schemaVersion: 1,
      source: "events",
      eventType: "thread.run_settled",
      eventId,
      occurredAt: WHEN,
      environmentId: ENV,
      projectId: "proj-alpha",
      threadId: "thread-alpha",
      runId: "run-alpha",
      requestId: null,
      outcome: "completed",
      kind: null,
      untrusted: true,
      notice: { class: "coding_round_incomplete" },
      title: "[alpha] nightly",
    },
  };
}

test("t3_wake_register_channel describes optional bearer and telegram secrets", async () => {
  const hits: Hit[] = [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(),
    fetchImpl: async (url, init) => {
      const hitBody = typeof init?.body === "string" ? init.body : "";
      hits.push({ url: String(url), method: init?.method ?? "GET", headers: headerRecord(init?.headers), body: hitBody });
      const rpc = JSON.parse(hitBody) as { id?: number | string };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: { tools: [{ name: "t3_thread_read", description: "read a thread" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: async () => quietSession(),
  });
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
  const listed = await runtime.fetch(mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as {
    result?: { tools?: Array<{ name?: string; description?: string; inputSchema?: { required?: string[] } }> };
  };
  const registerTool = listedBody.result?.tools?.find((tool) => tool.name === "t3_wake_register_channel");
  assert.ok(registerTool?.description);
  assert.match(registerTool.description, /webhookSecret is optional for bearer and telegram/);
  assert.match(registerTool.description, /needsSecret: true/);
  assert.match(registerTool.description, /configured: false/);
  assert.match(registerTool.description, /setupUrl/);
  assert.match(registerTool.description, /preserves an already-saved secret/);
  assert.match(registerTool.description, /projectIds/);
  assert.deepEqual(registerTool.inputSchema?.required, ["name"]);
});

test("bearer pre-registration omits the secret, then one setup field completes it", async () => {
  const { runtime, hits } = harness();

  const blank = await register(runtime, 1, {
    name: "bot-alpha",
    webhookUrl: HOOK,
    webhookSecret: "   ",
  });
  assert.equal(blank.body.result?.isError, true);
  assert.equal(blank.body.result?.structuredContent.error, "webhookSecret must be a non-empty string");
  assert.equal(runtime.store.getExtraChannels().length, 0);
  assert.equal(hits.length, 0);
  assert.equal(blank.text.includes(HOOK), false);

  const missingUrl = await register(runtime, 2, { name: "bot-alpha", fanOut: false });
  assert.equal(missingUrl.body.result?.isError, true);
  assert.equal(missingUrl.body.result?.structuredContent.ok, false);
  assert.equal(runtime.store.getExtraChannels().length, 0);
  assert.equal(hits.length, 0);

  const registered = await register(runtime, 3, {
    name: "bot-alpha",
    webhookUrl: HOOK,
    fanOut: false,
    projectIds: ["proj-alpha"],
    titlePrefixes: ["[alpha]"],
  });
  const payload = registered.body.result?.structuredContent;
  assert.equal(registered.body.result?.isError, undefined);
  assert.equal(payload?.ok, true);
  assert.equal(payload?.needsSecret, true);
  assert.equal(payload?.channel?.configured, false);
  assert.equal(payload?.channel?.secretSet, false);
  assert.equal(payload?.channel?.kind, "bearer");
  assert.equal(payload?.channel?.fanOut, false);
  assert.deepEqual(payload?.channel?.projectIds, ["proj-alpha"]);
  assert.deepEqual(payload?.channel?.titlePrefixes, ["[alpha]"]);
  assert.equal(payload?.setupUrl, `${PUBLIC}/setup`);
  assert.equal(payload?.mcpUrl, `${PUBLIC}/mcp/bot-alpha`);
  assert.deepEqual(payload?.ping, { outcome: "skipped", reason: "secret_required" });
  assert.equal(registered.text.includes(HOOK), false);
  assert.equal(registered.text.includes(ALPHA_SECRET), false);
  assert.equal(hits.length, 0);
  const pending = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.ok(pending);
  assert.equal(pending.secret, "");
  assert.equal(pending.url, HOOK);
  assert.equal(pending.fanOut, false);
  assert.equal(
    matchExtraChannelTarget(runtime.store.getExtraChannels(), { projectId: "proj-alpha", title: "[alpha] nightly" }),
    undefined,
  );

  const stateResponse = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/state`, { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(stateResponse.status, 200);
  const stateText = await stateResponse.text();
  const state = JSON.parse(stateText) as { extraChannels?: ChannelView[] };
  const viewed = state.extraChannels?.find((channel) => channel.name === "bot-alpha");
  assert.ok(viewed);
  assert.equal(viewed.configured, false);
  assert.equal(viewed.secretSet, false);
  assert.equal(viewed.fanOut, false);
  assert.deepEqual(viewed.projectIds, ["proj-alpha"]);
  assert.deepEqual(viewed.titlePrefixes, ["[alpha]"]);
  assert.equal(stateText.includes(HOOK), false);
  assert.equal("url" in viewed, false);
  assert.equal("secret" in viewed, false);

  const completed = await setupPost(runtime, {
    name: "bot-alpha",
    webhookSecret: ALPHA_RAW_SECRET,
    test: true,
  });
  const completedText = await completed.text();
  assert.equal(completed.status, 200);
  const completedBody = JSON.parse(completedText) as {
    ok?: boolean;
    channel?: ChannelView;
    ping?: { outcome?: string };
  };
  assert.equal(completedBody.ok, true);
  assert.equal(completedBody.channel?.configured, true);
  assert.equal(completedBody.channel?.secretSet, true);
  assert.equal(completedBody.channel?.kind, "bearer");
  assert.equal(completedBody.channel?.fanOut, false);
  assert.deepEqual(completedBody.channel?.projectIds, ["proj-alpha"]);
  assert.deepEqual(completedBody.channel?.titlePrefixes, ["[alpha]"]);
  assert.equal(completedBody.ping?.outcome, "accepted");
  assert.equal(completedText.includes(HOOK), false);
  assert.equal(completedText.includes(ALPHA_SECRET), false);
  assert.equal(completedText.includes(ALPHA_RAW_SECRET), false);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, HOOK);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${ALPHA_SECRET}`);
  assert.equal(JSON.parse(hits[0]?.body ?? "{}").eventType, "daemon.ping");
  const saved = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.ok(saved);
  assert.equal(saved.secret, ALPHA_SECRET);
  assert.equal(saved.url, HOOK);
  assert.equal(saved.fanOut, false);
  assert.deepEqual(saved.projectIds, ["proj-alpha"]);
  assert.deepEqual(saved.titlePrefixes, ["[alpha]"]);
  assert.equal(saved.id, pending.id);
  assert.equal(
    matchExtraChannelTarget(runtime.store.getExtraChannels(), { projectId: "proj-alpha", title: "[alpha] nightly" }),
    "bot-alpha",
  );

  const again = await register(runtime, 4, {
    name: "bot-alpha",
    titlePrefixes: ["[beta]"],
  });
  const againPayload = again.body.result?.structuredContent;
  assert.equal(again.body.result?.isError, undefined);
  assert.equal(againPayload?.ok, true);
  assert.equal(againPayload?.needsSecret, false);
  assert.equal(againPayload?.channel?.configured, true);
  assert.equal(againPayload?.channel?.secretSet, true);
  assert.equal(againPayload?.channel?.fanOut, false);
  assert.deepEqual(againPayload?.channel?.projectIds, ["proj-alpha"]);
  assert.deepEqual(againPayload?.channel?.titlePrefixes, ["[beta]"]);
  assert.equal("setupUrl" in (againPayload ?? {}), false);
  assert.deepEqual(againPayload?.ping, { outcome: "accepted" });
  assert.equal(again.text.includes(HOOK), false);
  assert.equal(again.text.includes(ALPHA_SECRET), false);
  assert.equal(hits.length, 2);
  assert.equal(hits[1]?.url, HOOK);
  assert.equal(hits[1]?.headers.authorization, `Bearer ${ALPHA_SECRET}`);
  const kept = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.ok(kept);
  assert.equal(kept.secret, ALPHA_SECRET);
  assert.equal(kept.url, HOOK);
  assert.deepEqual(kept.titlePrefixes, ["[beta]"]);

  const wiped = await register(runtime, 5, {
    name: "bot-alpha",
    webhookSecret: "   ",
  });
  assert.equal(wiped.body.result?.isError, true);
  assert.equal(wiped.body.result?.structuredContent.error, "webhookSecret must be a non-empty string");
  assert.equal(hits.length, 2);
  const still = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-alpha");
  assert.equal(still?.secret, ALPHA_SECRET);
  assert.equal(still?.url, HOOK);
});

test("telegram pre-registration waits for a secret and setup completes it", async () => {
  const { runtime, hits } = harness();
  const missingChat = await register(runtime, 1, { name: "bot-beta", kind: "telegram" });
  assert.equal(missingChat.body.result?.isError, true);
  assert.equal(runtime.store.getExtraChannels().length, 0);
  assert.equal(hits.length, 0);

  const registered = await register(runtime, 2, {
    name: "bot-beta",
    kind: "telegram",
    chatId: CHAT_ID,
  });
  const payload = registered.body.result?.structuredContent;
  assert.equal(registered.body.result?.isError, undefined);
  assert.equal(payload?.ok, true);
  assert.equal(payload?.needsSecret, true);
  assert.equal(payload?.channel?.configured, false);
  assert.equal(payload?.channel?.secretSet, false);
  assert.equal(payload?.channel?.kind, "telegram");
  assert.equal(payload?.channel?.chatIdSet, true);
  assert.equal(payload?.setupUrl, `${PUBLIC}/setup`);
  assert.deepEqual(payload?.ping, { outcome: "skipped", reason: "secret_required" });
  assert.equal(hits.length, 0);
  const pending = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-beta");
  assert.ok(pending);
  assert.equal(pending.secret, "");
  assert.equal(pending.chatId, CHAT_ID);

  const completed = await setupPost(runtime, { name: "bot-beta", webhookSecret: BETA_SECRET });
  assert.equal(completed.status, 200);
  const completedBody = (await completed.json()) as { ok?: boolean; channel?: ChannelView; ping?: unknown };
  assert.equal(completedBody.ok, true);
  assert.equal(completedBody.channel?.configured, true);
  assert.equal(completedBody.channel?.secretSet, true);
  assert.equal(completedBody.channel?.chatIdSet, true);
  assert.equal(completedBody.channel?.kind, "telegram");
  assert.equal("ping" in completedBody, false);
  assert.equal(hits.length, 0);
  const saved = runtime.store.getExtraChannels().find((channel) => channel.name === "bot-beta");
  assert.equal(saved?.secret, BETA_SECRET);
  assert.equal(saved?.chatId, CHAT_ID);
  assert.equal(saved?.kind, "telegram");
});

test("POST /setup/api/channels still rejects a new bearer channel without a secret", async () => {
  const { runtime, hits } = harness();
  const response = await setupPost(runtime, {
    name: "bot-alpha",
    kind: "bearer",
    webhookUrl: HOOK,
    fanOut: false,
    projectIds: ["proj-alpha"],
    titlePrefixes: ["[alpha]"],
  });
  const text = await response.text();
  assert.equal(response.status, 400);
  assert.deepEqual(JSON.parse(text), { error: "webhookSecret must be a non-empty string" });
  assert.equal(runtime.store.getExtraChannels().length, 0);
  assert.equal(hits.length, 0);
  assert.equal(text.includes(HOOK), false);
});

test("a pending channel is skipped by routing and fan-out until the secret is saved", async () => {
  const lines: string[] = [];
  const { runtime, hits } = harness({
    config: { webhookUrl: PUBLIC, webhookSecret: DEFAULT_SECRET },
    lines,
  });
  const registered = await register(runtime, 1, {
    name: "bot-alpha",
    webhookUrl: HOOK,
    fanOut: true,
    projectIds: ["proj-alpha"],
    titlePrefixes: ["[alpha]"],
  });
  assert.equal(registered.body.result?.structuredContent.needsSecret, true);
  assert.equal(hits.length, 0);
  assert.equal(
    matchExtraChannelTarget(runtime.store.getExtraChannels(), { projectId: "proj-alpha", title: "[alpha] nightly" }),
    undefined,
  );

  assert.equal(runtime.store.acceptWake(settledWake("evt-pending"), WHEN), true);
  const pendingSync = await runtime.syncTick();
  assert.equal(pendingSync.ingress, "poll");
  assert.equal(hits.filter((hit) => hit.url === HOOK).length, 0);
  assert.equal(hits.filter((hit) => hit.url === PUBLIC).length, 1);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${DEFAULT_SECRET}`);
  assert.match(lines.join("\n"), /extra channel name=bot-alpha outcome=unresolved/);

  const completed = await setupPost(runtime, {
    name: "bot-alpha",
    webhookSecret: ALPHA_SECRET,
    test: false,
  });
  assert.equal(completed.status, 200);
  const completedBody = (await completed.json()) as { channel?: ChannelView };
  assert.equal(completedBody.channel?.configured, true);
  assert.equal(completedBody.channel?.secretSet, true);
  assert.equal(completedBody.channel?.fanOut, true);
  assert.equal(hits.filter((hit) => hit.url === HOOK).length, 0);
  assert.equal(
    matchExtraChannelTarget(runtime.store.getExtraChannels(), { projectId: "proj-alpha", title: "[alpha] nightly" }),
    "bot-alpha",
  );

  hits.length = 0;
  lines.length = 0;
  assert.equal(runtime.store.acceptWake(settledWake("evt-ready"), WHEN), true);
  await runtime.syncTick();
  const hooked = hits.filter((hit) => hit.url === HOOK);
  const primary = hits.filter((hit) => hit.url === PUBLIC);
  assert.equal(hooked.length, 1);
  assert.equal(hooked[0]?.headers.authorization, `Bearer ${ALPHA_SECRET}`);
  assert.equal(primary.length, 1);
  assert.equal(primary[0]?.headers.authorization, `Bearer ${DEFAULT_SECRET}`);
  assert.match(lines.join("\n"), /extra channel name=bot-alpha outcome=accepted/);
});
