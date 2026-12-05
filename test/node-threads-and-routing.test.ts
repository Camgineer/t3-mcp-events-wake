import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { noteAuth, REAUTH_HINT } from "../src/auth-state.ts";
import type { Clock } from "../src/clock.ts";
import { iso } from "../src/clock.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { parseThreadList, type Registration } from "../src/domain.ts";
import { connectWithStartupRetry, main } from "../src/cli.ts";
import { InstanceLockedError, acquireInstanceLock } from "../src/lock.ts";
import { pollArguments, runCycles } from "../src/loop.ts";
import { FileOAuthClientProvider } from "../src/oauth-file.ts";
import { withRouting } from "../src/policy.ts";
import { threadListArguments, type PollRequest } from "../src/protocol.ts";
import { createLogger } from "../src/redact.ts";
import { writeRegistry } from "../src/registry.ts";
import { SdkEventsSession } from "../src/sdk-session.ts";
import { ReauthRequiredError, TransientError, type EventsSession } from "../src/session.ts";
import { emptyRegistration, Store } from "../src/store.ts";
import { outboxDelayMs, postWake } from "../src/webhook.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_THREAD = "00000000-0000-4000-8000-000000000099";
const RUN_ID = "00000000-0000-4000-8000-000000000003";
const PROJECT_ID = "00000000-0000-4000-8000-000000000004";
const OTHER_PROJECT = "00000000-0000-4000-8000-000000000014";
const WHEN = "2026-11-01T00:00:00.000Z";
const SECRET = "fixture-bearer-secret-9f3c";

