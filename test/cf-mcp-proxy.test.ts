import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import type { CfConfig } from "../src/cf/config.ts";
import { cfRedactionSecrets, parseCfConfig } from "../src/cf/config.ts";
import type { CfEnv, CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { WakeBridgeRuntime } from "../src/cf/worker-core.ts";
import type { Clock } from "../src/clock.ts";
import { settledDedupKey } from "../src/domain.ts";
import { redact } from "../src/redact.ts";
import { generateWebhookSecret, signStandardWebhook } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "00000000-0000-4000-8000-000000000011";
const THREAD_A = "00000000-0000-4000-8000-0000000000a1";
const THREAD_B = "00000000-0000-4000-8000-0000000000b2";
const THREAD_C = "00000000-0000-4000-8000-0000000000c3";
const THREAD_D = "00000000-0000-4000-8000-0000000000d4";
const THREAD_E = "00000000-0000-4000-8000-0000000000e5";
const RUN = "00000000-0000-4000-8000-0000000000f6";
const PROJECT = "00000000-0000-4000-8000-0000000000p7";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const PROXY = "proxy-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const WEBHOOK_SECRET = "webhook-secret-do-not-leak";
const WEBHOOK_URL = "https://hook.example/do-not-leak-url";
const ALERTS_URL = "https://alerts.example/hook";
const ALERTS_SECRET = "alerts-secret-do-not-leak";
const PAGES_URL = "https://pages.example/hook";
const PAGES_SECRET = "pages-secret-do-not-leak";
const PUBLIC_BASE = "https://wake.example";
const T3 = "https://mcp.example/t3";
const LINK = "https://example.invalid/threads/ship";

const SECRETS = [ADMIN, PROXY, UPSTREAM, WEBHOOK_SECRET, ALERTS_SECRET, PAGES_SECRET, WEBHOOK_URL];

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

function recordingFetch(hits: Hit[], respond: (hit: Hit) => Response | Promise<Response>): FetchLike {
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

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: PUBLIC_BASE,
    adminSecret: ADMIN,
    environmentId: ENV,
    webhookUrl: WEBHOOK_URL,
    webhookSecret: WEBHOOK_SECRET,
    webhookTargets: {
      alerts: { url: ALERTS_URL, secret: ALERTS_SECRET },
      pages: { url: PAGES_URL, secret: PAGES_SECRET },
    },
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
  respond?: (hit: Hit) => Response | Promise<Response>;
  lines?: string[];
  alarms?: number[];
}): {
  runtime: WakeBridgeRuntime;
  hits: Hit[];
  lines: string[];
  alarms: number[];
} {
  const db = new DatabaseSync(":memory:");
  const hits = options.hits ?? [];
  const lines = options.lines ?? [];
  const alarms = options.alarms ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(db),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond ?? (() => new Response("{}", { status: 200 }))),
    clock: clockAt(NOW),
    sessionFactory: async () => {
      throw new Error("unexpected session");
    },
    scheduleAlarm: (epochMs) => {
      alarms.push(epochMs);
    },
    log: { log: (line) => lines.push(line) },
  });
  return { runtime, hits, lines, alarms };
}

const OAUTH_METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC_BASE}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

function saveUpstreamToken(runtime: WakeBridgeRuntime, accessToken: string): void {
  const provider = new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined);
  provider.saveTokens({ access_token: accessToken, token_type: "Bearer" });
}

