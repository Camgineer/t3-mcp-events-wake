import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SdkErrorCode, SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client";

import { iso, type Clock } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { EVENTS_EXTENSION, type Registration } from "../src/domain.ts";
import { runCycles } from "../src/loop.ts";
import { FileOAuthClientProvider } from "../src/oauth-file.ts";
import { pollParams } from "../src/protocol.ts";
import { redact, createLogger } from "../src/redact.ts";
import { assertEventsReady, mapSdkError, withEventNameHeader } from "../src/sdk-session.ts";
import { ReauthRequiredError, StaleCursorError } from "../src/session.ts";
import { Store, emptyRegistration } from "../src/store.ts";
import { JsonRpcEventsSession, listenRpc, type RpcCall, type RpcResult } from "./json-rpc-session.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const RUN_ID = "00000000-0000-4000-8000-000000000003";
const RUN_TWO = "00000000-0000-4000-8000-000000000013";
const PROJECT_ID = "00000000-0000-4000-8000-000000000004";
const OTHER_THREAD = "00000000-0000-4000-8000-000000000099";
const SECRET = "fixture-bearer-secret-9f3c";
const WHEN = "2026-11-01T00:00:00.000Z";

type HookHit = { body: unknown; authorization: string | null };

type Fixture = {
  dir: string;
  config: Config;
  store: Store;
  session: JsonRpcEventsSession;
  clock: Clock;
  lines: string[];
  hits: HookHit[];
  calls: RpcCall[];
};

