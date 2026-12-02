import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { Clock } from "../src/clock.ts";
import { loadConfig, redactionSecrets, type Config } from "../src/config.ts";
import { parseThreadList } from "../src/domain.ts";
import { main } from "../src/cli.ts";
import { runCycles } from "../src/loop.ts";
import { selectWebhookTargetName, withRouting } from "../src/policy.ts";
import { selectPollTypes } from "../src/protocol.ts";
import { createLogger } from "../src/redact.ts";
import { writeRegistry } from "../src/registry.ts";
import type { EventsSession } from "../src/session.ts";
import { emptyRegistration, Store } from "../src/store.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const RUN_ID = "00000000-0000-4000-8000-000000000003";
const PROJECT_ID = "00000000-0000-4000-8000-000000000004";
const WHEN = "2026-11-01T00:00:00.000Z";
const SECRET = "fixture-bearer-secret-9f3c";
const ALERT_SECRET = "fixture-alert-secret-aa11";
const ALERT_URL = "https://example.invalid/hooks/alerts";
const DEFAULT_URL = "https://example.invalid/hooks/routine";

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
    webhookUrl: DEFAULT_URL,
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

test("webhook target precedence is registration, then project, then environment, then default", () => {
  const byProject = { [PROJECT_ID]: "project-hook" };
  const byEnvironment = { [ENV_ID]: "env-hook" };
  assert.equal(
    selectWebhookTargetName({
      registrationTarget: "registration-hook",
      projectId: PROJECT_ID,
      environmentId: ENV_ID,
      byProject,
      byEnvironment,
    }),
    "registration-hook",
  );
  assert.equal(
    selectWebhookTargetName({
      registrationTarget: null,
      projectId: PROJECT_ID,
      environmentId: ENV_ID,
      byProject,
      byEnvironment,
    }),
    "project-hook",
  );
  assert.equal(
    selectWebhookTargetName({
      registrationTarget: null,
      projectId: "other-project",
      environmentId: ENV_ID,
      byProject,
      byEnvironment,
    }),
    "env-hook",
  );
  assert.equal(
    selectWebhookTargetName({
      registrationTarget: null,
      projectId: null,
      environmentId: "other-env",
      byProject,
      byEnvironment,
    }),
    null,
  );
});

test("routing metadata is omitted from the wake when unset", () => {
  const registration = emptyRegistration({
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    runId: RUN_ID,
    projectId: null,
    title: null,
    link: null,
    registeredAt: WHEN,
  });
  const routed = withRouting(
    {
      dedupKey: "settled:one",
      body: {
        schemaVersion: 1,
        source: "events",
        eventType: "thread.run_settled",
        eventId: "evt-1",
        occurredAt: WHEN,
        environmentId: ENV_ID,
        projectId: null,
        threadId: THREAD_ID,
        runId: RUN_ID,
        requestId: null,
        outcome: "completed",
        kind: null,
        untrusted: true,
        notice: { class: "coding_round_incomplete" },
      },
    },
    registration,
  );
  assert.equal("chatId" in routed.body, false);
  assert.equal("conversationId" in routed.body, false);
  assert.equal("sessionId" in routed.body, false);
  assert.equal("replyTo" in routed.body, false);
  assert.equal("title" in routed.body, false);
  assert.equal("link" in routed.body, false);
});

