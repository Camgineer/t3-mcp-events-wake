import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import type { CfConfig } from "../src/cf/config.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { MAX_EXTRA_CHANNELS } from "../src/cf/extra-channels.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { PollPage } from "../src/domain.ts";
import { generateWebhookSecret, signStandardWebhook } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "11111111-1111-4111-8111-111111111111";
const THREAD = "thread-alpha";
const THREAD_2 = "thread-alpha-2";
const RUN = "run-alpha";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const PUBLIC = "https://wake.example";
const T3 = "https://mcp.example/t3";
const PROXY = "proxy-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const ALPHA_URL = "https://alpha.example/hooks/bot-alpha";
const ALPHA_SECRET = "alpha-secret-value";
const ALPHA_RAW_SECRET = `Authorization: Bearer ${ALPHA_SECRET}`;
const BETA_URL = "https://beta.example/hooks/bot-beta";
const BETA_SECRET = "beta-secret-value";
const DEFAULT_URL = "https://default.example/hooks/primary";
const DEFAULT_SECRET = "default-secret-value";
const ALERTS_URL = "https://alerts.example/hooks/alerts";
const ALERTS_SECRET = "alerts-secret-value";
const LEAKS = [ALPHA_URL, ALPHA_SECRET, ALPHA_RAW_SECRET, BETA_URL, BETA_SECRET, DEFAULT_URL, DEFAULT_SECRET, ALERTS_URL, ALERTS_SECRET, UPSTREAM, PROXY];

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
  jsonrpc: string;
  id: number | string | null;
  error?: { code: number; message: string };
  result?: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent: Record<string, unknown>;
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
  hits?: Hit[];
  respond?: (hit: Hit) => Response;
  lines?: string[];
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