function clockAt(start: number): Clock {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function settledData(runId: string, threadId = THREAD_ID, child = false) {
  return {
    id: `milestone-${runId}`,
    occurredAt: WHEN,
    projectId: PROJECT_ID,
    threadId,
    parentThreadId: null,
    actor: { kind: "user" },
    isSubagentChild: child,
    runId,
    outcome: "completed",
  };
}

function inputData(requestId: string, runId: string = RUN_ID) {
  return {
    id: `milestone-${requestId}`,
    occurredAt: WHEN,
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    parentThreadId: null,
    actor: { kind: "user" },
    isSubagentChild: false,
    runId,
    requestId,
    kind: "approval",
  };
}

function pollEvent(eventId: string, data: unknown) {
  return { eventId, timestamp: WHEN, data };
}

function emptyPage(cursor: string) {
  return { events: [], cursor, hasMore: false, truncated: false };
}

function listedTypes(): RpcResult {
  return {
    result: {
      events: [
        { name: "thread.run_settled", delivery: ["poll"] },
        { name: "thread.needs_input", delivery: ["poll"] },
      ],
    },
  };
}

function threadPayload(status: string, runId = RUN_ID, pending = 0) {
  return {
    thread: {
      projectId: PROJECT_ID,
      title: "fixture",
      link: "https://example.invalid/threads/fixture",
      status: pending > 0 ? "waiting" : "idle",
      latestRunId: runId,
      activeRunId: null,
      pendingRequestCount: pending,
    },
    recentRuns: [{ runId, status, completedAt: WHEN }],
  };
}

async function listenWebhook(
  decide: (index: number) => { status: number; body: string },
): Promise<{ url: string; hits: HookHit[]; close: () => Promise<void> }> {
  const hits: HookHit[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = raw;
    try {
      body = JSON.parse(raw) as unknown;
    } catch {
      body = raw;
    }
    const header = request.headers.authorization;
    hits.push({ body, authorization: typeof header === "string" ? header : null });
    const outcome = decide(hits.length);
    const encoded = outcome.body;
    response.writeHead(outcome.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(encoded),
    });
    response.end(encoded);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("webhook mock has no port");
  return {
    url: `http://127.0.0.1:${address.port}/hooks/routine`,
    hits,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function withFixture(
  handle: (call: RpcCall) => RpcResult | Promise<RpcResult>,
  run: (ctx: Fixture) => Promise<void>,
  options?: {
    config?: Partial<Config>;
    hook?: (index: number) => { status: number; body: string };
  },
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-"));
  const calls: RpcCall[] = [];
  let store: Store | undefined;
  let closeRpc = async () => {};
  let closeHook = async () => {};
  try {
    const rpc = await listenRpc(async (call) => {
      calls.push(call);
      return handle(call);
    });
    closeRpc = rpc.close;
    const hook = await listenWebhook(
      options?.hook ?? (() => ({ status: 200, body: '{"ok":true}' })),
    );
    closeHook = hook.close;
    const config: Config = {
      t3McpUrl: rpc.url,
      oauthTokenPath: join(dir, "oauth-tokens.json"),
      oauthCallbackPort: 9,
      oauthRedirectUrl: "http://127.0.0.1:9/callback",
      oauthTimeoutMs: 1000,
      webhookUrl: hook.url,
      webhookSecret: SECRET,
      databasePath: join(dir, "wake.sqlite"),
      registryPath: join(dir, "registry.json"),
      environmentId: ENV_ID,
      whitelist: { environmentIds: [], threadIds: [], runIds: [] },
      workflowRunIds: [],
      pollIntervalMs: 0,
      pollMinIntervalMs: 0,
      pollMaxEvents: 50,
      pollMaxAgeMs: null,
      includeSubagentChildren: false,
      maxSendsPerHour: 60,
      ...options?.config,
    };
    store = new Store(config.databasePath);
    const lines: string[] = [];
    await run({
      dir,
      config,
      store,
      session: new JsonRpcEventsSession(rpc.url),
      clock: clockAt(Date.parse(WHEN)),
      lines,
      hits: hook.hits,
      calls,
    });
    assert.equal(lines.join("\n").includes(SECRET), false);
    const database = await readFile(config.databasePath);
    assert.equal(database.includes(Buffer.from(SECRET)), false);
    const registry = await readFile(config.registryPath, "utf8").catch(() => "");
    assert.equal(registry.includes(SECRET), false);
    assert.equal(registry.includes(hook.url), false);
  } finally {
    store?.close();
    await closeRpc();
    await closeHook();
    await rm(dir, { recursive: true, force: true });
  }
}

function register(store: Store, overrides?: Partial<Registration>): void {
  const base = emptyRegistration({
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    runId: RUN_ID,
    projectId: PROJECT_ID,
    title: "fixture",
    link: "https://example.invalid/threads/fixture",
    registeredAt: WHEN,
  });
  store.upsertRegistration({ ...base, ...overrides });
}

function arm(store: Store, clock: Clock, overrides?: Partial<Registration>): void {
  const now = iso(clock);
  store.setBootstrapped(now);
  store.saveCursor("thread.run_settled", "cursor-kept", now);
  store.saveCursor("thread.needs_input", "cursor-kept", now);
  register(store, { snapshotted: true, ...overrides });
}

async function cycle(ctx: Fixture, maxCycles = 1): Promise<void> {
  await runCycles({
    config: ctx.config,
    session: ctx.session,
    store: ctx.store,
    clock: ctx.clock,
    log: createLogger([ctx.config.webhookSecret], (line) => ctx.lines.push(line)),
    fetchImpl: globalThis.fetch,
    maxCycles,
  });
}

function polls(ctx: Fixture): RpcCall[] {
  return ctx.calls.filter((call) => call.method === "events/poll");
}

test("poll params keep a null cursor and omit subagent children", () => {
  const params = pollParams({
    name: "thread.run_settled",
    arguments: { threadIds: [THREAD_ID], includeSubagentChildren: false },
    cursor: null,
    maxEvents: 50,
  });
  assert.equal(params.cursor, null);
  assert.equal("includeSubagentChildren" in (params.arguments as object), false);
  const included = pollParams({
    name: "thread.needs_input",
    arguments: { includeSubagentChildren: true },
    cursor: "abc",
  });
  assert.equal(
    (included.arguments as { includeSubagentChildren?: boolean }).includeSubagentChildren,
    true,
  );
});

test("events readiness requires the extension and both watched types", async () => {
  const ready = {
    getProtocolEra: () => "modern" as const,
    getServerCapabilities: () => ({ extensions: { [EVENTS_EXTENSION]: {} } }),
    async request() {
      return {
        events: [
          { name: "thread.run_settled", delivery: ["poll"] },
          { name: "thread.needs_input", delivery: ["poll"] },
        ],
      };
    },
    async listTools() {
      return { tools: [] };
    },
    async callTool() {
      return {};
    },
    async close() {},
  };
  await assertEventsReady(ready);
  await assert.rejects(
    () => assertEventsReady({ ...ready, getServerCapabilities: () => ({ extensions: {} }) }),
    /does not advertise/,
  );
  await assert.rejects(
    () => assertEventsReady({ ...ready, getProtocolEra: () => "legacy" as const }),
    /older than 2026-07-28/,
  );
});

test("sdk 401 and 403 map to re-authorization", () => {
  const forbidden = mapSdkError(
    new SdkHttpError(SdkErrorCode.ClientHttpForbidden, "forbidden", { status: 403 }),
  );
  assert.ok(forbidden instanceof ReauthRequiredError);
  assert.equal(forbidden.status, 403);
  const unauthorized = mapSdkError(new UnauthorizedError("unauthorized"));
  assert.ok(unauthorized instanceof ReauthRequiredError);
  assert.equal(unauthorized.status, 401);
  assert.ok(mapSdkError(new Error("cursor expired")) instanceof StaleCursorError);
});

test("event name header is set for events/poll", async () => {
  let seen: string | null = null;
  const wrapped = withEventNameHeader(async (_input, init) => {
    seen = new Headers(init?.headers).get("mcp-name");
    return new Response("{}", { status: 200 });
  });
  await wrapped("https://example.invalid/mcp", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "events/poll",
      params: { name: "thread.needs_input" },
    }),
  });
  assert.equal(seen, "thread.needs_input");
});