test("register persists routing metadata and a legacy database gains the columns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-route-"));
  try {
    const legacyPath = join(dir, "legacy.sqlite");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE registration (
        environment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        run_key TEXT NOT NULL,
        project_id TEXT,
        title TEXT,
        link TEXT,
        registered_at TEXT NOT NULL,
        last_event_type TEXT,
        last_event_id TEXT,
        last_known_status TEXT NOT NULL,
        last_outcome TEXT,
        last_notice_class TEXT,
        snapshotted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (environment_id, thread_id, run_key)
      );
    `);
    legacy
      .prepare(
        `INSERT INTO registration (
           environment_id, thread_id, run_key, project_id, title, link, registered_at, last_known_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ENV_ID, THREAD_ID, RUN_ID, null, null, null, WHEN, "unknown");
    legacy.close();
    const migrated = new Store(legacyPath);
    try {
      const row = migrated.listRegistrations()[0];
      assert.equal(row?.chatId, null);
      assert.equal(row?.conversationId, null);
      assert.equal(row?.sessionId, null);
      assert.equal(row?.replyTo, null);
      assert.equal(row?.webhookTarget, null);
      assert.equal(row?.prWatchEnded, false);
      assert.equal(row?.threadId, THREAD_ID);
    } finally {
      migrated.close();
    }

    const code = await main(
      [
        "register",
        "--thread-id",
        THREAD_ID,
        "--run-id",
        RUN_ID,
        "--project-id",
        PROJECT_ID,
        "--chat-id",
        "chat-1",
        "--conversation-id",
        "conv-1",
        "--session-id",
        "sess-1",
        "--reply-to",
        "reply-1",
        "--webhook-target",
        "alerts",
      ],
      {
        ENVIRONMENT_ID: ENV_ID,
        DATABASE_PATH: join(dir, "wake.sqlite"),
        REGISTRY_PATH: join(dir, "registry.json"),
      },
      dir,
    );
    assert.equal(code, 0);
    const kept = await main(
      ["register", "--thread-id", THREAD_ID, "--run-id", RUN_ID, "--project-id", PROJECT_ID],
      {
        ENVIRONMENT_ID: ENV_ID,
        DATABASE_PATH: join(dir, "wake.sqlite"),
        REGISTRY_PATH: join(dir, "registry.json"),
      },
      dir,
    );
    assert.equal(kept, 0);
    const registry = JSON.parse(await readFile(join(dir, "registry.json"), "utf8")) as {
      registrations: Array<Record<string, unknown>>;
    };
    assert.deepEqual(registry.registrations[0], {
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      title: null,
      link: null,
      chatId: "chat-1",
      conversationId: "conv-1",
      sessionId: "sess-1",
      replyTo: "reply-1",
      webhookTarget: "alerts",
      registeredAt: registry.registrations[0]?.registeredAt,
      lastEventType: null,
      lastEventId: null,
      lastKnownStatus: "unknown",
      lastOutcome: null,
      lastNoticeClass: null,
    });
    const text = await readFile(join(dir, "registry.json"), "utf8");
    assert.equal(text.includes(ALERT_SECRET), false);
    assert.equal(text.includes(ALERT_URL), false);
    assert.equal(text.includes(SECRET), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a wake stores the target name and posts the named URL without leaking it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-target-"));
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const lines: string[] = [];
  const store = new Store(join(dir, "wake.sqlite"));
  try {
    const config = baseConfig(dir, {
      webhookTargets: {
        alerts: { url: ALERT_URL, secret: ALERT_SECRET },
        projectHook: { url: "https://example.invalid/hooks/project", secret: "fixture-project-secret-bb22" },
      },
      webhookTargetByProject: { [PROJECT_ID]: "projectHook" },
    });
    store.upsertRegistration({
      ...emptyRegistration({
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        runId: RUN_ID,
        projectId: PROJECT_ID,
        title: null,
        link: null,
        registeredAt: WHEN,
      }),
      chatId: "chat-1",
      webhookTarget: "alerts",
      snapshotted: true,
    });
    store.setBootstrapped(WHEN);
    store.saveCursor("thread.run_settled", "cursor", WHEN);
    store.saveCursor("thread.needs_input", "cursor", WHEN);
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
                eventId: "evt-route",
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
            cursor: "next",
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
    await runCycles({
      config,
      session,
      store,
      clock: clockAt(Date.parse(WHEN)),
      log: createLogger(redactionSecrets(config), (line) => lines.push(line)),
      fetchImpl: async (url, init) => {
        posts.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response("{}", { status: 200 });
      },
      maxCycles: 1,
    });
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, ALERT_URL);
    assert.equal(posts[0]?.body.chatId, "chat-1");
    assert.equal("conversationId" in (posts[0]?.body ?? {}), false);
    const logged = lines.join("\n");
    assert.equal(logged.includes(ALERT_SECRET), false);
    assert.equal(logged.includes(ALERT_URL), false);
    assert.equal(logged.includes(SECRET), false);
    assert.equal(logged.includes("fixture-project-secret-bb22"), false);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(join(dir, "wake.sqlite"));
  const outbox = db.prepare("SELECT webhook_target, body_json, last_error FROM outbox").all() as Array<{
    webhook_target: string | null;
    body_json: string;
    last_error: string | null;
  }>;
  db.close();
  assert.equal(outbox[0]?.webhook_target, "alerts");
  assert.equal(outbox[0]?.body_json.includes(ALERT_URL), false);
  assert.equal(outbox[0]?.body_json.includes(ALERT_SECRET), false);
  assert.equal(outbox[0]?.last_error, null);
  const files = await Promise.all(
    ["wake.sqlite", "wake.sqlite-wal", "registry.json"].map(async (name) => {
      try {
        return await readFile(join(dir, name));
      } catch {
        return Buffer.alloc(0);
      }
    }),
  );
  const blob = Buffer.concat(files).toString("utf8");
  assert.equal(blob.includes(ALERT_SECRET), false);
  assert.equal(blob.includes(ALERT_URL), false);
  assert.equal(blob.includes("fixture-project-secret-bb22"), false);
  assert.equal(blob.includes("https://example.invalid/hooks/project"), false);
  await rm(dir, { recursive: true, force: true });
});

