import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Clock } from "../src/clock.ts";
import { iso } from "../src/clock.ts";
import type { Config } from "../src/config.ts";
import type { ThreadListItem } from "../src/domain.ts";
import { runCycles } from "../src/loop.ts";
import { enrollmentMatches } from "../src/policy.ts";
import type { PollSelection } from "../src/protocol.ts";
import { createLogger } from "../src/redact.ts";
import type { EventsSession, ThreadListResult } from "../src/session.ts";
import { emptyRegistration, Store } from "../src/store.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ENV = "00000000-0000-4000-8000-000000000011";
const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_THREAD = "00000000-0000-4000-8000-000000000099";
const RUN_ID = "00000000-0000-4000-8000-000000000003";
const PROJECT_ID = "00000000-0000-4000-8000-000000000004";
const WHEN = "2026-11-01T00:00:00.000Z";

function clockAt(start: number): Clock {
  let now = start;
  return {
    now: () => now,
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
    webhookSecret: "fixture-bearer-secret-9f3c",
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

function thread(partial: Partial<ThreadListItem> & { threadId: string }): ThreadListItem {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title: "Alpha work",
    link: null,
    latestRunId: null,
    ...partial,
  };
}

test("empty enrollment rules match nothing", () => {
  const rules = { projectIds: [], titlePrefixes: [], environmentIds: [] };
  assert.equal(enrollmentMatches(rules, thread({ threadId: THREAD_ID })), false);
});

test("enrollment matches project, title prefix, and environment together", () => {
  const rules = { projectIds: [PROJECT_ID], titlePrefixes: ["Alpha"], environmentIds: [ENV_ID] };
  assert.equal(enrollmentMatches(rules, thread({ threadId: THREAD_ID })), true);
  assert.equal(enrollmentMatches(rules, thread({ threadId: OTHER_THREAD, projectId: "other" })), false);
  assert.equal(enrollmentMatches(rules, thread({ threadId: OTHER_THREAD, title: "Beta" })), false);
  assert.equal(
    enrollmentMatches(rules, thread({ threadId: OTHER_THREAD, environmentId: OTHER_ENV })),
    false,
  );
});

function quietSession(list?: () => Promise<ThreadListResult> | ThreadListResult): EventsSession {
  const ready: PollSelection = {
    pollTypes: ["thread.run_settled", "thread.needs_input"],
    watch: "absent",
    unknownNames: [],
  };
  return {
    async assertReady() {
      return ready;
    },
    async poll() {
      return { events: [], cursor: "quiet", hasMore: false, truncated: false, nextPollMs: null };
    },
    async readThread() {
      return { available: false };
    },
    async listThreads() {
      if (!list) return { available: false };
      return list();
    },
    async close() {},
  };
}

test("empty rules never call thread list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-enroll-"));
  const store = new Store(join(dir, "wake.sqlite"));
  let listed = 0;
  try {
    await runCycles({
      config: baseConfig(dir),
      session: quietSession(() => {
        listed += 1;
        return { available: true, threads: [thread({ threadId: THREAD_ID })] };
      }),
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(listed, 0);
    assert.equal(store.listRegistrations().length, 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a configured project rule enrolls only matching threads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-enroll-match-"));
  const store = new Store(join(dir, "wake.sqlite"));
  try {
    await runCycles({
      config: baseConfig(dir, { enrollment: { projectIds: [PROJECT_ID], titlePrefixes: [], environmentIds: [] } }),
      session: quietSession(async () => ({
        available: true,
        threads: [
          thread({ threadId: THREAD_ID, title: "Alpha" }),
          thread({ threadId: OTHER_THREAD, projectId: "other-project", title: "Alpha" }),
        ],
      })),
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    const rows = store.listRegistrations();
    assert.deepEqual(rows.map((row) => row.threadId), [THREAD_ID]);
    assert.equal(rows[0]?.runId, null);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing t3_thread_list skips enrollment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-enroll-skip-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const lines: string[] = [];
  try {
    await runCycles({
      config: baseConfig(dir, { enrollment: { projectIds: [PROJECT_ID], titlePrefixes: [], environmentIds: [] } }),
      session: quietSession(async () => ({ available: false })),
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], (line) => lines.push(line)),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 2,
    });
    assert.equal(store.listRegistrations().length, 0);
    assert.equal(lines.filter((line) => line.includes("t3_thread_list is unavailable")).length, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function settledSession(watch: PollSelection["watch"], noticeLink: string | null): EventsSession {
  return {
    async assertReady() {
      return {
        pollTypes:
          watch === "polling"
            ? ["thread.run_settled", "thread.needs_input", "pr.watch_wake"]
            : ["thread.run_settled", "thread.needs_input"],
        watch,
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
                ...(noticeLink ? { link: noticeLink } : {}),
              },
            },
          ],
          cursor: "after-settled",
          hasMore: false,
          truncated: false,
          nextPollMs: null,
        };
      }
      if (request.name === "pr.watch_wake" && request.cursor === "watch-cursor") {
        return {
          events: [
            {
              eventId: "evt-watch",
              timestamp: WHEN,
              data: {
                occurredAt: WHEN,
                threadId: THREAD_ID,
                summary: "checks passed",
                outcome: "completed",
                watchEnded: true,
                link: "https://example.invalid/acme/widget/pull/12",
              },
            },
          ],
          cursor: "after-watch",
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
      return { available: false };
    },
    async close() {},
  };
}

async function arm(dir: string, watch: PollSelection["watch"], link: string | null): Promise<{
  store: Store;
  config: Config;
}> {
  const store = new Store(join(dir, "wake.sqlite"));
  const now = iso(clockAt(Date.parse(WHEN)));
  store.setBootstrapped(now);
  store.saveCursor("thread.run_settled", "cursor", now);
  store.saveCursor("thread.needs_input", "cursor", now);
  if (watch === "polling") store.saveCursor("pr.watch_wake", "watch-cursor", now);
  store.upsertRegistration({
    ...emptyRegistration({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      title: null,
      link,
      registeredAt: WHEN,
    }),
    snapshotted: true,
  });
  return { store, config: baseConfig(dir, { autoUnregister: true }) };
}

test("auto-unregister waits for a polling watch to end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-unreg-wait-"));
  const armed = await arm(dir, "polling", "https://example.invalid/acme/widget/pull/12");
  try {
    await runCycles({
      config: armed.config,
      session: settledSession("polling", "https://example.invalid/acme/widget/pull/12"),
      store: armed.store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(armed.store.listRegistrations().length, 0);
  } finally {
    armed.store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a finished round stays registered until the watch ends", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-unreg-hold-"));
  const store = new Store(join(dir, "wake.sqlite"));
  const now = iso(clockAt(Date.parse(WHEN)));
  store.setBootstrapped(now);
  store.saveCursor("thread.run_settled", "cursor", now);
  store.saveCursor("thread.needs_input", "cursor", now);
  store.saveCursor("pr.watch_wake", "quiet", now);
  store.upsertRegistration({
    ...emptyRegistration({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      title: null,
      link: "https://example.invalid/acme/widget/pull/12",
      registeredAt: WHEN,
    }),
    snapshotted: true,
  });
  try {
    const session = settledSession("polling", "https://example.invalid/acme/widget/pull/12");
    const original = session.poll.bind(session);
    session.poll = async (request) => {
      if (request.name === "pr.watch_wake") {
        return { events: [], cursor: "quiet", hasMore: false, truncated: false, nextPollMs: null };
      }
      return original(request);
    };
    await runCycles({
      config: baseConfig(dir, { autoUnregister: true }),
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(store.listRegistrations().length, 1);
    assert.equal(store.listRegistrations()[0]?.prWatchEnded, false);
    assert.equal(store.listRegistrations()[0]?.lastNoticeClass, "coding_round_finished");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("coding_round_incomplete unregisters without a watch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-unreg-incomplete-"));
  const armed = await arm(dir, "polling", null);
  try {
    await runCycles({
      config: armed.config,
      session: settledSession("polling", null),
      store: armed.store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(armed.store.listRegistrations().length, 0);
  } finally {
    armed.store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an absent watch unregisters a settled run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-unreg-absent-"));
  const armed = await arm(dir, "absent", "https://example.invalid/acme/widget/pull/12");
  try {
    await runCycles({
      config: armed.config,
      session: settledSession("absent", "https://example.invalid/acme/widget/pull/12"),
      store: armed.store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(armed.store.listRegistrations().length, 0);
  } finally {
    armed.store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-unregister stays off unless configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-unreg-off-"));
  const armed = await arm(dir, "absent", null);
  try {
    await runCycles({
      config: baseConfig(dir, { autoUnregister: false }),
      session: settledSession("absent", null),
      store: armed.store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger([], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(armed.store.listRegistrations().length, 1);
  } finally {
    armed.store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