test("oauth token file is mode 0600 under the fixture directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-oauth-"));
  try {
    const path = join(dir, "oauth-tokens.json");
    const provider = new FileOAuthClientProvider(
      path,
      {
        redirect_uris: ["http://127.0.0.1:9/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      () => undefined,
    );
    provider.saveTokens({ access_token: "fixture-access-token", token_type: "Bearer" });
    const mode = (await stat(path)).mode & 0o777;
    assert.equal(mode, 0o600);
    const saved = await readFile(path, "utf8");
    assert.equal(saved.includes("fixture-access-token"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config paths stay under the fixture cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-config-"));
  try {
    await writeFile(join(dir, "secret.txt"), "file-secret\n");
    const config = loadConfig(
      {
        HOME: "/home/SHOULD_NOT_APPEAR",
        USERPROFILE: "C:\\Users\\SHOULD_NOT_APPEAR",
        T3_MCP_URL: "https://example.invalid/mcp",
        GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
        GROK_BOT_WEBHOOK_SECRET_FILE: "./secret.txt",
        ENVIRONMENT_ID: ENV_ID,
        DATABASE_PATH: "./data/wake.sqlite",
        REGISTRY_PATH: "./data/registry.json",
        OAUTH_TOKEN_PATH: "./data/oauth-tokens.json",
      },
      { cwd: dir },
    );
    assert.equal(config.databasePath, join(dir, "data", "wake.sqlite"));
    assert.equal(config.registryPath, join(dir, "data", "registry.json"));
    assert.equal(config.oauthTokenPath, join(dir, "data", "oauth-tokens.json"));
    assert.equal(config.webhookSecret, "file-secret");
    const rendered = JSON.stringify(config);
    assert.equal(rendered.includes("SHOULD_NOT_APPEAR"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redact removes the bearer secret", () => {
  const line = redact(`Authorization: Bearer ${SECRET} token ${SECRET}`, [SECRET]);
  assert.equal(line.includes(SECRET), false);
  assert.match(line, /Bearer \[redacted\]/);
});

test("first start uses cursor null and wakes an already settled run", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "tools/list") return { result: { tools: [{ name: "t3_thread_read" }] } };
      if (call.method === "tools/call") {
        return { result: { structuredContent: threadPayload("completed") } };
      }
      if (call.method === "events/poll") {
        if (call.params.cursor !== null) {
          return {
            result: {
              events: [pollEvent("evt_history", settledData(RUN_ID))],
              cursor: "history",
              hasMore: false,
              truncated: false,
            },
          };
        }
        return { result: emptyPage("from-now") };
      }
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      register(ctx.store);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 1);
      assert.deepEqual(ctx.hits[0]?.body, {
        schemaVersion: 1,
        source: "snapshot",
        eventType: "thread.run_settled",
        eventId: null,
        occurredAt: WHEN,
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        runId: RUN_ID,
        requestId: null,
        outcome: "completed",
        kind: null,
        untrusted: true,
      });
      assert.equal(ctx.hits[0]?.authorization === `Bearer ${SECRET}`, true);
      assert.equal(JSON.stringify(ctx.hits).includes("evt_history"), false);
      assert.equal(polls(ctx).every((call) => call.params.cursor === null), true);
      assert.equal(polls(ctx).length, 2);
      const first = polls(ctx)[0];
      assert.equal(first?.mcpName, "thread.run_settled");
      const args = first?.params.arguments as { threadIds?: string[]; includeSubagentChildren?: boolean };
      assert.deepEqual(args.threadIds, [THREAD_ID]);
      assert.equal(args.includeSubagentChildren, undefined);
      const registry = JSON.parse(await readFile(ctx.config.registryPath, "utf8")) as {
        destinationHint: string;
        registrations: Array<{ lastKnownStatus: string; lastEventId: string | null }>;
      };
      assert.equal(
        registry.destinationHint,
        "configured in the Grok Bot routine prompt, not in this file",
      );
      assert.equal(registry.registrations[0]?.lastKnownStatus, "settled");
      assert.equal(registry.registrations[0]?.lastEventId, null);
    },
  );
});

test("missing t3_thread_read skips the snapshot and still polls from null", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "tools/list") return { result: { tools: [] } };
      if (call.method === "events/poll") {
        if (call.params.cursor !== null) {
          return { result: { events: [pollEvent("evt_history", settledData(RUN_ID))], cursor: "h", hasMore: false, truncated: false } };
        }
        return { result: emptyPage("from-now") };
      }
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      register(ctx.store);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 0);
      assert.equal(polls(ctx).every((call) => call.params.cursor === null), true);
    },
  );
});