function clockAt(start: number): Clock & { set(next: number): void } {
  let now = start;
  return {
    now: () => now,
    set(next: number) {
      now = next;
    },
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function baseConfig(dir: string, overrides?: Partial<Config>): Config {
  return {
    t3McpUrl: "https://example.invalid/mcp",
    oauthTokenPath: join(dir, "oauth-tokens.json"),
    oauthCallbackPort: 9,
    oauthRedirectUrl: "http://127.0.0.1:9/callback",
    oauthTimeoutMs: 1000,
    webhookUrl: "https://example.invalid/hooks/routine",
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
    mcpRequestTimeoutMs: 30_000,
    webhookTimeoutMs: 15_000,
    webhookTargets: {},
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    autoEnrollIntervalMs: 30_000,
    outboxMaxAttempts: 5,
    startupReconnectMaxAttempts: 5,
    reauthAlertEnabled: false,
    retentionDays: 30,
    ...overrides,
  };
}

function registration(overrides?: Partial<Registration>): Registration {
  return {
    ...emptyRegistration({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      title: "fixture",
      link: "https://example.invalid/threads/fixture",
      registeredAt: WHEN,
    }),
    ...overrides,
  };
}

function quietSession(polls: PollRequest[] = []): EventsSession {
  return {
    async assertReady() {
      return {
        pollTypes: ["thread.run_settled", "thread.needs_input"],
        watch: "absent",
        unknownNames: [],
      };
    },
    async poll(request) {
      polls.push(request);
      return { events: [], cursor: "quiet", hasMore: false, truncated: false, nextPollMs: null };
    },
    async readThread() {
      return { available: false };
    },
    async listThreads() {
      return { available: false };
    },
    async close() {},
  };
}

test("thread list asks for unsettled threads when the schema allows it", () => {
  const withSettled = threadListArguments(
    { type: "object", properties: { environmentId: {}, projectIds: {}, settled: {} } },
    { environmentId: ENV_ID, projectIds: [PROJECT_ID] },
  );
  assert.equal(withSettled.settled, false);
  assert.equal(withSettled.environmentId, ENV_ID);
  const without = threadListArguments(
    { type: "object", properties: { environmentId: {} } },
    { environmentId: ENV_ID, projectIds: [] },
  );
  assert.equal("settled" in without, false);
});

test("parseThreadList keeps latestRunId when the server sends it", () => {
  const items = parseThreadList(
    { threads: [{ thread: { threadId: THREAD_ID, latestRunId: RUN_ID, title: "Alpha" } }] },
    ENV_ID,
  );
  assert.equal(items[0]?.latestRunId, RUN_ID);
  assert.equal(items[0]?.environmentId, ENV_ID);
});

test("routing copies a non-empty title and link and omits blanks", () => {
  const wake = {
    dedupKey: "settled:one",
    body: {
      schemaVersion: 1 as const,
      source: "events" as const,
      eventType: "thread.run_settled" as const,
      eventId: "evt-1",
      occurredAt: WHEN,
      environmentId: ENV_ID,
      projectId: null,
      threadId: THREAD_ID,
      runId: RUN_ID,
      requestId: null,
      outcome: "completed" as const,
      kind: null,
      untrusted: true as const,
      notice: { class: "coding_round_incomplete" as const },
    },
  };
  const present = withRouting(wake, registration({ title: "Alpha", link: "https://example.invalid/t/1" }));
  assert.equal(present.body.title, "Alpha");
  assert.equal(present.body.link, "https://example.invalid/t/1");
  const blank = withRouting(wake, registration({ title: "", link: "" }));
  assert.equal("title" in blank.body, false);
  assert.equal("link" in blank.body, false);
});

test("project filters are omitted unless every registration has a project id", () => {
  const config = baseConfig("/tmp");
  const mixed = pollArguments(config, [
    registration({ projectId: PROJECT_ID }),
    registration({ threadId: OTHER_THREAD, projectId: null }),
  ]);
  assert.equal(mixed.projectIds, undefined);
  assert.deepEqual(mixed.threadIds?.slice().sort(), [OTHER_THREAD, THREAD_ID].sort());
  const full = pollArguments(config, [
    registration({ projectId: PROJECT_ID }),
    registration({ threadId: OTHER_THREAD, projectId: OTHER_PROJECT }),
  ]);
  assert.deepEqual(full.projectIds?.slice().sort(), [OTHER_PROJECT, PROJECT_ID].sort());
  assert.equal(pollArguments(config, []).projectIds, undefined);
});

test("an empty registry skips events/poll and still sleeps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-idle-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const polls: PollRequest[] = [];
  const sleeps: number[] = [];
  const controller = new AbortController();
  try {
    await runCycles({
      config: baseConfig(dir, { pollIntervalMs: 25 }),
      session: quietSession(polls),
      store,
      clock: {
        now: () => Date.parse(WHEN),
        sleep: async (ms, signal) => {
          sleeps.push(ms);
          assert.equal(signal, controller.signal);
        },
      },
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
      signal: controller.signal,
    });
    assert.equal(polls.length, 0);
    assert.deepEqual(sleeps, [25]);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a mixed project id set is not sent to events/poll", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-projects-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const polls: PollRequest[] = [];
  const now = iso(clockAt(Date.parse(WHEN)));
  store.setBootstrapped(now);
  store.saveCursor("thread.run_settled", "kept", now);
  store.saveCursor("thread.needs_input", "kept", now);
  store.upsertRegistration(registration({ snapshotted: true }));
  store.upsertRegistration(
    registration({ threadId: OTHER_THREAD, runId: null, projectId: null, snapshotted: true }),
  );
  try {
    await runCycles({
      config: baseConfig(dir),
      session: quietSession(polls),
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(polls.length > 0, true);
    assert.equal(polls.every((request) => request.arguments.projectIds === undefined), true);
    assert.equal(polls[0]?.arguments.threadIds?.includes(OTHER_THREAD), true);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-unregister records the run and auto-enroll waits for a new one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-retired-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const now = iso(clockAt(Date.parse(WHEN)));
  store.setBootstrapped(now);
  store.saveCursor("thread.run_settled", "cursor", now);
  store.saveCursor("thread.needs_input", "cursor", now);
  store.upsertRegistration(registration({ snapshotted: true, link: null, title: null }));
  let latestRunId: string | null = RUN_ID;
  let listed = 0;
  const session: EventsSession = {
    async assertReady() {
      return {
        pollTypes: ["thread.run_settled", "thread.needs_input"],
        watch: "absent",
        unknownNames: [],
      };
    },
    async poll(request) {
      if (request.name === "thread.run_settled" && request.cursor === "cursor") {
        return {
          events: [
            {
              eventId: "evt-settled",
              timestamp: WHEN,
              data: {
                occurredAt: WHEN,
                projectId: PROJECT_ID,
                threadId: THREAD_ID,
                runId: RUN_ID,
                outcome: "completed",
              },
            },
          ],
          cursor: "after",
          hasMore: false,
          truncated: false,
          nextPollMs: null,
        };
      }
      return { events: [], cursor: "quiet", hasMore: false, truncated: false, nextPollMs: null };
    },
    async readThread() {
      return { available: false };
    },
    async listThreads() {
      listed += 1;
      return {
        available: true,
        threads: [
          {
            environmentId: ENV_ID,
            threadId: THREAD_ID,
            projectId: PROJECT_ID,
            title: "Alpha",
            link: null,
            latestRunId,
          },
        ],
      };
    },
    async close() {},
  };
  try {
    await runCycles({
      config: baseConfig(dir, { autoUnregister: true }),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(store.listRegistrations().length, 0);
    assert.equal(store.getRetiredThread(ENV_ID, THREAD_ID)?.retiredRunId, RUN_ID);
    await runCycles({
      config: baseConfig(dir, {
        autoUnregister: true,
        autoEnrollIntervalMs: 0,
        enrollment: { projectIds: [PROJECT_ID], titlePrefixes: [], environmentIds: [] },
      }),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 2,
    });
    assert.equal(listed, 2);
    assert.equal(store.listRegistrations().length, 0);
    latestRunId = "00000000-0000-4000-8000-000000000033";
    await runCycles({
      config: baseConfig(dir, {
        autoUnregister: true,
        enrollment: { projectIds: [PROJECT_ID], titlePrefixes: [], environmentIds: [] },
      }),
      session,
      store,
      clock: clockAt(Date.parse(WHEN) + 60_000),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.deepEqual(
      store.listRegistrations().map((row) => row.threadId),
      [THREAD_ID],
    );
    assert.equal(store.getRetiredThread(ENV_ID, THREAD_ID), undefined);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-enroll does not list again before the interval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-enroll-gap-"));
  const store = new Store(join(dir, "wake.sqlite"));
  let listed = 0;
  const session = quietSession();
  session.listThreads = async () => {
    listed += 1;
    return { available: true, threads: [] };
  };
  try {
    await runCycles({
      config: baseConfig(dir, {
        autoEnrollIntervalMs: 30_000,
        enrollment: { projectIds: [PROJECT_ID], titlePrefixes: [], environmentIds: [] },
      }),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 3,
    });
    assert.equal(listed, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("register clears a retired thread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-register-clear-"));
  const databasePath = join(dir, "wake.sqlite");
  const store = new Store(databasePath);
  store.recordRetiredThread(ENV_ID, THREAD_ID, RUN_ID, WHEN);
  store.close();
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await main(
      ["register", "--environment-id", ENV_ID, "--thread-id", THREAD_ID],
      {
        ENVIRONMENT_ID: ENV_ID,
        DATABASE_PATH: databasePath,
        REGISTRY_PATH: join(dir, "registry.json"),
      },
      dir,
    );
    assert.equal(code, 0);
    assert.match(out, /register ok/);
    const again = new Store(databasePath);
    try {
      assert.equal(again.getRetiredThread(ENV_ID, THREAD_ID), undefined);
      assert.equal(again.listRegistrations().length, 1);
    } finally {
      again.close();
    }
  } finally {
    process.stdout.write = write;
    await rm(dir, { recursive: true, force: true });
  }
});

test("sdk session caches tools/list for the life of the session", async () => {
  let lists = 0;
  const session = new SdkEventsSession({
    async request() {
      return {};
    },
    async listTools() {
      lists += 1;
      return {
        tools: [
          { name: "t3_thread_read" },
          {
            name: "t3_thread_list",
            inputSchema: { type: "object", properties: { environmentId: {}, settled: {} } },
          },
        ],
      };
    },
    async callTool(params) {
      if (params.name === "t3_thread_list") {
        assert.equal(params.arguments?.settled, false);
        return { structuredContent: { threads: [{ threadId: THREAD_ID, latestRunId: RUN_ID }] } };
      }
      return { structuredContent: { thread: { latestRunId: RUN_ID, title: "Alpha" } } };
    },
    async close() {},
  });
  const read = await session.readThread({ environmentId: ENV_ID, threadId: THREAD_ID });
  const listed = await session.listThreads({ environmentId: ENV_ID, projectIds: [] });
  await session.readThread({ environmentId: ENV_ID, threadId: THREAD_ID });
  assert.equal(read.available, true);
  assert.equal(listed.available, true);
  if (listed.available) assert.equal(listed.threads[0]?.latestRunId, RUN_ID);
  assert.equal(lists, 1);
});

test("the instance lock rejects a live pid and replaces a dead one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-lock-"));
  const path = join(dir, "wake.sqlite.lock");
  try {
    const held = acquireInstanceLock(path);
    const mode = (await stat(path)).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.throws(() => acquireInstanceLock(path), InstanceLockedError);
    await writeFile(path, JSON.stringify({ pid: process.pid + 1, startedAt: WHEN }));
    held.release();
    assert.equal(existsSync(path), true);
    await rm(path);
    await writeFile(path, "not-json");
    const replaced = acquireInstanceLock(path);
    const body = JSON.parse(await readFile(path, "utf8")) as { pid: number };
    assert.equal(body.pid, process.pid);
    replaced.release();
    assert.equal(existsSync(path), false);
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const [code] = (await once(child, "exit")) as [number | null];
    assert.equal(code, 0);
    await writeFile(path, JSON.stringify({ pid: child.pid, startedAt: WHEN }));
    const stolen = acquireInstanceLock(path);
    stolen.release();
    assert.equal(existsSync(path), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("registry and oauth files replace themselves through a unique temp file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-atomic-"));
  try {
    const registryPath = join(dir, "registry.json");
    writeRegistry(registryPath, [registration()], WHEN);
    const names = await readdir(dir);
    assert.deepEqual(names, ["registry.json"]);
    const document = JSON.parse(await readFile(registryPath, "utf8")) as { updatedAt: string };
    assert.equal(document.updatedAt, WHEN);
    const oauthPath = join(dir, "oauth-tokens.json");
    const provider = new FileOAuthClientProvider(
      oauthPath,
      {
        redirect_uris: ["http://127.0.0.1:9/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      () => undefined,
    );
    provider.state();
    const after = await readdir(dir);
    assert.equal(after.some((name) => name.endsWith(".tmp")), false);
    assert.equal(((await stat(oauthPath)).mode & 0o777) === 0o600, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("webhook delivery accepts 2xx, retries retryable failures, and sends an idempotency key", async () => {
  const clock = clockAt(Date.parse(WHEN));
  const log = createLogger([SECRET], () => undefined);
  const body = {
    schemaVersion: 1 as const,
    source: "daemon" as const,
    eventType: "daemon.reauth_required" as const,
    occurredAt: WHEN,
    environmentId: ENV_ID,
    httpStatus: 401 as const,
    hint: REAUTH_HINT,
    untrusted: true as const,
  };
  const calls: Array<{ status: number; key: string | null; retryAfter: string | null }> = [];
  const result = await postWake({
    url: "https://example.invalid/hooks/routine",
    secret: SECRET,
    body,
    dedupKey: "reauth:env",
    retryDelayMs: 0,
    clock,
    log,
    fetchImpl: async (_url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        status: calls.length === 0 ? 429 : 204,
        key: headers.get("idempotency-key"),
        retryAfter: headers.get("retry-after"),
      });
      if (calls.length === 1) {
        return new Response("{}", { status: 429, headers: { "retry-after": "12" } });
      }
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(result.outcome, "accepted");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.key, "reauth:env");
  assert.equal(clock.now() - Date.parse(WHEN), 12_000);

  let posts = 0;
  const permanent = await postWake({
    url: "https://example.invalid/hooks/routine",
    secret: SECRET,
    body,
    retryDelayMs: 0,
    clock,
    log,
    fetchImpl: async (_url, init) => {
      posts += 1;
      assert.equal(new Headers(init?.headers).get("idempotency-key"), null);
      return new Response("no", { status: 400 });
    },
  });
  assert.equal(posts, 1);
  assert.deepEqual(permanent, { outcome: "failed", retryable: false, error: "http 400" });

  posts = 0;
  const exhausted = await postWake({
    url: "https://example.invalid/hooks/routine",
    secret: SECRET,
    body,
    retryDelayMs: 0,
    clock,
    log,
    fetchImpl: async () => {
      posts += 1;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
  });
  assert.equal(posts, 2);
  assert.equal(exhausted.outcome, "failed");
  if (exhausted.outcome === "failed") {
    assert.equal(exhausted.retryable, true);
    assert.equal(exhausted.error, "network error");
  }
  assert.equal(outboxDelayMs(0), 5_000);
  assert.equal(outboxDelayMs(1), 30_000);
  assert.equal(outboxDelayMs(2), 120_000);
  assert.equal(outboxDelayMs(3), 600_000);
  assert.equal(outboxDelayMs(9), 600_000);
  assert.equal(outboxDelayMs(0, 12_000), 12_000);
  assert.equal(outboxDelayMs(2, 1_000), 120_000);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      postWake({
        url: "https://example.invalid/hooks/routine",
        secret: SECRET,
        body,
        clock,
        log,
        signal: controller.signal,
        fetchImpl: async () => {
          throw new DOMException("aborted", "AbortError");
        },
      }),
    (error: unknown) => error instanceof DOMException && error.name === "AbortError",
  );
});

test("retryable outbox failures stay pending until the attempt cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-outbox-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const now = iso(clockAt(Date.parse(WHEN)));
  store.setBootstrapped(now);
  store.saveCursor("thread.needs_input", "cursor", now);
  store.upsertRegistration(registration({ runId: null, snapshotted: true }));
  const session: EventsSession = {
    async assertReady() {
      return { pollTypes: ["thread.needs_input"], watch: "absent", unknownNames: [] };
    },
    async poll(request) {
      if (request.cursor !== "cursor") {
        return { events: [], cursor: "cursor", hasMore: false, truncated: false, nextPollMs: null };
      }
      return {
        events: [
          {
            eventId: "evt-in",
            timestamp: WHEN,
            data: {
              occurredAt: WHEN,
              projectId: PROJECT_ID,
              threadId: THREAD_ID,
              runId: RUN_ID,
              requestId: "req-1",
              kind: "user_input",
            },
          },
        ],
        cursor: "after",
        hasMore: false,
        truncated: false,
        nextPollMs: null,
      };
    },
    async readThread() {
      return { available: false };
    },
    async listThreads() {
      return { available: false };
    },
    async close() {},
  };
  try {
    await runCycles({
      config: baseConfig(dir, { outboxMaxAttempts: 2, pollIntervalMs: 5_000 }),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([SECRET], () => undefined),
      fetchImpl: async () => new Response("busy", { status: 503, headers: { "retry-after": "1" } }),
      maxCycles: 1,
    });
    const scheduled = readRows(join(dir, "wake.sqlite"));
    assert.equal(scheduled[0]?.state, "pending");
    assert.equal(scheduled[0]?.attempts, 1);
    const updated = Date.parse(scheduled[0]?.updated_at ?? "");
    const next = Date.parse(scheduled[0]?.next_attempt_at ?? "");
    assert.equal(next - updated, 5_000);
    await runCycles({
      config: baseConfig(dir, { outboxMaxAttempts: 2, pollIntervalMs: 0 }),
      session: {
        ...session,
        async poll() {
          return { events: [], cursor: "after", hasMore: false, truncated: false, nextPollMs: null };
        },
      },
      store,
      clock: clockAt(next),
      log: createLogger([SECRET], () => undefined),
      fetchImpl: async () => new Response("busy", { status: 500 }),
      maxCycles: 1,
    });
    const failed = readRows(join(dir, "wake.sqlite"));
    assert.equal(failed[0]?.state, "failed");
    assert.equal(failed[0]?.attempts, 2);
    assert.equal(failed[0]?.next_attempt_at, null);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("claimPendingOutbox leases due rows and recovers a stale send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-claim-"));
  const path = join(dir, "wake.sqlite");
  const store = new Store(path);
  try {
    const inserted = store.acceptWake(
      {
        dedupKey: "input:thread:req",
        body: {
          schemaVersion: 1,
          source: "events",
          eventType: "thread.needs_input",
          eventId: "evt-claim",
          occurredAt: WHEN,
          environmentId: ENV_ID,
          projectId: null,
          threadId: THREAD_ID,
          runId: null,
          requestId: "req",
          outcome: null,
          kind: "user_input",
          untrusted: true,
          notice: { class: "user_question", requestId: "req" },
        },
      },
      WHEN,
    );
    assert.equal(inserted, true);
    const future = new Date(Date.parse(WHEN) + 60_000).toISOString();
    const row = store.pendingOutbox(10)[0];
    if (!row) throw new Error("missing pending row");
    store.rescheduleOutbox(row.id, WHEN, future, "http 503");
    assert.equal(store.claimPendingOutbox(10, WHEN).length, 0);
    const claimed = store.claimPendingOutbox(10, future);
    assert.equal(claimed.length, 1);
    assert.equal(store.counts().sending, 1);
    assert.equal(store.counts().pending, 0);
    assert.equal(store.claimPendingOutbox(10, future).length, 0);
    const recovered = store.claimPendingOutbox(10, new Date(Date.parse(future) + 300_000).toISOString());
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.attempts, 1);
    store.releaseOutbox(recovered[0]?.id ?? 0);
    assert.equal(store.counts().pending, 1);
    assert.equal(store.counts().sending, 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("pruneHistory removes old accepted rows and leaves the rest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-prune-"));
  const path = join(dir, "wake.sqlite");
  const store = new Store(path);
  const wake = (id: string) => ({
    dedupKey: `input:${THREAD_ID}:${id}`,
    body: {
      schemaVersion: 1 as const,
      source: "events" as const,
      eventType: "thread.needs_input" as const,
      eventId: id,
      occurredAt: WHEN,
      environmentId: ENV_ID,
      projectId: null,
      threadId: THREAD_ID,
      runId: null,
      requestId: id,
      outcome: null,
      kind: "user_input" as const,
      untrusted: true as const,
      notice: { class: "user_question" as const, requestId: id },
    },
  });
  try {
    store.upsertRegistration(registration());
    assert.equal(store.acceptWake(wake("old"), "2020-01-01T00:00:00.000Z"), true);
    assert.equal(store.acceptWake(wake("new"), WHEN), true);
    assert.equal(store.acceptWake(wake("pending"), "2020-01-01T00:00:00.000Z"), true);
    assert.equal(store.acceptWake(wake("failed"), "2020-01-01T00:00:00.000Z"), true);
    const rows = store.pendingOutbox(10);
    const old = rows.find((row) => row.dedupKey.endsWith("old"));
    const fresh = rows.find((row) => row.dedupKey.endsWith("new"));
    const failed = rows.find((row) => row.dedupKey.endsWith("failed"));
    if (!old || !fresh || !failed) throw new Error("missing rows");
    store.markOutbox(old.id, "accepted", "2020-01-02T00:00:00.000Z", null);
    store.markOutbox(fresh.id, "accepted", WHEN, null);
    store.markOutbox(failed.id, "failed", "2020-01-02T00:00:00.000Z", "delivery failed");
    store.pruneHistory("2026-01-01T00:00:00.000Z", "2019-01-01T00:00:00.000Z");
    assert.equal(store.listRegistrations().length, 1);
    assert.equal(store.counts().accepted, 1);
    assert.equal(store.counts().pending, 1);
    assert.equal(store.counts().failed, 1);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path);
  const inbox = db.prepare("SELECT dedup_key FROM inbox ORDER BY dedup_key").all() as Array<{ dedup_key: string }>;
  db.close();
  assert.equal(inbox.some((row) => row.dedup_key.endsWith("old")), true);
  assert.equal(inbox.some((row) => row.dedup_key.endsWith("new")), true);
  assert.equal(inbox.some((row) => row.dedup_key.endsWith("pending")), true);
  await rm(dir, { recursive: true, force: true });
});

test("startup reconnect retries only transient failures and stops when aborted", async () => {
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => 0,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    },
  };
  const log = createLogger([], () => undefined);
  let calls = 0;
  await assert.rejects(
    () =>
      connectWithStartupRetry({
        interactive: false,
        maxAttempts: 0,
        clock,
        log,
        connect: async () => {
          calls += 1;
          throw new TransientError("down");
        },
      }),
    (error: unknown) => error instanceof TransientError,
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);

  calls = 0;
  const opened = await connectWithStartupRetry({
    interactive: false,
    maxAttempts: 2,
    clock,
    log,
    connect: async () => {
      calls += 1;
      if (calls < 3) throw new TransientError("down");
      return "ready";
    },
  });
  assert.equal(opened, "ready");
  assert.deepEqual(sleeps, [1_000, 2_000]);

  calls = 0;
  await assert.rejects(
    () =>
      connectWithStartupRetry({
        interactive: false,
        maxAttempts: 4,
        clock,
        log,
        connect: async () => {
          calls += 1;
          throw new ReauthRequiredError(403);
        },
      }),
    (error: unknown) => error instanceof ReauthRequiredError && error.status === 403,
  );
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(
    () =>
      connectWithStartupRetry({
        interactive: true,
        maxAttempts: 4,
        clock,
        log,
        connect: async () => {
          calls += 1;
          throw new TransientError("down");
        },
      }),
    (error: unknown) => error instanceof TransientError,
  );
  assert.equal(calls, 1);

  const controller = new AbortController();
  calls = 0;
  await assert.rejects(
    () =>
      connectWithStartupRetry({
        interactive: false,
        maxAttempts: 4,
        signal: controller.signal,
        clock: {
          now: () => 0,
          sleep: async () => {
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
        log,
        connect: async () => {
          calls += 1;
          throw new TransientError("down");
        },
      }),
    (error: unknown) => error instanceof DOMException && error.name === "AbortError",
  );
  assert.equal(calls, 1);
});

test("generic webhook env aliases lose to GROK_BOT_WEBHOOK_* and beat the file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-alias-"));
  try {
    await writeFile(join(dir, "grok-secret.txt"), "grok-file-secret\n");
    await writeFile(join(dir, "alias-secret.txt"), "alias-file-secret\n");
    await writeFile(
      join(dir, "local.json"),
      JSON.stringify({
        webhookUrl: "https://file.example/hooks",
        webhookSecret: "file-secret",
        webhookSecretFile: "./alias-secret.txt",
      }),
    );
    const grok = loadConfig(
      {
        CONFIG_PATH: "local.json",
        GROK_BOT_WEBHOOK_URL: "https://grok.example/hooks",
        WEBHOOK_URL: "https://alias.example/hooks",
        GROK_BOT_WEBHOOK_SECRET: "grok-secret",
        WEBHOOK_SECRET: "alias-secret",
      },
      { cwd: dir },
    );
    assert.equal(grok.webhookUrl, "https://grok.example/hooks");
    assert.equal(grok.webhookSecret, "grok-secret");
    const alias = loadConfig(
      {
        CONFIG_PATH: "local.json",
        WEBHOOK_URL: "https://alias.example/hooks",
        WEBHOOK_SECRET: "alias-secret",
      },
      { cwd: dir },
    );
    assert.equal(alias.webhookUrl, "https://alias.example/hooks");
    assert.equal(alias.webhookSecret, "alias-secret");
    const fromFile = loadConfig(
      { CONFIG_PATH: "local.json", GROK_BOT_WEBHOOK_SECRET_FILE: "./grok-secret.txt" },
      { cwd: dir },
    );
    assert.equal(fromFile.webhookUrl, "https://file.example/hooks");
    assert.equal(fromFile.webhookSecret, "grok-file-secret");
    const aliasFile = loadConfig({ CONFIG_PATH: "local.json", WEBHOOK_SECRET_FILE: "./alias-secret.txt" }, { cwd: dir });
    assert.equal(aliasFile.webhookSecret, "alias-file-secret");
    const configFile = loadConfig({ CONFIG_PATH: "local.json" }, { cwd: dir });
    assert.equal(configFile.webhookSecret, "alias-file-secret");
    assert.equal(loadConfig({}, { cwd: dir }).autoEnrollIntervalMs, 30_000);
    assert.equal(loadConfig({}, { cwd: dir }).outboxMaxAttempts, 5);
    assert.equal(loadConfig({}, { cwd: dir }).startupReconnectMaxAttempts, 5);
    assert.equal(loadConfig({}, { cwd: dir }).reauthAlertEnabled, false);
    assert.equal(loadConfig({}, { cwd: dir }).retentionDays, 30);
    assert.equal(loadConfig({ AUTO_ENROLL_INTERVAL_MS: "0", OUTBOX_MAX_ATTEMPTS: "1" }).autoEnrollIntervalMs, 0);
    assert.throws(() => loadConfig({ AUTO_ENROLL_INTERVAL_MS: "-1" }), /non-negative/);
    assert.throws(() => loadConfig({ OUTBOX_MAX_ATTEMPTS: "0" }), /positive/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function withUntty<T>(run: () => Promise<T>): Promise<T> {
  const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
  const previous = stdin.isTTY;
  Object.defineProperty(stdin, "isTTY", { value: false, configurable: true });
  return run().finally(() => {
    Object.defineProperty(stdin, "isTTY", { value: previous, configurable: true });
  });
}

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await run(), out, err };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

function listenStatus(status: number): Promise<{ url: string; hits: unknown[]; close: () => Promise<void> }> {
  const hits: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    hits.push({
      body: raw ? (JSON.parse(raw) as unknown) : null,
      authorization: request.headers.authorization ?? null,
      idempotency: request.headers["idempotency-key"] ?? null,
    });
    response.writeHead(status, { "content-type": "application/json" });
    response.end("{}");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("status mock has no port"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/hooks`,
        hits,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

test("status --json omits raw cursors and a reauth alert is sent once", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-json-"));
  const databasePath = join(dir, "wake.sqlite");
  const mcp = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise<void>((resolve, reject) => {
    mcp.once("error", reject);
    mcp.listen(0, "127.0.0.1", () => resolve());
  });
  const mcpAddress = mcp.address();
  if (mcpAddress === null || typeof mcpAddress === "string") throw new Error("mcp mock has no port");
  const hook = await listenStatus(204);
  const env = {
    T3_MCP_URL: `http://127.0.0.1:${mcpAddress.port}/mcp`,
    GROK_BOT_WEBHOOK_URL: hook.url,
    GROK_BOT_WEBHOOK_SECRET: SECRET,
    ENVIRONMENT_ID: ENV_ID,
    DATABASE_PATH: databasePath,
    REGISTRY_PATH: join(dir, "registry.json"),
    REAUTH_ALERT_ENABLED: "true",
    STARTUP_RECONNECT_MAX_ATTEMPTS: "0",
  };
  try {
    await withUntty(async () => {
      const primed = new Store(databasePath);
      primed.saveCursor("thread.run_settled", "cursor-secret-value", WHEN);
      primed.upsertRegistration(registration({ title: "Visible", link: "https://example.invalid/t/1" }));
      primed.close();
      const status = await capture(() => main(["status", "--json"], env, dir));
      assert.equal(status.code, 0);
      assert.equal(status.out.includes("cursor-secret-value"), false);
      assert.equal(status.out.includes(SECRET), false);
      const parsed = JSON.parse(status.out) as {
        cursors: Array<{ eventType: string; present: boolean; cursor?: string }>;
        lastPollAt: string | null;
        outbox: { pending: number; sending: number; accepted: number; failed: number };
        registrations: Array<{ title: string | null; link: string | null }>;
        auth: { status: string };
      };
      assert.equal(parsed.cursors[0]?.present, true);
      assert.equal(parsed.cursors[0]?.cursor, undefined);
      assert.equal(parsed.outbox.pending, 0);
      assert.equal(parsed.outbox.sending, 0);
      assert.equal(parsed.registrations[0]?.title, "Visible");
      assert.equal(parsed.auth.status, "unknown");

      const first = await capture(() =>
        Promise.race([
          main(["run"], env, dir),
          new Promise<number>((_resolve, reject) => {
            setTimeout(() => reject(new Error("run hung")), 8_000);
          }),
        ]),
      );
      assert.equal(first.code, 2);
      assert.equal(first.err.includes(SECRET), false);
      assert.equal(hook.hits.length, 1);
      const hit = hook.hits[0] as {
        body: { eventType?: string; httpStatus?: number; hint?: string; untrusted?: boolean };
        idempotency: string | null;
      };
      assert.equal(hit.body.eventType, "daemon.reauth_required");
      assert.equal(hit.body.httpStatus, 401);
      assert.equal(hit.body.hint, REAUTH_HINT);
      assert.equal(hit.body.untrusted, true);
      assert.equal(hit.idempotency, `reauth:${ENV_ID}`);

      const second = await capture(() =>
        Promise.race([
          main(["run"], env, dir),
          new Promise<number>((_resolve, reject) => {
            setTimeout(() => reject(new Error("run hung")), 8_000);
          }),
        ]),
      );
      assert.equal(second.code, 2);
      assert.equal(hook.hits.length, 1);
      const viewed = new Store(databasePath);
      try {
        noteAuth(viewed, { kind: "ok" });
        assert.equal(viewed.reauthAlertSentAt(), null);
      } finally {
        viewed.close();
      }
    });
  } finally {
    await hook.close();
    await new Promise<void>((resolve, reject) => {
      mcp.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed reauth alert still exits 2", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-alert-fail-"));
  const mcp = createServer((_request, response) => {
    response.writeHead(403, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end('{"error":"forbidden"}');
  });
  await new Promise<void>((resolve, reject) => {
    mcp.once("error", reject);
    mcp.listen(0, "127.0.0.1", () => resolve());
  });
  const address = mcp.address();
  if (address === null || typeof address === "string") throw new Error("mcp mock has no port");
  try {
    await withUntty(async () => {
      const run = await capture(() =>
        Promise.race([
          main(
            ["run"],
            {
              T3_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
              GROK_BOT_WEBHOOK_URL: "http://127.0.0.1:1/hooks",
              GROK_BOT_WEBHOOK_SECRET: SECRET,
              ENVIRONMENT_ID: ENV_ID,
              DATABASE_PATH: join(dir, "wake.sqlite"),
              REGISTRY_PATH: join(dir, "registry.json"),
              REAUTH_ALERT_ENABLED: "true",
              STARTUP_RECONNECT_MAX_ATTEMPTS: "0",
            },
            dir,
          ),
          new Promise<number>((_resolve, reject) => {
            setTimeout(() => reject(new Error("run hung")), 8_000);
          }),
        ]),
      );
      assert.equal(run.code, 2);
      assert.equal(run.err.includes(SECRET), false);
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      mcp.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("SIGTERM to the wrapper exits 0", { concurrency: false, timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-wrapper-"));
  const sockets = new Set<Socket>();
  let seen: (() => void) | undefined;
  const arrived = new Promise<void>((resolve) => {
    seen = resolve;
  });
  const server: Server = createServer(() => {
    seen?.();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("wrapper mock has no port");
  const bin = fileURLToPath(new URL("../bin/t3-mcp-events-wake.js", import.meta.url));
  let stderr = "";
  const child = spawn(process.execPath, [bin, "run"], {
    detached: true,
    env: {
      ...process.env,
      T3_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
      GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
      GROK_BOT_WEBHOOK_SECRET: SECRET,
      ENVIRONMENT_ID: ENV_ID,
      DATABASE_PATH: join(dir, "wake.sqlite"),
      REGISTRY_PATH: join(dir, "registry.json"),
      OAUTH_TOKEN_PATH: join(dir, "oauth-tokens.json"),
      MCP_REQUEST_TIMEOUT_MS: "60000",
      STARTUP_RECONNECT_MAX_ATTEMPTS: "0",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  try {
    await Promise.race([
      arrived,
      once(child, "exit").then(() => {
        throw new Error(`wrapper exited before connect stderr=${stderr}`);
      }),
    ]);
    child.kill("SIGTERM");
    const [code, signal] = (await Promise.race([
      once(child, "exit"),
      new Promise((resolve) => {
        setTimeout(() => resolve(["timeout", stderr]), 15_000);
      }),
    ])) as [number | string | null, NodeJS.Signals | string | null];
    assert.equal(signal, null, stderr);
    assert.equal(code, 0, stderr);
  } finally {
    if (typeof child.pid === "number") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The process group has already exited.
      }
    }
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("idle cycles with zero registrations still drain pending outbox rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-idle-drain-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const clock = clockAt(Date.parse(WHEN));
  store.acceptWake(
    {
      dedupKey: `settled:${THREAD_ID}:${RUN_ID}`,
      body: {
        schemaVersion: 1,
        source: "events",
        eventType: "thread.run_settled",
        eventId: "evt-idle-1",
        occurredAt: WHEN,
        environmentId: ENV_ID,
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        runId: RUN_ID,
        requestId: null,
        outcome: "completed",
        kind: null,
        untrusted: true,
        notice: { class: "coding_round_incomplete" },
      },
    },
    WHEN,
  );
  let polls = 0;
  let posts = 0;
  const session: EventsSession = {
    async assertReady() {
      return { pollTypes: ["thread.run_settled", "thread.needs_input"], watch: "absent", unknownNames: [] };
    },
    async poll() {
      polls += 1;
      return { events: [], cursor: null, hasMore: false, truncated: false, nextPollMs: null };
    },
    async readThread() {
      return { available: false };
    },
    async listThreads() {
      return { available: false };
    },
    async close() {},
  };
  try {
    await runCycles({
      config: baseConfig(dir, { pollIntervalMs: 0 }),
      session,
      store,
      clock,
      log: createLogger([SECRET], () => undefined),
      fetchImpl: async () => {
        posts += 1;
        return new Response("{}", { status: 202 });
      },
      maxCycles: 1,
    });
    assert.equal(polls, 0);
    assert.equal(posts, 1);
    assert.equal(store.counts().accepted, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("blank retry-after header falls back to retryDelayMs instead of 0", async () => {
  const clock = clockAt(Date.parse(WHEN));
  const log = createLogger([SECRET], () => undefined);
  let calls = 0;
  const result = await postWake({
    url: "https://example.invalid/hooks/routine",
    secret: SECRET,
    body: {
      schemaVersion: 1,
      source: "daemon",
      eventType: "daemon.reauth_required",
      occurredAt: WHEN,
      environmentId: ENV_ID,
      httpStatus: 401,
      hint: REAUTH_HINT,
      untrusted: true,
    },
    retryDelayMs: 250,
    clock,
    log,
    fetchImpl: async () => {
      calls += 1;
      return new Response("busy", { status: 429, headers: { "retry-after": "   " } });
    },
  });
  assert.equal(calls, 2);
  assert.equal(clock.now() - Date.parse(WHEN), 250);
  assert.deepEqual(result, { outcome: "failed", retryable: true, error: "http 429" });
});

type OutboxSql = {
  state: string;
  attempts: number;
  updated_at: string;
  next_attempt_at: string | null;
};

function readRows(path: string): OutboxSql[] {
  const db = new DatabaseSync(path);
  const rows = db
    .prepare("SELECT state, attempts, updated_at, next_attempt_at FROM outbox ORDER BY id")
    .all() as OutboxSql[];
  db.close();
  return rows;
}