function mcpRequest(pathname: string, token: string | undefined, body?: unknown, method = "POST"): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
  return new Request(`${PUBLIC_BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined || method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body),
  });
}

function assertNoSecrets(text: string, extra: readonly string[] = []): void {
  for (const secret of [...SECRETS, ...extra]) {
    assert.equal(text.includes(secret), false, `leaked secret into: ${text.slice(0, 180)}`);
  }
}

function rejectAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error(message)), ms);
  });
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

test("parseCfConfig proxy defaults, no admin fallback, deny list, and redaction", () => {
  const defaults = parseCfConfig({} as unknown as CfEnv);
  assert.equal(defaults.enableMcpProxy, false);
  assert.deepEqual(defaults.mcpProxyDenyTools, []);
  assert.equal(defaults.mcpProxySecret, "");

  const disabled = parseCfConfig({ ENABLE_MCP_PROXY: "false", ADMIN_SECRET: ADMIN } as unknown as CfEnv);
  assert.equal(disabled.enableMcpProxy, false);
  assert.equal(disabled.mcpProxySecret, "");

  const enabledWithoutStatic = parseCfConfig({ ENABLE_MCP_PROXY: "true", ADMIN_SECRET: ADMIN } as unknown as CfEnv);
  assert.equal(enabledWithoutStatic.enableMcpProxy, true);
  assert.equal(enabledWithoutStatic.mcpProxySecret, "");

  const enabled = parseCfConfig({
    ENABLE_MCP_PROXY: "true",
    ADMIN_SECRET: ADMIN,
    MCP_PROXY_SECRET: PROXY,
    MCP_PROXY_DENY_TOOLS: " danger_tool, other_tool , ,third ",
  } as unknown as CfEnv);
  assert.equal(enabled.enableMcpProxy, true);
  assert.equal(enabled.mcpProxySecret, PROXY);
  assert.deepEqual(enabled.mcpProxyDenyTools, ["danger_tool", "other_tool", "third"]);
  assert.equal(cfRedactionSecrets(enabled).includes(PROXY), true);
  assert.equal(redact(`token ${PROXY} admin ${ADMIN}`, cfRedactionSecrets(enabled)).includes(PROXY), false);
  assert.equal(redact(`token ${PROXY} admin ${ADMIN}`, cfRedactionSecrets(enabled)).includes(ADMIN), false);
});

test("MCP proxy is disabled by default and named routes stay 404", async () => {
  const unset = parseCfConfig({ ADMIN_SECRET: ADMIN, T3_MCP_URL: T3 } as unknown as CfEnv);
  const hits: Hit[] = [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: unset,
    fetchImpl: recordingFetch(hits, () => new Response("nope", { status: 500 })),
    clock: clockAt(NOW),
    sessionFactory: async () => {
      throw new Error("unexpected session");
    },
  });
  saveUpstreamToken(runtime, UPSTREAM);
  for (const path of ["/mcp", "/mcp/alerts"]) {
    const response = await runtime.fetch(mcpRequest(path, ADMIN, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not found" });
  }
  const explicit = await harness({ config: { enableMcpProxy: false } }).runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
  );
  assert.equal(explicit.status, 404);
  assert.equal(hits.length, 0);

  const status = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/admin/status`, { headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  const statusText = await status.text();
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(statusText).mcpProxyEnabled, false);
  assertNoSecrets(statusText);
});