test("event id and settled retries collapse, and a new request id is delivered", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "events/poll" && call.params.name === "thread.run_settled") {
        return {
          result: {
            events: [
              pollEvent("evt_child", settledData(RUN_ID, THREAD_ID, true)),
              pollEvent("evt_a", settledData(RUN_ID)),
              pollEvent("evt_a", settledData(RUN_ID)),
              pollEvent("evt_b", settledData(RUN_ID)),
              pollEvent("evt_other_run", settledData(RUN_TWO)),
              pollEvent("evt_stranger", settledData("00000000-0000-4000-8000-000000000088", OTHER_THREAD)),
            ],
            cursor: "page-settled",
            hasMore: false,
            truncated: false,
          },
        };
      }
      if (call.method === "events/poll" && call.params.name === "thread.needs_input") {
        return {
          result: {
            events: [
              pollEvent("evt_in1", inputData("req-1")),
              pollEvent("evt_in2", inputData("req-2")),
            ],
            cursor: "page-input",
            hasMore: false,
            truncated: false,
          },
        };
      }
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      arm(ctx.store, ctx.clock);
      await cycle(ctx);
      const ids = ctx.hits.map((hit) => (hit.body as { eventId: string }).eventId);
      assert.deepEqual(ids, ["evt_a", "evt_in1", "evt_in2"]);
      const second = ctx.hits[2]?.body as { requestId: string; source: string; kind: string };
      assert.equal(second.requestId, "req-2");
      assert.equal(second.source, "events");
      assert.equal(second.kind, "approval");
      assert.equal(ctx.store.counts().accepted, 3);
    },
  );
});

test("snapshot catch-up does not block a later run or a later request", async () => {
  let pollIndex = 0;
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "tools/list") return { result: { tools: [{ name: "t3_thread_read" }] } };
      if (call.method === "tools/call") {
        return { result: { structuredContent: threadPayload("waiting", RUN_ID, 1) } };
      }
      if (call.method === "events/poll") {
        pollIndex += 1;
        if (pollIndex <= 2) {
          if (call.params.cursor !== null) {
            return { result: { events: [pollEvent("evt_history", settledData(RUN_ID))], cursor: "h", hasMore: false, truncated: false } };
          }
          return { result: emptyPage("from-now") };
        }
        if (call.params.name === "thread.run_settled") {
          return {
            result: {
              events: [pollEvent("evt_run2", settledData(RUN_TWO))],
              cursor: "live-settled",
              hasMore: false,
              truncated: false,
            },
          };
        }
        return {
          result: {
            events: [pollEvent("evt_req9", inputData("req-9", RUN_TWO))],
            cursor: "live-input",
            hasMore: false,
            truncated: false,
          },
        };
      }
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      register(ctx.store, { runId: null });
      await cycle(ctx, 2);
      const sources = ctx.hits.map((hit) => (hit.body as { source: string; eventType: string; eventId: string | null; runId: string | null; requestId: string | null }));
      assert.equal(sources.some((item) => item.source === "snapshot" && item.eventType === "thread.needs_input" && item.eventId === null), true);
      assert.equal(sources.some((item) => item.eventId === "evt_run2" && item.runId === RUN_TWO), true);
      assert.equal(sources.some((item) => item.eventId === "evt_req9" && item.requestId === "req-9"), true);
      assert.equal(JSON.stringify(ctx.hits).includes("evt_history"), false);
    },
  );
});

