import assert from "node:assert/strict";
import { SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { WRANGLER_VERSION } from "../src/cf-init.ts";
import { postChannelWake } from "../src/channels.ts";
import type { Clock } from "../src/clock.ts";
import { main } from "../src/cli.ts";
import {
  assertRuntimeConfig,
  loadConfig,
  redactionSecrets,
  resolveWebhookDelivery,
  type Config,
} from "../src/config.ts";
import { runDoctor } from "../src/doctor.ts";
import {
  inputDedupKey,
  parseThreadRead,
  settledDedupKey,
  snapshotInputDedupKey,
  wakesFromSnapshot,
  type Registration,
  type ThreadReadView,
  type Wake,
} from "../src/domain.ts";
import { acquireInstanceLock, InstanceLockedError, type LockHooks, type LockIdentity } from "../src/lock.ts";
import { runCycles } from "../src/loop.ts";
import { FileOAuthClientProvider } from "../src/oauth-file.ts";
import { createLogger, redact } from "../src/redact.ts";
import { writeRegistry } from "../src/registry.ts";
import { replayFailed } from "../src/replay.ts";
import { isStaleCursorMessage, ReauthRequiredError, TransientError, type EventsSession } from "../src/session.ts";
import { DARWIN_LABEL, renderService, runService } from "../src/service.ts";
import { mapSdkError, SdkEventsSession } from "../src/sdk-session.ts";
import { emptyRegistration, historyCutoff, Store } from "../src/store.ts";
import { postWake } from "../src/webhook.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const SECRET = "fixture-bearer-secret-9f3c";
const WHEN = "2026-11-01T00:00:00.000Z";

const metadata = {
  redirect_uris: ["http://127.0.0.1:9/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

function clockAt(start: number): Clock & { set(next: number): void } {
  let now = start;
  return {
    now: () => now,
    set(next: number) {
      now = next;
    },
    sleep: async () => undefined,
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
      runId: "run-1",
      projectId: null,
      title: "fixture",
      link: null,
      registeredAt: WHEN,
    }),
    ...overrides,
  };
}

function view(overrides?: Partial<ThreadReadView>): ThreadReadView {
  return {
    projectId: null,
    title: null,
    link: null,
    status: "running",
    latestRunId: "run-1",
    activeRunId: "run-1",
    pendingRequestCount: 0,
    pendingRequests: [],
    recentRuns: [],
    ...overrides,
  };
}

function wakeBody(id: string): Wake["body"] {
  return {
    schemaVersion: 1,
    source: "events",
    eventType: "thread.needs_input",
    eventId: id,
    occurredAt: WHEN,
    environmentId: ENV_ID,
    projectId: null,
    threadId: THREAD_ID,
    runId: null,
    requestId: id,
    outcome: null,
    kind: "user_input",
    untrusted: true,
    notice: { class: "user_question", requestId: id },
  };
}

function quietSession(poll: EventsSession["poll"]): EventsSession {
  return {
    async assertReady() {
      return { pollTypes: ["thread.needs_input"], watch: "absent", unknownNames: [] };
    },
    poll,
    async readThread() {
      return { available: false };
    },
    async listThreads() {
      return { available: false };
    },
    async close() {},
  };
}

function withUntty<T>(run: () => Promise<T>): Promise<T> {
  const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
  const previous = stdin.isTTY;
  Object.defineProperty(stdin, "isTTY", { value: false, configurable: true });
  return run().finally(() => {
    Object.defineProperty(stdin, "isTTY", { value: previous, configurable: true });
  });
}

test("systemd escapes percent and dollar and launchd kickstart follows bootstrap", async () => {
  const unit = renderService({
    platform: "linux",
    cwd: "/work",
    envFile: "/work/.env",
    nodePath: "/usr/bin/node",
    binPath: "/opt/100%app/$bin",
    cliPath: "/opt/cli.ts",
  });
  assert.match(unit, /ExecStart=\/usr\/bin\/node "\/opt\/100%%app\/\$\$bin" run/);
  assert.match(unit, /RestartSec=5/);
  assert.match(unit, /StartLimitIntervalSec=0/);
  assert.match(unit, /RestartPreventExitStatus=2/);

  const dir = await mkdtemp(join(tmpdir(), "t3-wake-kick-"));
  const calls: string[][] = [];
  try {
    const code = await runService({
      action: "install",
      cwd: dir,
      env: { HOME: dir },
      platform: "darwin",
      dir,
      uid: 501,
      apply: true,
      runCommand: async (file, args) => {
        calls.push([file, ...args]);
        return calls.length === 1 ? 0 : 0;
      },
    });
    assert.equal(code, 0);
    const plist = join(dir, "com.t3-mcp-events-wake.plist");
    assert.deepEqual(calls, [
      ["launchctl", "bootstrap", "gui/501", plist],
      ["launchctl", "kickstart", "-k", `gui/501/${DARWIN_LABEL}`],
    ]);
    const text = await readFile(plist, "utf8");
    assert.equal(text.includes("GROK_BOT_WEBHOOK"), false);
    assert.match(text, /T3_WAKE_SUPERVISED/);
    calls.length = 0;
    const failed = await runService({
      action: "install",
      cwd: dir,
      env: { HOME: dir },
      platform: "darwin",
      dir,
      uid: 501,
      apply: true,
      runCommand: async (file, args) => {
        calls.push([file, ...args]);
        return 3;
      },
    });
    assert.equal(failed, 3);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[1], "bootstrap");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("launchd supervision exits 0 on reauth and other supervisors keep exit 2", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-launchd-exit-"));
  const server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mcp mock has no port");
  const env = {
    T3_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
    GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
    GROK_BOT_WEBHOOK_SECRET: SECRET,
    ENVIRONMENT_ID: ENV_ID,
    DATABASE_PATH: join(dir, "wake.sqlite"),
    REGISTRY_PATH: join(dir, "registry.json"),
    STARTUP_RECONNECT_MAX_ATTEMPTS: "0",
    T3_WAKE_SUPERVISED: "launchd",
  };
  try {
    await withUntty(async () => {
      const supervised = await main(["run"], env, dir);
      assert.equal(supervised, 0);
      const plain = await main(["run"], { ...env, T3_WAKE_SUPERVISED: "systemd" }, dir);
      assert.equal(plain, 2);
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("session expiry and transport failures are transient and other client errors stay fatal", async () => {
  const expired = new SdkHttpError(SdkErrorCode.ClientHttpFailedToTerminateSession, "gone", { status: 404 });
  const sessionLost = new SdkHttpError(SdkErrorCode.ClientHttpUnexpectedContent, "session not found", { status: 400 });
  const badRequest = new SdkHttpError(SdkErrorCode.ClientHttpUnexpectedContent, "bad request", { status: 400 });
  const rpc = Object.assign(new Error("mcp session transport closed"), { code: -32001 });
  assert.ok(mapSdkError(expired) instanceof TransientError);
  assert.ok(mapSdkError(sessionLost) instanceof TransientError);
  assert.equal(mapSdkError(badRequest) instanceof TransientError, false);
  assert.ok(mapSdkError(rpc) instanceof TransientError);
  const fatal = new Error("invalid poll arguments");
  assert.equal(mapSdkError(fatal), fatal);
  assert.equal(mapSdkError(new Error("extension missing")) instanceof TransientError, false);
  assert.equal(mapSdkError(new Error("forbidden")) instanceof ReauthRequiredError, false);
  const forbidden = new SdkHttpError(SdkErrorCode.ClientHttpForbidden, "forbidden", { status: 403 });
  assert.ok(mapSdkError(forbidden) instanceof ReauthRequiredError);

  const session = new SdkEventsSession({
    async listTools() {
      return { tools: [{ name: "t3_thread_read" }] };
    },
    async request() {
      throw expired;
    },
    async callTool() {
      throw expired;
    },
    async close() {},
  });
  await assert.rejects(
    () => session.poll({ name: "thread.needs_input", arguments: {}, cursor: null, maxEvents: 1 }),
    (error: unknown) => error instanceof TransientError,
  );
  await assert.rejects(
    () => session.readThread({ environmentId: ENV_ID, threadId: THREAD_ID }),
    (error: unknown) => error instanceof TransientError,
  );
});

test("a transient thread read does not mark bootstrap done and a later read can", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-bootstrap-"));
  const store = new Store(join(dir, "wake.sqlite"));
  let reads = 0;
  const session: EventsSession = {
    async assertReady() {
      return { pollTypes: ["thread.needs_input"], watch: "absent", unknownNames: [] };
    },
    async poll() {
      return { events: [], cursor: "c", hasMore: false, truncated: false, nextPollMs: null };
    },
    async readThread() {
      reads += 1;
      if (reads === 1) throw new TransientError("mcp session transport failure");
      return { available: false };
    },
    async listThreads() {
      return { available: false };
    },
    async close() {},
  };
  try {
    store.upsertRegistration(registration());
    await runCycles({
      config: baseConfig(dir),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(store.isBootstrapped(), false);
    await runCycles({
      config: baseConfig(dir),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(store.isBootstrapped(), true);
    assert.ok(reads >= 2);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the poll loop reconnects after a transient session error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-reconnect-"));
  const store = new Store(join(dir, "wake.sqlite"));
  let polls = 0;
  let reconnects = 0;
  const session = quietSession(async () => {
    polls += 1;
    // pollOnce retries a transient error in place before the loop opens a new session.
    if (polls <= 5) throw new TransientError("mcp session transport failure");
    return { events: [], cursor: "c", hasMore: false, truncated: false, nextPollMs: null };
  });
  try {
    store.upsertRegistration(registration({ snapshotted: true }));
    store.setBootstrapped(WHEN);
    await runCycles({
      config: baseConfig(dir),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
      reconnect: async () => {
        reconnects += 1;
        return session;
      },
    });
    assert.equal(reconnects, 1);
    assert.equal(polls >= 6, true);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("stale cursor matching stays on the server phrase and does not treat unrelated expiry as stale", () => {
  assert.equal(isStaleCursorMessage("cursor expired"), true);
  assert.equal(isStaleCursorMessage("the cursor has expired"), true);
  assert.equal(isStaleCursorMessage("cursor is stale"), true);
  assert.equal(isStaleCursorMessage("invalid cursor"), true);
  assert.equal(isStaleCursorMessage("the document cursor field was updated and the token expired"), false);
  const mapped = mapSdkError(new Error("the document cursor field was updated and the token expired"));
  assert.equal(mapped.name, "Error");
});

test("snapshot wakes skip a settled run and share the input dedup key when the request id is known", () => {
  const settled = registration({ settledRunId: "run-1" });
  const done = view({
    recentRuns: [{ runId: "run-1", status: "completed", completedAt: WHEN }],
  });
  assert.equal(wakesFromSnapshot(settled, done, WHEN).some((wake) => wake.dedupKey.startsWith("settled:")), false);
  const fresh = wakesFromSnapshot(registration(), done, WHEN);
  assert.equal(fresh.some((wake) => wake.dedupKey === settledDedupKey(THREAD_ID, "run-1")), true);

  const waiting = view({
    status: "waiting",
    pendingRequestCount: 1,
    pendingRequests: [{ requestId: "req-9", kind: "approval" }],
  });
  const input = wakesFromSnapshot(registration(), waiting, WHEN);
  assert.equal(input.some((wake) => wake.dedupKey === inputDedupKey(THREAD_ID, "req-9")), true);
  assert.equal(input.some((wake) => wake.dedupKey.startsWith("snapshot-input:")), false);

  const unnamed = wakesFromSnapshot(registration(), view({ status: "waiting" }), WHEN);
  assert.equal(unnamed[0]?.dedupKey, snapshotInputDedupKey(THREAD_ID, "run-1"));
  assert.notEqual(unnamed[0]?.dedupKey, inputDedupKey(THREAD_ID, "req-9"));

  const parsed = parseThreadRead({
    thread: { pendingRequestCount: 1, pendingRequests: [{ requestId: "req-9" }] },
  });
  assert.equal(parsed?.pendingRequests[0]?.requestId, "req-9");
  assert.equal(parsed?.pendingRequests[0]?.kind, "user_input");
});

test("inbox retention is longer than outbox retention and live outbox rows keep their inbox", async () => {
  const cutoff = historyCutoff(Date.parse("2026-11-01T00:00:00.000Z"), 30);
  assert.ok(cutoff.inboxBefore < cutoff.outboxBefore);
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-retention-"));
  const path = join(dir, "wake.sqlite");
  const store = new Store(path);
  try {
    const wake = (id: string, at: string) => {
      assert.equal(store.acceptWake({ dedupKey: `input:${THREAD_ID}:${id}`, body: wakeBody(id) }, at), true);
    };
    wake("old", "2026-08-01T00:00:00.000Z");
    wake("kept", WHEN);
    wake("failed", "2020-01-01T00:00:00.000Z");
    const rows = store.pendingOutbox(10);
    const old = rows.find((row) => row.dedupKey.endsWith("old"));
    const kept = rows.find((row) => row.dedupKey.endsWith("kept"));
    const failed = rows.find((row) => row.dedupKey.endsWith("failed"));
    if (!old || !kept || !failed) throw new Error("missing rows");
    store.markOutbox(old.id, "accepted", "2026-08-02T00:00:00.000Z", null);
    store.markOutbox(kept.id, "accepted", WHEN, null);
    store.markOutbox(failed.id, "failed", "2020-01-02T00:00:00.000Z", "http 500");
    store.pruneHistory(cutoff.outboxBefore, cutoff.inboxBefore);
    assert.equal(store.counts().accepted, 1);
    assert.equal(store.counts().failed, 1);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path);
  const inbox = db.prepare("SELECT dedup_key FROM inbox").all() as Array<{ dedup_key: string }>;
  db.close();
  assert.equal(inbox.some((row) => row.dedup_key.endsWith("old")), true);
  assert.equal(inbox.some((row) => row.dedup_key.endsWith("failed")), true);
  await rm(dir, { recursive: true, force: true });
});

test("locks record start identity, steal only a stale holder, and refuse EPERM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-lockid-"));
  const path = join(dir, "wake.sqlite.lock");
  const self: LockIdentity = { pid: 42, bootId: "boot", startTicks: "10" };
  const foreign: LockIdentity = { pid: 7, bootId: "boot", startTicks: "10" };
  const hooks = (probe: "alive" | "dead" | "eperm", identity: LockIdentity | "dead" | "eperm"): LockHooks => ({
    probe: () => probe,
    identity: () => identity,
    self: () => self,
  });
  try {
    const body = JSON.stringify({ pid: 7, startedAt: WHEN, startTicks: "10", bootId: "boot", marker: "keep" });
    await writeFile(path, body, { mode: 0o600 });
    assert.throws(() => acquireInstanceLock(path, hooks("alive", foreign)), InstanceLockedError);
    assert.equal(await readFile(path, "utf8"), body);

    await writeFile(path, JSON.stringify({ pid: 7, startedAt: WHEN, startTicks: "99", bootId: "boot" }));
    const stolen = acquireInstanceLock(path, hooks("alive", { pid: 7, bootId: "boot", startTicks: "1" }));
    const replaced = JSON.parse(await readFile(path, "utf8")) as { pid: number; startTicks: string };
    assert.equal(replaced.pid, 42);
    assert.equal(replaced.startTicks, "10");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await writeFile(path, JSON.stringify({ pid: 42, startedAt: WHEN, startTicks: "77", bootId: "boot" }));
    stolen.release();
    assert.equal(JSON.parse(await readFile(path, "utf8")).startTicks, "77");

    await writeFile(path, JSON.stringify({ pid: 7, startedAt: WHEN, startTicks: "1" }));
    assert.throws(() => acquireInstanceLock(path, hooks("eperm", "eperm")), InstanceLockedError);
    assert.equal(JSON.parse(await readFile(path, "utf8")).startTicks, "1");
    const names = await readdir(dir);
    assert.equal(names.some((name) => name.endsWith(".tmp") || name.endsWith(".displaced")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("drain budget, circuit breaker, and failure budget leave other targets able to send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-drain-"));
  const path = join(dir, "wake.sqlite");
  const store = new Store(path);
  const urls: string[] = [];
  let now = Date.parse(WHEN);
  const clock: Clock = {
    now: () => now,
    sleep: async () => undefined,
  };
  const config = baseConfig(dir, {
    drainBudgetMs: 500,
    maxSendsPerHour: 10,
    outboxMaxAttempts: 5,
    webhookTargets: {
      bad: { url: "https://bad.example/hook", secret: "bad-secret-value" },
      good: { url: "https://good.example/hook", secret: "good-secret-value" },
    },
  });
  try {
    for (const id of ["a", "b"]) {
      assert.equal(store.acceptWake({ dedupKey: `input:${THREAD_ID}:${id}`, body: wakeBody(id) }, WHEN, null), true);
    }
    await runCycles({
      config,
      session: quietSession(async () => {
        throw new Error("poll should not run without registrations");
      }),
      store,
      clock,
      log: createLogger([], () => undefined),
      fetchImpl: async (url) => {
        urls.push(url);
        now += 1_000;
        return new Response("{}", { status: 200 });
      },
      maxCycles: 1,
    });
    assert.equal(urls.length, 1);
    assert.equal(store.counts().pending, 1);
    assert.equal(store.counts().accepted, 1);

    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const dir2 = await mkdtemp(join(tmpdir(), "t3-wake-circuit-"));
  const store2 = new Store(join(dir2, "wake.sqlite"));
  const seen: string[] = [];
  try {
    for (const [id, target] of [
      ["bad-1", "bad"],
      ["bad-2", "bad"],
      ["good-1", "good"],
    ] as const) {
      assert.equal(
        store2.acceptWake({ dedupKey: `input:${THREAD_ID}:${id}`, body: wakeBody(id) }, WHEN, target),
        true,
      );
    }
    await runCycles({
      config: baseConfig(dir2, {
        maxFailuresPerHour: 1,
        circuitFailureThreshold: 100,
        outboxMaxAttempts: 5,
        webhookTargets: config.webhookTargets,
      }),
      session: quietSession(async () => ({ events: [], cursor: "c", hasMore: false, truncated: false, nextPollMs: null })),
      store: store2,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async (url) => {
        seen.push(url);
        return new Response("{}", { status: url.includes("bad.example") ? 503 : 200 });
      },
      maxCycles: 1,
    });
    assert.deepEqual(seen, [
      "https://bad.example/hook",
      "https://bad.example/hook",
      "https://good.example/hook",
    ]);
    const rows = store2.pendingOutbox(10);
    const deferred = rows.find((row) => row.dedupKey.endsWith("bad-2"));
    assert.equal(deferred?.attempts, 0);
    assert.equal(deferred?.lastError, "failure budget");
    assert.equal(store2.countSendsSince(0), 1);
  } finally {
    store2.close();
    await rm(dir2, { recursive: true, force: true });
  }
});

test("a circuit breaker skips a target after consecutive retryable failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-circuit-open-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const seen: string[] = [];
  try {
    for (const id of ["bad-1", "bad-2"]) {
      assert.equal(
        store.acceptWake({ dedupKey: `input:${THREAD_ID}:${id}`, body: wakeBody(id) }, WHEN, "bad"),
        true,
      );
    }
    await runCycles({
      config: baseConfig(dir, {
        circuitFailureThreshold: 1,
        maxFailuresPerHour: 100,
        outboxMaxAttempts: 5,
        webhookTargets: { bad: { url: "https://bad.example/hook", secret: "bad-secret-value" } },
      }),
      session: quietSession(async () => ({ events: [], cursor: "c", hasMore: false, truncated: false, nextPollMs: null })),
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async (url) => {
        seen.push(url);
        return new Response("{}", { status: 503 });
      },
      maxCycles: 1,
    });
    assert.deepEqual(seen, ["https://bad.example/hook", "https://bad.example/hook"]);
    const deferred = store.pendingOutbox(10).find((row) => row.dedupKey.endsWith("bad-2"));
    assert.equal(deferred?.attempts, 0);
    assert.equal(deferred?.lastError, "circuit open");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a cooled outbox key is accepted as a duplicate instead of being reclaimed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-cool-"));
  const path = join(dir, "wake.sqlite");
  const store = new Store(path);
  let posts = 0;
  let sleeps = 0;
  const clock: Clock = {
    now: () => Date.parse(WHEN),
    sleep: async () => {
      sleeps += 1;
      if (sleeps !== 1) return;
      const db = new DatabaseSync(path);
      db.prepare("UPDATE outbox SET state = 'pending'").run();
      db.close();
    },
  };
  try {
    assert.equal(store.acceptWake({ dedupKey: `input:${THREAD_ID}:once`, body: wakeBody("once") }, WHEN), true);
    await runCycles({
      config: baseConfig(dir),
      session: quietSession(async () => {
        throw new Error("no registrations");
      }),
      store,
      clock,
      log: createLogger([], () => undefined),
      fetchImpl: async () => {
        posts += 1;
        return new Response("{}", { status: 200 });
      },
      maxCycles: 2,
    });
    assert.equal(posts, 1);
    const db = new DatabaseSync(path);
    const row = db.prepare("SELECT state, attempts, last_error FROM outbox").get() as {
      state: string;
      attempts: number;
      last_error: string | null;
    };
    db.close();
    assert.equal(row.state, "accepted");
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, "accepted-duplicate");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("compensate re-reads the registration after the snapshot await", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-compensate-"));
  const store = new Store(join(dir, "wake.sqlite"));
  store.upsertRegistration(registration());
  const session: EventsSession = {
    async assertReady() {
      return { pollTypes: ["thread.needs_input"], watch: "absent", unknownNames: [] };
    },
    async poll() {
      return { events: [], cursor: "c", hasMore: false, truncated: false, nextPollMs: null };
    },
    async readThread() {
      const current = store.listRegistrations()[0];
      if (!current) throw new Error("missing registration");
      store.upsertRegistration({ ...current, chatId: "kept" });
      return { available: true, view: view() };
    },
    async listThreads() {
      return { available: false };
    },
    async close() {},
  };
  try {
    await runCycles({
      config: baseConfig(dir),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(store.listRegistrations()[0]?.chatId, "kept");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("oauth saves merge the latest file and quarantine a file that failed to parse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-oauth-merge-"));
  const path = join(dir, "oauth-tokens.json");
  try {
    await writeFile(path, JSON.stringify({ tokens: { access_token: "keep-me", token_type: "Bearer" } }), { mode: 0o600 });
    const provider = new FileOAuthClientProvider(path, metadata, () => undefined);
    provider.saveCodeVerifier("verifier-value");
    const saved = JSON.parse(await readFile(path, "utf8")) as {
      tokens?: { access_token?: string };
      codeVerifier?: string;
    };
    assert.equal(saved.tokens?.access_token, "keep-me");
    assert.equal(saved.codeVerifier, "verifier-value");
    assert.equal((await readdir(dir)).some((name) => name.endsWith(".lock") || name.endsWith(".tmp")), false);

    await writeFile(path, "not-json");
    assert.throws(() => new FileOAuthClientProvider(path, metadata, () => undefined), /failed to parse/);
    const names = await readdir(dir);
    assert.equal(names.some((name) => name.includes(".corrupt-")), true);
    assert.equal(names.includes("oauth-tokens.json"), false);
    assert.equal(names.some((name) => name.endsWith(".lock")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("numeric settings from the environment and the config file share one range check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-config-range-"));
  try {
    await writeFile(join(dir, "short.json"), JSON.stringify({ pollIntervalMs: 100 }));
    await writeFile(join(dir, "zero.json"), JSON.stringify({ retentionDays: 0 }));
    await writeFile(join(dir, "attempts.json"), JSON.stringify({ outboxMaxAttempts: 0 }));
    assert.throws(() => loadConfig({ CONFIG_PATH: "short.json" }, { cwd: dir }), /POLL_INTERVAL_MS/);
    assert.throws(() => loadConfig({ CONFIG_PATH: "zero.json" }, { cwd: dir }), /RETENTION_DAYS/);
    assert.throws(() => loadConfig({ CONFIG_PATH: "attempts.json" }, { cwd: dir }), /positive/);
    assert.throws(() => loadConfig({ POLL_INTERVAL_MS: "249" }), /250/);
    assert.throws(() => loadConfig({ POLL_MAX_EVENTS: "501" }), /500/);
    assert.throws(() => loadConfig({ OAUTH_CALLBACK_PORT: "70000" }), /65535/);
    assert.throws(() => loadConfig({ MAX_SENDS_PER_HOUR: "0" }), /positive/);
    assert.throws(() => loadConfig({ RETENTION_DAYS: "0" }), /positive/);
    assert.equal(loadConfig({ OAUTH_CALLBACK_PORT: "0" }).oauthCallbackPort, 0);
    const httpBearer = loadConfig({
      T3_MCP_URL: "https://example.invalid/mcp",
      GROK_BOT_WEBHOOK_URL: "http://example.invalid/hook",
      GROK_BOT_WEBHOOK_SECRET: SECRET,
      ENVIRONMENT_ID: ENV_ID,
    });
    assert.throws(() => assertRuntimeConfig(httpBearer), /must be https/);
    const loopback = loadConfig({
      T3_MCP_URL: "http://127.0.0.1:9/mcp",
      GROK_BOT_WEBHOOK_URL: "http://127.0.0.1:9/hooks",
      GROK_BOT_WEBHOOK_SECRET: SECRET,
      ENVIRONMENT_ID: ENV_ID,
    });
    assert.doesNotThrow(() => assertRuntimeConfig(loopback));
    const routed = loadConfig({
      T3_MCP_URL: "https://example.invalid/mcp",
      GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks",
      GROK_BOT_WEBHOOK_SECRET: SECRET,
      ENVIRONMENT_ID: ENV_ID,
      REMOTE_SECRET: "remote-secret-value",
      WEBHOOK_TARGETS: JSON.stringify({
        remote: { url: "http://example.invalid/hook", secretEnv: "REMOTE_SECRET" },
        local: { url: "http://127.0.0.1:9/hook", secretEnv: "REMOTE_SECRET" },
      }),
    });
    assert.equal(resolveWebhookDelivery(routed, "remote"), undefined);
    assert.equal(resolveWebhookDelivery(routed, "local")?.url, "http://127.0.0.1:9/hook");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redirects are not followed, response bodies are cancelled, and abort stops the send", async () => {
  let calls = 0;
  let cancelled = 0;
  const result = await postWake({
    url: "https://example.invalid/hooks",
    secret: SECRET,
    body: {
      schemaVersion: 1,
      source: "daemon",
      eventType: "daemon.ping",
      occurredAt: WHEN,
      environmentId: ENV_ID,
      untrusted: true,
    },
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init?.redirect, "manual");
      const response = new Response("secret-body", { status: 302, headers: { location: "https://evil.example" } });
      const body = response.body;
      if (body) {
        const cancel = body.cancel.bind(body);
        body.cancel = () => {
          cancelled += 1;
          return cancel();
        };
      }
      return response;
    },
    clock: clockAt(0),
    log: createLogger([SECRET], () => undefined),
  });
  assert.equal(result.outcome, "failed");
  if (result.outcome === "failed") {
    assert.equal(result.retryable, false);
    assert.equal(result.error, "redirect 302");
  }
  assert.equal(calls, 1);
  assert.equal(cancelled, 1);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      postChannelWake({
        channel: { kind: "ntfy", url: "https://ntfy.example/team", secret: "" },
        body: {
          schemaVersion: 1,
          source: "daemon",
          eventType: "daemon.ping",
          occurredAt: WHEN,
          environmentId: ENV_ID,
          untrusted: true,
        },
        dedupKey: "ping:abort",
        fetchImpl: async () => {
          throw new DOMException("aborted", "AbortError");
        },
        clock: clockAt(0),
        log: { log() {} },
        timeoutMs: 1000,
        signal: controller.signal,
      }),
    (error: unknown) => error instanceof DOMException,
  );
});

test("doctor ping and reauth alerts use the configured receiver", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-doctor-ntfy-"));
  const posts: Array<{ url: string; auth: string | null; type: string | null }> = [];
  try {
    const config = baseConfig(dir, {
      webhookKind: "ntfy",
      webhookUrl: "https://ntfy.example/team",
      webhookSecret: "",
    });
    const code = await runDoctor({
      config,
      offline: true,
      ping: true,
      json: true,
      clock: clockAt(Date.parse(WHEN)),
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        posts.push({ url, auth: headers.get("authorization"), type: headers.get("content-type") });
        return new Response("ok", { status: 200 });
      },
      stdout() {},
    });
    assert.equal(code, 0);
    assert.equal(posts.length, 1);
    assert.match(posts[0]?.url ?? "", /ntfy\.example/);
    assert.equal(posts[0]?.auth, null);
    assert.match(posts[0]?.type ?? "", /text\/plain/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent replay claims a failed row once and keeps the receiver error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-replay-once-"));
  const path = join(dir, "wake.sqlite");
  const store = new Store(path);
  let fetches = 0;
  try {
    assert.equal(store.acceptWake({ dedupKey: `input:${THREAD_ID}:row`, body: wakeBody("row") }, WHEN), true);
    const row = store.pendingOutbox(1)[0];
    if (!row) throw new Error("missing row");
    store.markOutbox(row.id, "failed", WHEN, "http 503");
    const input = {
      store,
      config: baseConfig(dir),
      log: createLogger([], () => undefined),
      clock: clockAt(Date.parse(WHEN)),
      limit: 5,
      dryRun: false,
      fetchImpl: async () => {
        fetches += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response("no", { status: 400 });
      },
    };
    await Promise.all([replayFailed(input), replayFailed(input)]);
    assert.equal(fetches, 1);
    const db = new DatabaseSync(path);
    const stored = db.prepare("SELECT state, last_error FROM outbox").get() as { state: string; last_error: string };
    db.close();
    assert.equal(stored.state, "failed");
    assert.equal(stored.last_error, "http 400");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("registry and the sqlite file are private and an unchanged registry is not rewritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-perms-"));
  const registryPath = join(dir, "registry.json");
  const databasePath = join(dir, "wake.sqlite");
  try {
    const row = registration();
    writeRegistry(registryPath, [row], "2020-01-01T00:00:00.000Z");
    const first = await readFile(registryPath, "utf8");
    writeRegistry(registryPath, [row], "2026-11-01T00:00:00.000Z");
    assert.equal(await readFile(registryPath, "utf8"), first);
    assert.equal((await stat(registryPath)).mode & 0o777, 0o600);
    const store = new Store(databasePath);
    store.close();
    assert.equal((await stat(databasePath)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redaction covers MCP URL userinfo and query values", () => {
  const url = "https://alice:s3cret-pass@mcp.example/mcp?token=query-secret";
  const line = redact(`connect ${url} failed`, []);
  assert.equal(line.includes("s3cret-pass"), false);
  assert.equal(line.includes("query-secret"), false);
  assert.match(line, /\[redacted\]@mcp\.example/);
  const config = baseConfig("/tmp/unused", { t3McpUrl: url });
  const secrets = redactionSecrets(config);
  assert.equal(secrets.includes("s3cret-pass"), true);
  assert.equal(secrets.includes("query-secret"), true);
  const logged: string[] = [];
  createLogger(secrets, (text) => logged.push(text)).log(`run failed ${url}`);
  assert.equal(logged.join("\n").includes("s3cret-pass"), false);
  assert.equal(logged.join("\n").includes("query-secret"), false);
  assert.equal(WRANGLER_VERSION, "4.171.0");
});