test("proxy auth, target checks, and upstream header injection", async () => {
  const hits: Hit[] = [];
  const { runtime, lines } = harness({
    hits,
    respond: (hit) =>
      new Response(JSON.stringify({ echoed: hit.body }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "sess-up",
          "mcp-protocol-version": "2025-06-18",
          authorization: `Bearer ${UPSTREAM}`,
        },
      }),
  });
  saveUpstreamToken(runtime, UPSTREAM);

  const missing = await runtime.fetch(mcpRequest("/mcp", undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(missing.status, 401);
  assert.equal(
    missing.headers.get("www-authenticate"),
    `Bearer resource_metadata="${PUBLIC_BASE}/.well-known/oauth-protected-resource/mcp"`,
  );
  assert.deepEqual(await missing.json(), { error: "unauthorized" });

  const wrong = await runtime.fetch(mcpRequest("/mcp", "wrong-secret", { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(wrong.status, 401);
  assert.equal(
    wrong.headers.get("www-authenticate"),
    `Bearer resource_metadata="${PUBLIC_BASE}/.well-known/oauth-protected-resource/mcp"`,
  );
  assertNoSecrets(await wrong.text());

  const emptySecret = harness({ config: { mcpProxySecret: "" } });
  saveUpstreamToken(emptySecret.runtime, UPSTREAM);
  const closed = await emptySecret.runtime.fetch(mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(closed.status, 401);
  assert.equal(
    closed.headers.get("www-authenticate"),
    `Bearer resource_metadata="${PUBLIC_BASE}/.well-known/oauth-protected-resource/mcp"`,
  );

  const unknown = await runtime.fetch(mcpRequest("/mcp/missing", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(unknown.status, 404);
  const nested = await runtime.fetch(mcpRequest("/mcp/a/b", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(nested.status, 404);
  const dotted = await runtime.fetch(mcpRequest("/mcp/has.dot", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(dotted.status, 404);
  assert.equal(hits.length, 0);

  const method = await runtime.fetch(mcpRequest("/mcp", PROXY, undefined, "PUT"));
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET, POST, DELETE");

  const noToken = harness({ config: { mcpProxySecret: PROXY } });
  const unready = await noToken.runtime.fetch(mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.equal(unready.status, 503);
  assert.deepEqual(await unready.json(), { error: "upstream_unauthorized", hint: "complete /oauth/start first" });

  const raw = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
  const request = new Request(`${PUBLIC_BASE}/mcp/alerts?session=abc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${PROXY}`,
      "content-type": "application/json",
      "mcp-session-id": "sess-in",
      "mcp-protocol-version": "2025-06-18",
      "x-request-id": "req-1",
      "proxy-authorization": `Basic ${PROXY}`,
    },
    body: raw,
  });
  const response = await runtime.fetch(request);
  const responseText = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("mcp-session-id"), "sess-up");
  assert.equal(response.headers.get("mcp-protocol-version"), "2025-06-18");
  assert.equal(response.headers.get("authorization"), null);
  assertNoSecrets(responseText);
  assert.equal(hits.length, 1);
  const hit = hits[0];
  assert.ok(hit);
  assert.equal(hit.url, `${T3}?session=abc`);
  assert.equal(hit.method, "POST");
  assert.equal(hit.body, raw);
  assert.equal(hit.headers.authorization, `Bearer ${UPSTREAM}`);
  assert.equal(hit.headers["mcp-session-id"], "sess-in");
  assert.equal(hit.headers["mcp-protocol-version"], "2025-06-18");
  assert.equal(hit.headers["x-request-id"], "req-1");
  assert.equal(hit.headers["proxy-authorization"], undefined);
  assert.equal(hit.headers.host, undefined);
  assert.equal(hit.headers.connection, undefined);
  assert.equal(hit.headers["content-length"], undefined);
  assert.equal(hit.headers.authorization?.includes(PROXY), false);
  assertNoSecrets(lines.join("\n"));
});

test("tools/list, t3_thread_read, GET, and DELETE pass through session headers", async () => {
  const hits: Hit[] = [];
  const listBody = {
    jsonrpc: "2.0",
    id: 2,
    result: { tools: [{ name: "t3_thread_read" }, { name: "t3_thread_launch" }] },
  };
  const readBody = { jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "thread ok" }] } };
  const { runtime } = harness({
    hits,
    respond: (hit) => {
      if (hit.method === "GET") {
        return new Response(null, {
          status: 200,
          headers: { "mcp-session-id": "sess-get", "mcp-protocol-version": "2025-06-18" },
        });
      }
      if (hit.method === "DELETE") {
        return jsonResponse({ ok: true }, { "mcp-session-id": "sess-del", "mcp-protocol-version": "2025-06-18" });
      }
      const rpc = JSON.parse(hit.body) as { method?: string; params?: { name?: string } };
      if (rpc.method === "tools/list") {
        return jsonResponse(listBody, { "mcp-session-id": "sess-list", "mcp-protocol-version": "2025-06-18" });
      }
      assert.equal(rpc.params?.name, "t3_thread_read");
      return jsonResponse(readBody, { "mcp-session-id": "sess-read", "mcp-protocol-version": "2025-06-18" });
    },
  });
  saveUpstreamToken(runtime, UPSTREAM);

  const listed = await runtime.fetch(
    mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("mcp-session-id"), "sess-list");
  assert.equal(listed.headers.get("mcp-protocol-version"), "2025-06-18");
  const listedJson = (await listed.json()) as {
    jsonrpc: string;
    id: number;
    result: { tools: Array<{ name: string }> };
  };
  assert.equal(listedJson.jsonrpc, listBody.jsonrpc);
  assert.equal(listedJson.id, listBody.id);
  assert.deepEqual(listedJson.result.tools.slice(0, listBody.result.tools.length), listBody.result.tools);
  assert.deepEqual(
    listedJson.result.tools.slice(listBody.result.tools.length).map((tool) => tool.name),
    ["t3_wake_register_channel", "t3_wake_bind_thread", "t3_wake_inbox", "t3_wake_ack", "t3_wake_status"],
  );

  const read = await runtime.fetch(
    mcpRequest("/mcp", PROXY, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "t3_thread_read", arguments: { threadId: THREAD_A } },
    }),
  );
  assert.equal(read.headers.get("mcp-session-id"), "sess-read");
  assert.deepEqual(await read.json(), readBody);

  const got = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${PROXY}`, "mcp-protocol-version": "2025-06-18" },
    }),
  );
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("mcp-session-id"), "sess-get");
  assert.equal(got.headers.get("mcp-protocol-version"), "2025-06-18");

  const deleted = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/mcp/alerts`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${PROXY}`, "mcp-session-id": "sess-del-in" },
    }),
  );
  assert.equal(deleted.status, 200);
  assert.equal(deleted.headers.get("mcp-session-id"), "sess-del");
  assert.deepEqual(await deleted.json(), { ok: true });
  assert.equal(runtime.store.listRegistrations().length, 0);
  assert.deepEqual(
    hits.map((hit) => hit.method),
    ["POST", "POST", "GET", "DELETE"],
  );
  assert.equal(hits[3]?.url, T3);
  assert.equal(hits.every((hit) => hit.headers.authorization === `Bearer ${UPSTREAM}`), true);
});

test("auto-register from JSON launch and send, with subscription-gated alarms", async () => {
  const hits: Hit[] = [];
  const lines: string[] = [];
  const alarms: number[] = [];
  const { runtime } = harness({
    hits,
    lines,
    alarms,
    respond: (hit) => {
      const rpc = JSON.parse(hit.body) as {
        id?: unknown;
        params?: { name?: string; arguments?: { threadId?: string } };
      };
      if (rpc.id === "bad") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: "bad",
          result: { content: [{ type: "text", text: "not-json" }] },
        });
      }
      if (rpc.params?.arguments?.threadId === THREAD_B || rpc.id === "content") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: "content",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  threadId: THREAD_B,
                  projectId: PROJECT,
                  title: "from-content",
                  link: LINK,
                }),
              },
            ],
          },
        });
      }
      if (rpc.params?.arguments?.threadId === THREAD_C || rpc.id === "nested") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: rpc.id ?? "nested",
          result: {
            structuredContent: { thread: { id: THREAD_C, environmentId: ENV } },
            content: [{ type: "text", text: JSON.stringify({ threadId: "other-thread", title: "from-content" }) }],
          },
        });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: "structured",
        result: {
          structuredContent: {
            threadId: THREAD_A,
            environmentId: ENV,
            projectId: PROJECT,
            title: "from-structured",
            link: LINK,
            runId: "run-must-not-stick",
          },
          content: [{ type: "text", text: JSON.stringify({ threadId: "other-thread", title: "from-content" }) }],
        },
      });
    },
  });
  saveUpstreamToken(runtime, UPSTREAM);
  runtime.store.recordRetiredThread(ENV, THREAD_A, "old-run", WHEN);

  const bad = await runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, {
      jsonrpc: "2.0",
      id: "bad",
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "no-thread" } },
    }),
  );
  assert.equal(bad.status, 200);
  assert.equal((await bad.json() as { id: string }).id, "bad");
  assert.equal(runtime.store.listRegistrations().length, 0);
  assert.equal(lines.some((line) => line.includes("mcp proxy auto-register skipped")), true);
  assertNoSecrets(lines.join("\n"));

  const launched = await runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, {
      jsonrpc: "2.0",
      id: "structured",
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "from-args", projectId: "arg-project" } },
    }),
  );
  assert.equal(launched.status, 200);
  const launchedBody = (await launched.json()) as { result: { structuredContent: { title: string } } };
  assert.equal(launchedBody.result.structuredContent.title, "from-structured");
  const first = runtime.store.listRegistrations().find((row) => row.threadId === THREAD_A);
  assert.ok(first);
  assert.equal(first.environmentId, ENV);
  assert.equal(first.runId, null);
  assert.equal(first.projectId, PROJECT);
  assert.equal(first.title, "from-structured");
  assert.equal(first.link, LINK);
  assert.equal(first.webhookTarget, "alerts");
  assert.equal(runtime.store.getRetiredThread(ENV, THREAD_A), undefined);
  assert.deepEqual(alarms, []);

  runtime.store.saveSubscription({
    eventType: "thread.run_settled",
    subscriptionId: "sub-expired",
    secret: "whsec_expired",
    expiresAt: "2020-01-01T00:00:00.000Z",
    updatedAt: WHEN,
  });
  const content = await runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, {
      jsonrpc: "2.0",
      id: "content",
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "from-args" } },
    }),
  );
  assert.equal(content.status, 200);
  await content.text();
  const second = runtime.store.listRegistrations().find((row) => row.threadId === THREAD_B);
  assert.ok(second);
  assert.equal(second.title, "from-content");
  assert.equal(second.link, LINK);
  assert.equal(second.projectId, PROJECT);
  assert.equal(second.environmentId, ENV);
  assert.equal(second.runId, null);
  assert.equal(second.webhookTarget, "alerts");
  assert.deepEqual(alarms, []);

  runtime.store.saveSubscription({
    eventType: "thread.run_settled",
    subscriptionId: "sub-live",
    secret: "whsec_live",
    expiresAt: "2026-12-01T00:00:00.000Z",
    updatedAt: WHEN,
  });
  const nested = await runtime.fetch(
    mcpRequest("/mcp", PROXY, {
      jsonrpc: "2.0",
      id: "nested",
      method: "tools/call",
      params: {
        name: "t3_thread_launch",
        arguments: { threadId: THREAD_C, title: "from-args", projectId: PROJECT },
      },
    }),
  );
  assert.equal(nested.status, 200);
  await nested.text();
  const third = runtime.store.listRegistrations().find((row) => row.threadId === THREAD_C);
  assert.ok(third);
  assert.equal(third.webhookTarget, null);
  assert.equal(third.title, "from-args");
  assert.equal(third.projectId, PROJECT);
  assert.equal(third.link, null);
  assert.equal(third.runId, null);
  assert.deepEqual(alarms, [NOW + 500]);

  const again = await runtime.fetch(
    mcpRequest("/mcp", PROXY, {
      jsonrpc: "2.0",
      id: "nested",
      method: "tools/call",
      params: { name: "t3_thread_send", arguments: { threadId: THREAD_C, title: "still-args" } },
    }),
  );
  assert.equal(again.status, 200);
  await again.text();
  assert.deepEqual(alarms, [NOW + 500]);

  const moved = await runtime.fetch(
    mcpRequest("/mcp/pages", PROXY, {
      jsonrpc: "2.0",
      id: "nested",
      method: "tools/call",
      params: { name: "t3_thread_send", arguments: { threadId: THREAD_C, title: "still-args" } },
    }),
  );
  assert.equal(moved.status, 200);
  await moved.text();
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === THREAD_C)?.webhookTarget, "pages");
  assert.deepEqual(alarms, [NOW + 500, NOW + 500]);
  assertNoSecrets(lines.join("\n"));
});

test("SSE t3_thread_send is teed to the caller and auto-registers in the background", async () => {
  const progress = `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progress: 1 },
  })}\n\n`;
  const resultEvent = `: ping\nevent: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    result: {
      content: [
        { type: "text", text: "ignored" },
        {
          type: "text",
          text: JSON.stringify({
            thread: {
              id: THREAD_D,
              environmentId: ENV,
              projectId: PROJECT,
              title: "sse-title",
              link: LINK,
            },
            runId: "run-must-not-stick",
          }),
        },
      ],
    },
  })}\n\n`;
  const splitAt = Math.floor(resultEvent.length / 2);
  const head = progress;
  const tailA = resultEvent.slice(0, splitAt);
  const tailB = resultEvent.slice(splitAt);
  let releaseHold = (): void => undefined;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const encoder = new TextEncoder();
  let phase = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (phase === 0) {
        phase = 1;
        controller.enqueue(encoder.encode(head));
        return;
      }
      if (phase === 1) {
        phase = 2;
        await hold;
        controller.enqueue(encoder.encode(tailA));
        return;
      }
      controller.enqueue(encoder.encode(tailB));
      controller.close();
    },
  });

  const background: Promise<unknown>[] = [];
  const lines: string[] = [];
  const alarms: number[] = [];
  const { runtime } = harness({
    lines,
    alarms,
    respond: () =>
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "mcp-session-id": "sess-sse",
          "mcp-protocol-version": "2025-06-18",
        },
      }),
  });
  saveUpstreamToken(runtime, UPSTREAM);
  runtime.store.recordRetiredThread(ENV, THREAD_D, "old-run", WHEN);
  runtime.store.saveSubscription({
    eventType: "thread.run_settled",
    subscriptionId: "sub-live",
    secret: "whsec_live",
    expiresAt: "2026-12-01T00:00:00.000Z",
    updatedAt: WHEN,
  });

  const pending = runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "t3_thread_send",
        arguments: { threadId: "from-args", title: "from-args", environmentId: "env-arg" },
      },
    }),
    (promise) => {
      background.push(promise);
    },
  );
  const response = await Promise.race([pending, rejectAfter(1000, "proxy buffered the SSE response")]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type")?.startsWith("text/event-stream"), true);
  assert.equal(response.headers.get("mcp-session-id"), "sess-sse");
  assert.equal(response.headers.get("mcp-protocol-version"), "2025-06-18");
  releaseHold();
  const text = await Promise.race([response.text(), rejectAfter(1000, "SSE body did not finish")]);
  assert.equal(text, head + tailA + tailB);
  await Promise.race([Promise.all(background), rejectAfter(1000, "SSE inspect did not finish")]);
  const row = runtime.store.listRegistrations().find((item) => item.threadId === THREAD_D);
  assert.ok(row);
  assert.equal(row.environmentId, ENV);
  assert.equal(row.projectId, PROJECT);
  assert.equal(row.title, "sse-title");
  assert.equal(row.link, LINK);
  assert.equal(row.runId, null);
  assert.equal(row.webhookTarget, "alerts");
  assert.equal(runtime.store.getRetiredThread(ENV, THREAD_D), undefined);
  assert.deepEqual(alarms, [NOW + 500]);
  assert.equal(background.length, 1);
  assertNoSecrets(lines.join("\n"));
  assertNoSecrets(text);
});

test("launch through /mcp/alerts wakes the named target when the thread settles", async () => {
  const hits: Hit[] = [];
  const lines: string[] = [];
  const launch = {
    jsonrpc: "2.0",
    id: 11,
    result: {
      structuredContent: {
        threadId: THREAD_E,
        environmentId: ENV,
        projectId: PROJECT,
        title: "Ship the proxy",
        link: LINK,
        runId: RUN,
      },
    },
  };
  const { runtime } = harness({
    hits,
    lines,
    respond: (hit) => {
      if (hit.url === ALERTS_URL) return new Response("{}", { status: 200 });
      return jsonResponse(launch, { "mcp-session-id": "sess-launch" });
    },
  });
  saveUpstreamToken(runtime, UPSTREAM);
  const response = await runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "Ship the proxy" } },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("mcp-session-id"), "sess-launch");
  assert.deepEqual(await response.json(), launch);
  const registered = runtime.store.listRegistrations()[0];
  assert.ok(registered);
  assert.equal(registered.threadId, THREAD_E);
  assert.equal(registered.runId, null);
  assert.equal(registered.webhookTarget, "alerts");

  const secret = generateWebhookSecret();
  runtime.store.setSigningSecret(secret);
  const event = {
    eventId: "evt-settled",
    name: "thread.run_settled",
    timestamp: WHEN,
    data: {
      threadId: THREAD_E,
      runId: RUN,
      outcome: "completed",
      occurredAt: WHEN,
      projectId: PROJECT,
    },
  };
  const raw = JSON.stringify(event);
  const timestampSec = Math.floor(NOW / 1000);
  const signature = await signStandardWebhook({
    secret,
    webhookId: "msg_round_trip",
    timestampSec,
    rawBody: raw,
  });
  const delivered = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": "msg_round_trip",
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
      },
      body: raw,
    }),
  );
  assert.equal(delivered.status, 200);
  const wake = hits.find((hit) => hit.url === ALERTS_URL);
  assert.ok(wake);
  assert.equal(wake.headers.authorization, `Bearer ${ALERTS_SECRET}`);
  assert.equal(wake.headers["idempotency-key"], settledDedupKey(THREAD_E, RUN));
  const body = JSON.parse(wake.body) as { eventType?: string; title?: string; link?: string; threadId?: string };
  assert.equal(body.eventType, "thread.run_settled");
  assert.equal(body.threadId, THREAD_E);
  assert.equal(body.title, "Ship the proxy");
  assert.equal(body.link, LINK);
  assertNoSecrets(wake.body, [secret]);
  assertNoSecrets(lines.join("\n"), [secret]);
  const statusText = await (
    await runtime.fetch(new Request(`${PUBLIC_BASE}/admin/status`, { headers: { authorization: `Bearer ${ADMIN}` } }))
  ).text();
  assert.equal(JSON.parse(statusText).mcpProxyEnabled, true);
  assertNoSecrets(statusText, [secret]);
});

test("deny list strips tools/list entries and blocks tools/call before upstream", async () => {
  const hits: Hit[] = [];
  const { runtime } = harness({
    hits,
    config: { mcpProxyDenyTools: ["danger_tool"] },
    respond: () =>
      jsonResponse({
        jsonrpc: "2.0",
        id: 2,
        result: {
          tools: [
            { name: "t3_thread_launch", description: "launch" },
            { name: "danger_tool", description: "nope" },
            { name: "t3_thread_read", description: "read" },
          ],
        },
      }),
  });
  saveUpstreamToken(runtime, UPSTREAM);
  const listed = await runtime.fetch(
    mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  );
  const tools = (await listed.json()) as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(
    tools.result.tools.map((tool) => tool.name),
    ["t3_thread_launch", "t3_thread_read", "t3_wake_register_channel", "t3_wake_bind_thread", "t3_wake_inbox", "t3_wake_ack", "t3_wake_status"],
  );
  assert.equal(hits.length, 1);

  const blocked = await runtime.fetch(
    mcpRequest("/mcp", PROXY, {
      jsonrpc: "2.0",
      id: 0,
      method: "tools/call",
      params: { name: "danger_tool", arguments: { threadId: THREAD_A } },
    }),
  );
  assert.equal(blocked.status, 200);
  assert.deepEqual(await blocked.json(), {
    jsonrpc: "2.0",
    id: 0,
    error: { code: -32003, message: "tool disabled by proxy policy" },
  });
  assert.equal(hits.length, 1);
  assert.equal(runtime.store.listRegistrations().length, 0);
});

test("upstream 401 and 403 require reauth, alert once, and leak nothing", async () => {
  const hits: Hit[] = [];
  const lines: string[] = [];
  let upstreamStatus = 401;
  const { runtime } = harness({
    hits,
    lines,
    config: { reauthAlertEnabled: true },
    respond: (hit) => {
      if (hit.url === WEBHOOK_URL) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ access_token: UPSTREAM, admin: ADMIN, proxy: PROXY }), {
        status: upstreamStatus,
        headers: {
          "content-type": "application/json",
          "www-authenticate": `Bearer realm="${UPSTREAM}"`,
          authorization: `Bearer ${UPSTREAM}`,
        },
      });
    },
  });
  saveUpstreamToken(runtime, UPSTREAM);
  const first = await runtime.fetch(
    mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_thread_read", arguments: {} } }),
  );
  const firstText = await first.text();
  assert.equal(first.status, 502);
  assert.equal(firstText, JSON.stringify({ error: "upstream_reauth_required" }));
  assert.equal(first.headers.get("www-authenticate"), null);
  assertNoSecrets(firstText);
  assert.equal(runtime.store.authView().status, "reauth_required");
  assert.equal(runtime.store.authView().httpStatus, "401");
  const alert = hits.find((hit) => hit.url === WEBHOOK_URL);
  assert.ok(alert);
  const alertBody = JSON.parse(alert.body) as { eventType?: string; httpStatus?: number };
  assert.equal(alertBody.eventType, "daemon.reauth_required");
  assert.equal(alertBody.httpStatus, 401);
  assertNoSecrets(alert.body);
  assert.equal(alert.headers.authorization, `Bearer ${WEBHOOK_SECRET}`);

  upstreamStatus = 403;
  const second = await runtime.fetch(
    mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_thread_read", arguments: {} } }),
  );
  const secondText = await second.text();
  assert.equal(second.status, 502);
  assert.equal(secondText, JSON.stringify({ error: "upstream_reauth_required" }));
  assertNoSecrets(secondText);
  assert.equal(runtime.store.authView().httpStatus, "403");
  assert.equal(hits.filter((hit) => hit.url === WEBHOOK_URL).length, 1);
  assert.equal(lines.some((line) => line.includes("reauth alert suppressed")), true);
  assertNoSecrets(lines.join("\n"));

  const statusText = await (
    await runtime.fetch(new Request(`${PUBLIC_BASE}/admin/status`, { headers: { authorization: `Bearer ${ADMIN}` } }))
  ).text();
  assert.equal(JSON.parse(statusText).mcpProxyEnabled, true);
  assert.equal(JSON.parse(statusText).auth.status, "reauth_required");
  assertNoSecrets(statusText);

  const blown = harness({
    lines,
    respond: () => {
      throw new Error(`dial failed ${UPSTREAM} ${PROXY}`);
    },
  });
  saveUpstreamToken(blown.runtime, UPSTREAM);
  const failed = await blown.runtime.fetch(mcpRequest("/mcp", PROXY, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const failedText = await failed.text();
  assert.equal(failed.status, 502);
  assert.deepEqual(JSON.parse(failedText), { error: "upstream_unavailable" });
  assertNoSecrets(failedText);
  assertNoSecrets(blown.lines.join("\n"));
});

test("proxy audit hardening: auth before target lookup, batch deny, SSE tools/list filter, decoded headers, isError skip, poll alarm", async () => {
  const hits: Hit[] = [];
  const alarms: number[] = [];
  const { runtime } = harness({
    hits,
    alarms,
    config: { mcpProxyDenyTools: ["danger_tool"] },
    respond: (hit) => {
      const rpc = JSON.parse(hit.body) as { id?: unknown; method?: string; params?: { name?: string } };
      if (rpc.method === "tools/list") {
        const sse =
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "t3_thread_launch" },
                { name: "danger_tool" },
                { name: "t3_thread_read" },
              ],
            },
          })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "content-encoding": "gzip",
            etag: '"weak-1"',
          },
        });
      }
      if (rpc.id === "err-send") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "err-send",
            result: { isError: true, content: [{ type: "text", text: "thread not found" }] },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-encoding": "gzip",
            },
          },
        );
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          structuredContent: {
            threadId: THREAD_A,
            environmentId: ENV,
            title: "poll-launch",
          },
        },
      });
    },
  });
  saveUpstreamToken(runtime, UPSTREAM);

  // 1. Unauthenticated probe to unknown target returns 401 (no target-name oracle)
  const unauthTarget = await runtime.fetch(
    mcpRequest("/mcp/nonexistent", undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
  );
  assert.equal(unauthTarget.status, 401);
  assert.equal(
    unauthTarget.headers.get("www-authenticate"),
    `Bearer resource_metadata="${PUBLIC_BASE}/.well-known/oauth-protected-resource/mcp/nonexistent"`,
  );
  assert.equal(hits.length, 0);

  // 2. JSON-RPC batch containing a denied tool is blocked before upstream
  const batch = await runtime.fetch(
    mcpRequest("/mcp", PROXY, [
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "t3_thread_read", arguments: {} } },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "danger_tool", arguments: {} } },
    ]),
  );
  assert.equal(batch.status, 200);
  const batchBody = (await batch.json()) as Array<{ id: number; error: { code: number } }>;
  assert.equal(batchBody.length, 2);
  assert.equal(batchBody[1]?.id, 11);
  assert.equal(batchBody[1]?.error.code, -32003);
  assert.equal(hits.length, 0);

  // 3. SSE tools/list filters denied tools, strips content-encoding/etag, and strips inbound cookie
  const sseList = await runtime.fetch(
    new Request(`${PUBLIC_BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${PROXY}`,
        "content-type": "application/json",
        cookie: "session=secret-cookie",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list", params: {} }),
    }),
  );
  assert.equal(sseList.status, 200);
  assert.equal(sseList.headers.get("content-encoding"), null);
  assert.equal(sseList.headers.get("etag"), null);
  const sseText = await sseList.text();
  assert.equal(sseText.includes("danger_tool"), false);
  assert.equal(sseText.includes("t3_thread_launch"), true);
  assert.equal(sseText.includes("t3_thread_read"), true);
  assert.equal(hits[0]?.headers.cookie, undefined);

  // 4. Failed t3_thread_send (isError: true) does not register args.threadId and strips decoded content-encoding
  const errSend = await runtime.fetch(
    mcpRequest("/mcp/alerts", PROXY, {
      jsonrpc: "2.0",
      id: "err-send",
      method: "tools/call",
      params: { name: "t3_thread_send", arguments: { threadId: THREAD_B } },
    }),
  );
  assert.equal(errSend.status, 200);
  assert.equal(errSend.headers.get("content-encoding"), null);
  assert.equal(runtime.store.listRegistrations().length, 0);

  // 5. Poll-mode cold start arms a near-term alarm on new thread launch
  runtime.store.setMeta("active_ingress", "poll");
  const pollLaunch = await runtime.fetch(
    mcpRequest("/mcp", PROXY, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "t3_thread_launch", arguments: { title: "poll-launch" } },
    }),
  );
  assert.equal(pollLaunch.status, 200);
  assert.equal(runtime.store.listRegistrations().length, 1);
  assert.deepEqual(alarms, [NOW + 500]);
});