function mcp(pathname: string, body: unknown, token = PROXY): Request {
  return new Request(`${PUBLIC}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function assertNoLeak(text: string, extra: readonly string[] = []): void {
  for (const secret of [...LEAKS, ...extra]) {
    assert.equal(text.includes(secret), false, secret);
  }
}

function toolNames(body: { result?: { tools?: Array<{ name?: string }> } }): string[] {
  return (body.result?.tools ?? []).map((tool) => tool.name ?? "");
}

function listPayload(id: number | string): { jsonrpc: string; id: number | string; result: { tools: Array<{ name: string; description: string }> } } {
  return { jsonrpc: "2.0", id, result: { tools: [{ name: "t3_thread_read", description: "read a thread" }] } };
}

function jsonList(id: number | string): Response {
  return new Response(JSON.stringify(listPayload(id)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function sseList(id: number | string): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(listPayload(id))}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function namesFromSse(text: string): string[] {
  const data = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  return toolNames(JSON.parse(data) as { result: { tools: Array<{ name: string }> } });
}

test("tools/list JSON and SSE advertise the self-registration tools unless denied", async () => {
  const { runtime } = harness({
    respond: (hit) => {
      const rpc = JSON.parse(hit.body) as { id?: number | string };
      return rpc.id === "sse" ? sseList("sse") : jsonList(rpc.id ?? 1);
    },
  });
  const listed = await runtime.fetch(mcp("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  assert.equal(listed.status, 200);
  const listedBody = (await listed.json()) as {
    result: { tools: Array<{ name: string; inputSchema?: { required?: string[]; properties?: Record<string, unknown> } }> };
  };
  assert.deepEqual(toolNames(listedBody), [
    "t3_thread_read",
    "t3_wake_register_channel",
    "t3_wake_bind_thread",
    "t3_wake_inbox",
    "t3_wake_ack",
    "t3_wake_status",
  ]);
  const register = listedBody.result.tools.find((tool) => tool.name === "t3_wake_register_channel");
  const bind = listedBody.result.tools.find((tool) => tool.name === "t3_wake_bind_thread");
  assert.ok(register?.inputSchema);
  assert.deepEqual(register.inputSchema.required, ["name"]);
  assert.equal(typeof register.inputSchema.properties?.webhookSecret, "object");
  assert.equal(typeof register.inputSchema.properties?.fanOut, "object");
  assert.ok(bind?.inputSchema);
  assert.deepEqual(bind.inputSchema.required, ["threadId", "target"]);

  const sse = await runtime.fetch(mcp("/mcp", { jsonrpc: "2.0", id: "sse", method: "tools/list", params: {} }));
  assert.equal(sse.status, 200);
  const sseText = await sse.text();
  assert.equal(sseText.includes("event: message"), true);
  assert.deepEqual(namesFromSse(sseText), [
    "t3_thread_read",
    "t3_wake_register_channel",
    "t3_wake_bind_thread",
    "t3_wake_inbox",
    "t3_wake_ack",
    "t3_wake_status",
  ]);

  const hidden = harness({
    config: { mcpProxyDenyTools: ["t3_wake_register_channel", "t3_wake_bind_thread"] },
    respond: (hit) => {
      const rpc = JSON.parse(hit.body) as { id?: number | string };
      return rpc.id === "sse" ? sseList("sse") : jsonList(1);
    },
  });
  const hiddenJson = (await (await hidden.runtime.fetch(mcp("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }))).json()) as {
    result: { tools: Array<{ name: string }> };
  };
  assert.deepEqual(toolNames(hiddenJson), ["t3_thread_read", "t3_wake_inbox", "t3_wake_ack", "t3_wake_status"]);
  const hiddenSse = await hidden.runtime.fetch(mcp("/mcp", { jsonrpc: "2.0", id: "sse", method: "tools/list" }));
  const hiddenSseText = await hiddenSse.text();
  assert.deepEqual(namesFromSse(hiddenSseText), ["t3_thread_read", "t3_wake_inbox", "t3_wake_ack", "t3_wake_status"]);
  assert.equal(hiddenSseText.includes("t3_wake_register_channel"), false);
  assert.equal(hiddenSseText.includes("t3_wake_bind_thread"), false);

  const oneDenied = harness({
    config: { mcpProxyDenyTools: ["t3_wake_register_channel"] },
    respond: () => jsonList(1),
  });
  const partial = (await (await oneDenied.runtime.fetch(mcp("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }))).json()) as {
    result: { tools: Array<{ name: string }> };
  };
  assert.deepEqual(toolNames(partial), [
    "t3_thread_read",
    "t3_wake_bind_thread",
    "t3_wake_inbox",
    "t3_wake_ack",
    "t3_wake_status",
  ]);
});

test("denied t3_wake_register_channel returns -32003 and does not store the channel", async () => {
  const hits: Hit[] = [];
  const { runtime } = harness({
    hits,
    config: { mcpProxyDenyTools: ["t3_wake_register_channel"] },
    respond: () => jsonList(1),
  });
  await runtime.fetch(mcp("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const beforeHits = hits.length;
  const blocked = await runtime.fetch(
    mcp("/mcp", {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "t3_wake_register_channel",
        arguments: { name: "bot-alpha", webhookUrl: ALPHA_URL, webhookSecret: ALPHA_RAW_SECRET },
      },
    }),
  );
  const blockedText = await blocked.text();
  assert.equal(blocked.status, 200);
  assert.deepEqual(JSON.parse(blockedText), {
    jsonrpc: "2.0",
    id: 9,
    error: { code: -32003, message: "tool disabled by proxy policy" },
  });
  assertNoLeak(blockedText);
  assert.equal(hits.length, beforeHits);
  assert.equal(runtime.store.getExtraChannels().length, 0);

  const batch = await runtime.fetch(
    mcp("/mcp", [
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "t3_wake_register_channel",
          arguments: { name: "bot-alpha", webhookUrl: ALPHA_URL, webhookSecret: ALPHA_RAW_SECRET },
        },
      },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "t3_thread_read", arguments: {} } },
    ]),
  );
  const batchText = await batch.text();
  const batchBody = JSON.parse(batchText) as Array<{ id: number; error: { code: number } }>;
  assert.equal(batchBody.length, 2);
  assert.equal(batchBody[0]?.error.code, -32003);
  assert.equal(batchBody[1]?.error.code, -32003);
  assertNoLeak(batchText);
  assert.equal(hits.length, beforeHits);
  assert.equal(runtime.store.getExtraChannels().length, 0);
});

test("t3_wake_register_channel stores a stripped secret, pings, and stops at 16 channels", async () => {
  assert.equal(MAX_EXTRA_CHANNELS, 16);
  const hits: Hit[] = [];
  const lines: string[] = [];
  const { runtime } = harness({ hits, lines, respond: () => new Response("ok", { status: 200 }) });

  const invalid = await runtime.fetch(
    mcp("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "t3_wake_register_channel",
        arguments: { name: "bad name", webhookUrl: ALPHA_URL, webhookSecret: ALPHA_RAW_SECRET },
      },
    }),
  );
  const invalidText = await invalid.text();
  const invalidBody = JSON.parse(invalidText) as ToolResult;
  assert.equal(invalidBody.result?.isError, true);
  assert.equal(invalidBody.result?.structuredContent.ok, false);
  assert.equal(invalidBody.result?.structuredContent.error, "invalid name");
  assert.deepEqual(JSON.parse(invalidBody.result?.content[0]?.text ?? "{}"), invalidBody.result?.structuredContent);
  assertNoLeak(invalidText);
  assert.equal(runtime.store.getExtraChannels().length, 0);
  assert.equal(hits.length, 0);

  const registered = await runtime.fetch(
    mcp("/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "t3_wake_register_channel",
        arguments: { name: "bot-alpha", webhookUrl: ALPHA_URL, webhookSecret: ALPHA_RAW_SECRET },
      },
    }),
  );
  const registeredText = await registered.text();
  const registeredBody = JSON.parse(registeredText) as ToolResult;
  const payload = registeredBody.result?.structuredContent;
  assert.equal(registeredBody.result?.isError, undefined);
  assert.equal(payload?.ok, true);
  const channel = payload?.channel as { name: string; kind: string; fanOut: boolean; mcpPath: string; secretSet: boolean; configured: boolean };
  assert.equal(channel.name, "bot-alpha");
  assert.equal(channel.kind, "bearer");
  assert.equal(channel.fanOut, false);
  assert.equal(channel.configured, true);
  assert.equal(channel.secretSet, true);
  assert.equal(channel.mcpPath, "/mcp/bot-alpha");
  assert.equal(payload?.mcpUrl, `${PUBLIC}/mcp/bot-alpha`);
  assert.deepEqual(payload?.ping, { outcome: "accepted" });
  assert.deepEqual(JSON.parse(registeredBody.result?.content[0]?.text ?? "{}"), payload);
  assertNoLeak(registeredText);
  assertNoLeak(lines.join("\n"));
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, ALPHA_URL);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${ALPHA_SECRET}`);
  assert.equal(hits.some((hit) => hit.url === T3), false);
  const stored = runtime.store.getExtraChannels().find((item) => item.name === "bot-alpha");
  assert.ok(stored);
  assert.equal(stored.secret, ALPHA_SECRET);
  assert.equal(stored.url, ALPHA_URL);
  assert.equal(stored.fanOut, false);

  const beforeBatch = hits.length;
  const batch = await runtime.fetch(
    mcp("/mcp", [
      registerCall("b1", "ch-02"),
      registerCall("b2", "ch-03"),
    ]),
  );
  const batchText = await batch.text();
  const batchBody = JSON.parse(batchText) as ToolResult[];
  assert.equal(batchBody.length, 2);
  assert.equal(batchBody[0]?.result?.structuredContent.ok, true);
  assert.equal(batchBody[1]?.result?.structuredContent.ok, true);
  assert.equal(batchBody[0]?.result?.isError, undefined);
  assertNoLeak(batchText, ["extra-secret-ch-02", "extra-secret-ch-03", "https://bot.example/hooks/ch-02", "https://bot.example/hooks/ch-03"]);
  assert.equal(hits.length, beforeBatch);
  assert.equal(runtime.store.getExtraChannels().length, 3);

  for (let index = 4; index <= MAX_EXTRA_CHANNELS; index += 1) {
    const name = `ch-${String(index).padStart(2, "0")}`;
    const response = await runtime.fetch(mcp("/mcp", registerCall(index, name)));
    const body = (await response.json()) as ToolResult;
    assert.equal(body.result?.structuredContent.ok, true, name);
  }
  assert.equal(runtime.store.getExtraChannels().length, MAX_EXTRA_CHANNELS);

  const overflowSecret = "extra-secret-ch-17";
  const overflowUrl = "https://bot.example/hooks/ch-17";
  const overflow = await runtime.fetch(mcp("/mcp", registerCall(17, "ch-17")));
  const overflowText = await overflow.text();
  const overflowBody = JSON.parse(overflowText) as ToolResult;
  assert.equal(overflowBody.result?.isError, true);
  assert.equal(overflowBody.result?.structuredContent.ok, false);
  assert.equal(overflowBody.result?.structuredContent.error, "too many channels");
  assertNoLeak(overflowText, [overflowSecret, overflowUrl]);
  assert.equal(runtime.store.getExtraChannels().length, MAX_EXTRA_CHANNELS);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.name === "ch-17"), false);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.secret === overflowSecret), false);

  const plain = harness({
    config: { publicBaseUrl: "http://wake.example" },
    respond: () => new Response("ok", { status: 200 }),
  });
  const relative = await plain.runtime.fetch(
    mcp("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "t3_wake_register_channel",
        arguments: { name: "plain-bot", webhookUrl: ALPHA_URL, webhookSecret: ALPHA_RAW_SECRET, test: false },
      },
    }),
  );
  const relativeText = await relative.text();
  const relativeBody = JSON.parse(relativeText) as ToolResult;
  assert.equal(relativeBody.result?.structuredContent.ok, true);
  assert.equal("mcpUrl" in (relativeBody.result?.structuredContent ?? {}), false);
  assert.equal((relativeBody.result.structuredContent.channel as { mcpPath: string }).mcpPath, "/mcp/plain-bot");
  assertNoLeak(relativeText);
});