test("truncated cursor compensates from the thread read", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "tools/list") return { result: { tools: [{ name: "t3_thread_read" }] } };
      if (call.method === "tools/call") {
        return { result: { structuredContent: threadPayload("failed") } };
      }
      if (call.method === "events/poll") {
        return {
          result: {
            events: [],
            cursor: "after-gap",
            hasMore: false,
            truncated: true,
          },
        };
      }
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      arm(ctx.store, ctx.clock);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 1);
      const body = ctx.hits[0]?.body as { source: string; outcome: string; eventId: null };
      assert.equal(body.source, "snapshot");
      assert.equal(body.outcome, "failed");
      assert.equal(body.eventId, null);
      assert.equal(ctx.store.getCursor("thread.run_settled"), "after-gap");
      assert.equal(ctx.store.getCursor("thread.needs_input"), "after-gap");
    },
  );
});

test("stale cursor compensates and continues from cursor null", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "tools/list") return { result: { tools: [{ name: "t3_thread_read" }] } };
      if (call.method === "tools/call") {
        return { result: { structuredContent: threadPayload("cancelled") } };
      }
      if (call.method === "events/poll" && call.params.cursor !== null) {
        return { status: 200, error: { code: -32000, message: "cursor expired" } };
      }
      if (call.method === "events/poll") return { result: emptyPage("resumed") };
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      arm(ctx.store, ctx.clock);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 1);
      assert.equal((ctx.hits[0]?.body as { source: string }).source, "snapshot");
      assert.equal((ctx.hits[0]?.body as { outcome: string }).outcome, "cancelled");
      const nullPolls = polls(ctx).filter((call) => call.params.cursor === null);
      assert.equal(nullPolls.length, 2);
      assert.equal(ctx.store.getCursor("thread.run_settled"), "resumed");
    },
  );
});

test("webhook 500 is retried once and 200 is accepted", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "events/poll" && call.params.name === "thread.needs_input") {
        return {
          result: {
            events: [pollEvent("evt_in1", inputData("req-1"))],
            cursor: "ok",
            hasMore: false,
            truncated: false,
          },
        };
      }
      if (call.method === "events/poll") return { result: emptyPage("ok") };
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      arm(ctx.store, ctx.clock);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 2);
      assert.equal(ctx.store.counts().accepted, 1);
      assert.equal(ctx.store.counts().failed, 0);
      assert.equal(ctx.store.counts().pending, 0);
      assert.equal(ctx.lines.some((line) => line.includes("webhook status=500")), true);
      assert.equal(ctx.lines.some((line) => line.includes("webhook accepted status=200")), true);
    },
    {
      hook: (index) => ({ status: index === 1 ? 500 : 200, body: `{"leak":"${SECRET}"}` }),
    },
  );
});

test("an empty poll page does not post", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "events/poll") return { result: emptyPage("quiet") };
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      arm(ctx.store, ctx.clock);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 0);
      assert.equal(ctx.store.counts().pending, 0);
    },
  );
});

test("401 and 403 stop without another poll", async () => {
  for (const status of [401, 403] as const) {
    await withFixture(
      (call) => {
        if (call.method === "events/list") return listedTypes();
        if (call.method === "events/poll") {
          return { status, error: { code: -32001, message: "denied" } };
        }
        return { error: { code: -32601, message: "method not found" } };
      },
      async (ctx) => {
        arm(ctx.store, ctx.clock);
        await assert.rejects(() => cycle(ctx), (error: unknown) => {
          return error instanceof ReauthRequiredError && error.status === status;
        });
        assert.equal(polls(ctx).length, 1);
        assert.equal(ctx.hits.length, 0);
      },
    );
  }
});

test("rate limit leaves the rest of a burst pending", async () => {
  await withFixture(
    (call) => {
      if (call.method === "events/list") return listedTypes();
      if (call.method === "events/poll" && call.params.name === "thread.needs_input") {
        return {
          result: {
            events: [1, 2, 3, 4, 5].map((index) => pollEvent(`evt_${index}`, inputData(`req-${index}`))),
            cursor: "burst",
            hasMore: false,
            truncated: false,
          },
        };
      }
      if (call.method === "events/poll") return { result: emptyPage("burst") };
      return { error: { code: -32601, message: "method not found" } };
    },
    async (ctx) => {
      arm(ctx.store, ctx.clock);
      await cycle(ctx);
      assert.equal(ctx.hits.length, 2);
      assert.equal(ctx.store.counts().accepted, 2);
      assert.equal(ctx.store.counts().pending, 3);
      assert.equal(ctx.lines.some((line) => line.includes("rate limit reached")), true);
    },
    { config: { maxSendsPerHour: 2 } },
  );
});