test("named target secrets come from env or a file and an inline secret is ignored", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-target-env-"));
  try {
    await writeFile(join(dir, "alert-secret.txt"), "file-alert-secret\n");
    const fromEnv = loadConfig(
      {
        WEBHOOK_TARGETS: JSON.stringify({
          alerts: { url: ALERT_URL, secretEnv: "ALERT_SECRET", secret: "inline-should-not-load" },
          files: { urlEnv: "FILE_URL", secretFile: "./alert-secret.txt" },
        }),
        ALERT_SECRET,
        FILE_URL: "https://example.invalid/hooks/files",
        WEBHOOK_TARGET_BY_PROJECT: `${PROJECT_ID}=alerts`,
      },
      { cwd: dir },
    );
    assert.equal(fromEnv.webhookTargets.alerts?.secret, ALERT_SECRET);
    assert.equal(fromEnv.webhookTargets.alerts?.url, ALERT_URL);
    assert.equal(fromEnv.webhookTargets.files?.secret, "file-alert-secret");
    assert.equal(fromEnv.webhookTargets.files?.url, "https://example.invalid/hooks/files");
    assert.equal(fromEnv.webhookTargetByProject[PROJECT_ID], "alerts");
    const lines: string[] = [];
    createLogger(redactionSecrets(fromEnv), (line) => lines.push(line)).log(
      `${ALERT_SECRET} ${ALERT_URL} file-alert-secret https://example.invalid/hooks/files`,
    );
    const logged = lines.join("\n");
    assert.equal(logged.includes(ALERT_SECRET), false);
    assert.equal(logged.includes(ALERT_URL), false);
    assert.equal(logged.includes("file-alert-secret"), false);
    assert.equal(logged.includes("https://example.invalid/hooks/files"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stream delivery is not a substitute for poll", () => {
  assert.throws(
    () =>
      selectPollTypes([
        { name: "thread.run_settled", delivery: ["stream"] },
        { name: "thread.needs_input", delivery: ["stream"] },
      ]),
    /poll delivery is not advertised/,
  );
  const selected = selectPollTypes([
    { name: "thread.run_settled", delivery: ["poll", "stream"] },
    { name: "thread.needs_input", delivery: ["poll"] },
  ]);
  assert.deepEqual(selected.pollTypes, ["thread.run_settled", "thread.needs_input"]);
});

test("parseThreadList reads a threads array and falls back to the operator environment", () => {
  const items = parseThreadList(
    { threads: [{ threadId: THREAD_ID, title: "Alpha", projectId: PROJECT_ID }] },
    ENV_ID,
  );
  assert.deepEqual(items, [
    {
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Alpha",
      link: null,
      latestRunId: null,
    },
  ]);
});

test("registry write keeps null routing fields when metadata is unset", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-registry-"));
  try {
    const registration = emptyRegistration({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      runId: null,
      projectId: null,
      title: null,
      link: null,
      registeredAt: WHEN,
    });
    writeRegistry(join(dir, "registry.json"), [registration], WHEN);
    const document = JSON.parse(await readFile(join(dir, "registry.json"), "utf8")) as {
      registrations: Array<Record<string, unknown>>;
    };
    assert.equal(document.registrations[0]?.chatId, null);
    assert.equal(document.registrations[0]?.webhookTarget, null);
    assert.equal(JSON.stringify(document).includes(SECRET), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