test("t3_wake_bind_thread routes a shared /mcp launch only to that bot", async () => {
  const hits: Hit[] = [];
  const { runtime } = harness({
    hits,
    config: {
      webhookUrl: DEFAULT_URL,
      webhookSecret: DEFAULT_SECRET,
      webhookTargets: { alerts: { url: ALERTS_URL, secret: ALERTS_SECRET } },
    },
    respond: (hit) => {
      if (hit.url !== T3) return new Response("ok", { status: 200 });
      let parsed: unknown;
      try {
        parsed = JSON.parse(hit.body) as unknown;
      } catch {
        return new Response("bad", { status: 500 });
      }
      const batch = Array.isArray(parsed);
      const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      const results = items.map((item) => {
        const record = item as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: { title?: string } };
        };
        if (record.method === "tools/call" && record.params?.name === "t3_thread_launch") {
          const title = record.params.arguments?.title ?? "Alpha thread";
          return {
            jsonrpc: "2.0",
            id: record.id,
            result: {
              structuredContent: {
                threadId: title === "second" ? THREAD_2 : THREAD,
                environmentId: ENV,
                title,
              },
            },
          };
        }
        return { jsonrpc: "2.0", id: record.id, result: { content: [{ type: "text", text: "ok" }] } };
      });
      return new Response(JSON.stringify(batch ? results : results[0]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const alpha = (await (
    await runtime.fetch(
      mcp("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "t3_wake_register_channel",
          arguments: { name: "bot-alpha", webhookUrl: ALPHA_URL, webhookSecret: ALPHA_RAW_SECRET },
        },
      }),
    )
  ).json()) as ToolResult;
  assert.equal(alpha.result?.structuredContent.ok, true);
  const beta = (await (
    await runtime.fetch(
      mcp("/mcp", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "t3_wake_register_channel",
          arguments: {
            name: "bot-beta",
            webhookUrl: BETA_URL,
            webhookSecret: BETA_SECRET,
            fanOut: true,
            test: false,
          },
        },
      }),
    )
  ).json()) as ToolResult;
  assert.equal(beta.result?.structuredContent.ok, true);
  assert.equal((beta.result.structuredContent.channel as { fanOut: boolean }).fanOut, true);

  const launched = await runtime.fetch(
    mcp("/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "Alpha thread" } },
    }),
  );
  assert.equal(launched.status, 200);
  const shared = runtime.store.listRegistrations().find((row) => row.threadId === THREAD);
  assert.ok(shared);
  assert.equal(shared.webhookTarget, null);

  const bound = (await (
    await runtime.fetch(
      mcp("/mcp", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "t3_wake_bind_thread",
          arguments: {
            threadId: THREAD,
            target: "bot-alpha",
            title: "Alpha thread",
            link: "https://example.invalid/threads/alpha",
          },
        },
      }),
    )
  ).json()) as ToolResult;
  assert.equal(bound.result?.isError, undefined);
  assert.deepEqual(bound.result?.structuredContent, {
    ok: true,
    threadId: THREAD,
    environmentId: ENV,
    target: "bot-alpha",
  });
  assert.equal(hits.some((hit) => hit.body.includes("t3_wake_bind_thread")), false);
  const registration = runtime.store.listRegistrations().find((row) => row.threadId === THREAD);
  assert.ok(registration);
  assert.equal(registration.webhookTarget, "bot-alpha");
  assert.equal(registration.title, "Alpha thread");
  assert.equal(registration.link, "https://example.invalid/threads/alpha");

  await runtime.fetch(
    mcp("/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "second" } },
    }),
  );
  const mixedResponse = await runtime.fetch(
    mcp("/mcp", [
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "t3_thread_read", arguments: { threadId: THREAD_2 } } },
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "t3_wake_bind_thread", arguments: { threadId: THREAD_2, target: "bot-alpha" } },
      },
    ]),
  );
  const mixed = (await mixedResponse.json()) as ToolResult[];
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0]?.result?.content[0]?.text, "ok");
  assert.equal(mixed[1]?.result?.structuredContent.ok, true);
  assert.equal(mixed[1]?.result?.structuredContent.target, "bot-alpha");
  const mixedHit = hits.find((hit) => hit.url === T3 && hit.body.includes("t3_thread_read"));
  assert.ok(mixedHit);
  assert.equal(mixedHit.body.includes("t3_wake_bind_thread"), false);
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === THREAD_2)?.webhookTarget, "bot-alpha");

  const unknownText = await (
    await runtime.fetch(
      mcp("/mcp", {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "t3_wake_bind_thread",
          arguments: { threadId: "thread-unknown", target: "https://evil.example/secret-hook" },
        },
      }),
    )
  ).text();
  const unknown = JSON.parse(unknownText) as ToolResult;
  assert.equal(unknown.result?.isError, true);
  assert.equal(unknown.result?.structuredContent.ok, false);
  assert.equal(unknown.result?.structuredContent.error, "unknown target");
  assert.equal(unknownText.includes("https://evil.example/secret-hook"), false);
  assert.equal(runtime.store.listRegistrations().some((row) => row.threadId === "thread-unknown"), false);

  const missing = (await (
    await runtime.fetch(
      mcp("/mcp", {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "t3_wake_bind_thread", arguments: { target: "bot-alpha", webhookSecret: ALPHA_RAW_SECRET } },
      }),
    )
  ).text());
  const missingBody = JSON.parse(missing) as ToolResult;
  assert.equal(missingBody.result?.isError, true);
  assert.equal(missingBody.result?.structuredContent.error, "threadId is required");
  assertNoLeak(missing);

  const alerts = (await (
    await runtime.fetch(
      mcp("/mcp", {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "t3_wake_bind_thread", arguments: { threadId: "thread-alerts", target: "alerts" } },
      }),
    )
  ).json()) as ToolResult;
  assert.equal(alerts.result?.structuredContent.ok, true);
  assert.equal(alerts.result?.structuredContent.target, "alerts");
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-alerts")?.webhookTarget, "alerts");

  const secret = generateWebhookSecret();
  runtime.store.setSigningSecret(secret);
  const event = {
    eventId: "evt-alpha",
    name: "thread.run_settled",
    timestamp: WHEN,
    data: { threadId: THREAD, runId: RUN, outcome: "completed", occurredAt: WHEN, environmentId: ENV },
  };
  const raw = JSON.stringify(event);
  const timestampSec = Math.floor(NOW / 1000);
  const signature = await signStandardWebhook({ secret, webhookId: "msg-alpha", timestampSec, rawBody: raw });
  hits.length = 0;
  const delivered = await runtime.fetch(
    new Request(`${PUBLIC}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": "msg-alpha",
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
      },
      body: raw,
    }),
  );
  assert.equal(delivered.status, 200);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, ALPHA_URL);
  assert.equal(hits[0]?.headers.authorization, `Bearer ${ALPHA_SECRET}`);
  const wake = JSON.parse(hits[0]?.body ?? "{}") as { eventType?: string; threadId?: string };
  assert.equal(wake.eventType, "thread.run_settled");
  assert.equal(wake.threadId, THREAD);
  assert.equal(hits.some((hit) => hit.url === BETA_URL || hit.url === DEFAULT_URL || hit.url === ALERTS_URL || hit.url === T3), false);
});

test("cloudflare sources do not import node builtins", async () => {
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
  const pattern = /(?:from\s+|require\(\s*|import\(\s*)["']node:/;
  assert.equal(files.length > 0, true);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.equal(pattern.test(text), false, file);
  }
});

function registerCall(id: number | string, name: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "t3_wake_register_channel",
      arguments: {
        name,
        webhookUrl: `https://bot.example/hooks/${name}`,
        webhookSecret: `extra-secret-${name}`,
        test: false,
      },
    },
  };
}
