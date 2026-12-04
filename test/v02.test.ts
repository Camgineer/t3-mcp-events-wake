import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";

import { main } from "../src/cli.ts";
import type { Config } from "../src/config.ts";
import { runDoctor, webhookDeliveryOf, type DoctorSession } from "../src/doctor.ts";
import { EVENTS_EXTENSION } from "../src/domain.ts";
import {
  ENVIRONMENT_PLACEHOLDER,
  extractRoutinePrompt,
  formatEnvAssignment,
  isAllowedServiceUrl,
  PROJECT_PLACEHOLDER,
  renderRoutinePrompt,
  runInit,
} from "../src/init.ts";
import { inspectInstanceLock } from "../src/lock.ts";
import { SdkEventsSession } from "../src/sdk-session.ts";
import { ReauthRequiredError } from "../src/session.ts";
import {
  defaultServiceDirectory,
  renderService,
  runService,
  type CommandRunner,
} from "../src/service.ts";
import { emptyRegistration, Store } from "../src/store.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000010";
const PROJECT_ID = "00000000-0000-4000-8000-000000000011";
const THREAD_ID = "00000000-0000-4000-8000-000000000012";
const SECRET = "fixture-bearer-secret-9f3c";
const WEBHOOK = "https://hooks.example.invalid/routine-secret-path";
const MCP = "https://mcp.example.invalid/t3";
const WHEN = "2026-11-01T00:00:00.000Z";
const CURSOR = "cursor-raw-value-do-not-print";
const TOKEN = "oauth-access-token-do-not-print";

function flags(entries: Record<string, string | true>): Map<string, string | true> {
  return new Map(Object.entries(entries));
}

function initFlags(extra?: Record<string, string | true>): Map<string, string | true> {
  return flags({
    "t3-mcp-url": MCP,
    "webhook-url": WEBHOOK,
    "webhook-secret": SECRET,
    "environment-id": ENV_ID,
    "skip-auth": true,
    ...extra,
  });
}

function baseConfig(dir: string, overrides?: Partial<Config>): Config {
  return {
    t3McpUrl: MCP,
    oauthTokenPath: join(dir, "oauth-tokens.json"),
    oauthCallbackPort: 9,
    oauthRedirectUrl: "http://127.0.0.1:9/callback",
    oauthTimeoutMs: 1000,
    webhookUrl: WEBHOOK,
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

function textOf(chunks: string[]): string {
  return chunks.join("");
}

function assertNoSecrets(text: string): void {
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(WEBHOOK), false);
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes(CURSOR), false);
}

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

test("service URLs accept https and loopback http only", () => {
  assert.equal(isAllowedServiceUrl("https://example.invalid/mcp"), true);
  assert.equal(isAllowedServiceUrl("http://127.0.0.1:8787/mcp"), true);
  assert.equal(isAllowedServiceUrl("http://localhost/mcp"), true);
  assert.equal(isAllowedServiceUrl("http://LOCALHOST/mcp"), true);
  assert.equal(isAllowedServiceUrl("http://example.invalid/mcp"), false);
  assert.equal(isAllowedServiceUrl("http://127.0.0.1.example.invalid/mcp"), false);
  assert.equal(isAllowedServiceUrl("http://[::1]/mcp"), false);
  assert.equal(isAllowedServiceUrl("ftp://example.invalid/mcp"), false);
  assert.equal(isAllowedServiceUrl("not a url"), false);
});

test("env assignment quotes spaces and rejects CR, LF, and mixed quotes", () => {
  assert.equal(formatEnvAssignment("A", "plain"), "A=plain");
  assert.equal(formatEnvAssignment("B", "hello world"), "B='hello world'");
  assert.equal(formatEnvAssignment("C", "it's fine"), 'C="it\'s fine"');
  assert.throws(() => formatEnvAssignment("D", "bad\nsecret"), /CR or LF/);
  assert.throws(() => formatEnvAssignment("E", "bad\rsecret"), /CR or LF/);
  assert.throws(() => formatEnvAssignment("F", `say "it's"`), /quoted safely/);
});

test("routine prompt extraction substitutes the environment id and optional project id", () => {
  const markdown = "before\n```text\nENVIRONMENT_ALLOWLIST: " +
    `${ENVIRONMENT_PLACEHOLDER}\nPROJECT_ALLOWLIST: ${PROJECT_PLACEHOLDER}\n` +
    "```\nafter\n";
  const extracted = extractRoutinePrompt(markdown);
  assert.equal(extracted.includes("```"), false);
  const kept = renderRoutinePrompt(extracted, ENV_ID);
  assert.equal(kept.includes(ENV_ID), true);
  assert.equal(kept.includes(ENVIRONMENT_PLACEHOLDER), false);
  assert.equal(kept.includes(PROJECT_PLACEHOLDER), true);
  const both = renderRoutinePrompt(extracted, ENV_ID, PROJECT_ID);
  assert.equal(both.includes(PROJECT_PLACEHOLDER), false);
  assert.equal(both.includes(PROJECT_ID), true);
  assert.throws(() => extractRoutinePrompt("no fence"), /prompt block/);
});

test("init writes a mode 0600 env file, skips auth, and does not print the secret", async () => {
  const dir = await tempDir("t3-wake-init-");
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runInit({
      flags: initFlags({
        "auto-enroll-prefix": "[bot:alerts]",
        "auto-enroll-project-id": PROJECT_ID,
        preset: "assist",
        out: join(dir, ".env"),
      }),
      cwd: dir,
      env: { DATABASE_PATH: join(dir, "wake.sqlite") },
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
      runAuth: async () => {
        throw new Error("auth should not run");
      },
    });
    assert.equal(code, 0);
    const written = await readFile(join(dir, ".env"), "utf8");
    const parsed = parseEnv(written);
    assert.equal(parsed.T3_MCP_URL, MCP);
    assert.equal(parsed.GROK_BOT_WEBHOOK_URL, WEBHOOK);
    assert.equal(parsed.GROK_BOT_WEBHOOK_SECRET, SECRET);
    assert.equal(parsed.ENVIRONMENT_ID, ENV_ID);
    assert.equal(parsed.AUTO_ENROLL_TITLE_PREFIXES, "[bot:alerts]");
    assert.equal(parsed.AUTO_ENROLL_PROJECT_IDS, PROJECT_ID);
    assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
    const printed = textOf(out);
    assert.match(printed, /auth skipped/);
    assert.match(printed, /preset assist/);
    assert.match(printed, /assisted-decision routine/);
    assert.match(printed, new RegExp(ENV_ID));
    assert.match(printed, new RegExp(PROJECT_ID));
    assert.equal(printed.includes(PROJECT_PLACEHOLDER), false);
    assert.match(printed, /next: npm start -- doctor/);
    assert.match(printed, /next: npm start -- service install/);
    assert.match(printed, /next: npm start -- run/);
    assertNoSecrets(printed);
    assertNoSecrets(textOf(err));
    const names = await readdir(dir);
    assert.equal(names.some((name) => name.includes(".tmp")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init quotes spaced secrets and round-trips them without printing them", async () => {
  const dir = await tempDir("t3-wake-init-quote-");
  const secret = "hello world # $";
  const out: string[] = [];
  try {
    const code = await runInit({
      flags: initFlags({ "webhook-secret": secret, out: join(dir, ".env") }),
      cwd: dir,
      env: {},
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    const written = await readFile(join(dir, ".env"), "utf8");
    assert.match(written, /GROK_BOT_WEBHOOK_SECRET='hello world # \$'/);
    assert.equal(parseEnv(written).GROK_BOT_WEBHOOK_SECRET, secret);
    assert.equal(textOf(out).includes(secret), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init refuses to overwrite unless --force is set", async () => {
  const dir = await tempDir("t3-wake-init-force-");
  const path = join(dir, ".env");
  try {
    writeFileSync(path, "KEEP=1\n", { mode: 0o600 });
    await assert.rejects(
      () => runInit({ flags: initFlags({ out: path }), cwd: dir, env: {}, stdout() {} }),
      /pass --force/,
    );
    assert.equal(await readFile(path, "utf8"), "KEEP=1\n");
    const code = await runInit({
      flags: initFlags({ out: path, force: true }),
      cwd: dir,
      env: {},
      stdout() {},
    });
    assert.equal(code, 0);
    assert.match(await readFile(path, "utf8"), /T3_MCP_URL=/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init rejects bad urls, presets, and values that cannot be stored", async () => {
  const dir = await tempDir("t3-wake-init-bad-");
  const path = join(dir, ".env");
  try {
    await assert.rejects(
      () =>
        runInit({
          flags: initFlags({ "t3-mcp-url": "http://example.invalid/mcp", out: path }),
          cwd: dir,
          env: {},
          stdout() {},
        }),
      /T3_MCP_URL must be https/,
    );
    await assert.rejects(
      () =>
        runInit({
          flags: initFlags({ "webhook-url": "http://example.invalid/hook", out: path }),
          cwd: dir,
          env: {},
          stdout() {},
        }),
      /GROK_BOT_WEBHOOK_URL must be https/,
    );
    await assert.rejects(
      () => runInit({ flags: initFlags({ preset: "yolo", out: path }), cwd: dir, env: {}, stdout() {} }),
      /unknown preset/,
    );
    await assert.rejects(
      () =>
        runInit({
          flags: initFlags({ "webhook-secret": "bad\nsecret", out: path }),
          cwd: dir,
          env: {},
          stdout() {},
        }),
      /CR or LF/,
    );
    await assert.rejects(
      () =>
        runInit({
          flags: initFlags({ "webhook-secret": `say "it's"`, out: path }),
          cwd: dir,
          env: {},
          stdout() {},
        }),
      /quoted safely/,
    );
    await assert.rejects(
      () => runInit({ flags: flags({ preset: "notify-only" }), cwd: dir, env: {}, stdout() {} }),
      /--t3-mcp-url is required/,
    );
    assert.equal(existsSync(path), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init cleans up the temp file when the rename fails", async () => {
  const dir = await tempDir("t3-wake-init-tmp-");
  const path = join(dir, ".env");
  try {
    mkdirSync(path);
    writeFileSync(join(path, "occupied"), "x");
    await assert.rejects(
      () => runInit({ flags: initFlags({ out: path, force: true }), cwd: dir, env: {}, stdout() {} }),
    );
    const names = await readdir(dir);
    assert.equal(names.some((name) => name.includes(".tmp")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init prompts for missing values and marks auth ok when runAuth succeeds", async () => {
  const dir = await tempDir("t3-wake-init-prompt-");
  const databasePath = join(dir, "wake.sqlite");
  const seen: string[] = [];
  let authed = 0;
  const answers: Record<string, string> = {
    "T3 MCP URL: ": "http://127.0.0.1:9/mcp",
    "Webhook URL: ": "http://localhost/hooks",
    "Webhook secret: ": SECRET,
    "Environment id: ": ENV_ID,
    "Auto-enroll title prefix (optional): ": "",
    "Auto-enroll project id (optional): ": "",
    "Preset [notify-only]: ": "",
  };
  const out: string[] = [];
  try {
    const code = await runInit({
      flags: flags({ out: join(dir, ".env") }),
      cwd: dir,
      env: { DATABASE_PATH: databasePath },
      prompt: async (question) => {
        seen.push(question);
        const answer = answers[question];
        if (answer === undefined) throw new Error(`unexpected question ${question}`);
        return answer;
      },
      runAuth: async (config) => {
        authed += 1;
        assert.equal(config.t3McpUrl, "http://127.0.0.1:9/mcp");
        assert.equal(config.webhookSecret, SECRET);
      },
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    assert.equal(authed, 1);
    assert.equal(seen.length, 7);
    const printed = textOf(out);
    assert.match(printed, /auth ok/);
    assert.match(printed, /notify-only routine/);
    assert.match(printed, new RegExp(ENV_ID));
    assert.match(printed, new RegExp(PROJECT_PLACEHOLDER));
    assertNoSecrets(printed);
    const store = new Store(databasePath);
    try {
      assert.equal(store.authView().status, "ok");
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init records reauth and still prints the autopilot prompt", async () => {
  const dir = await tempDir("t3-wake-init-reauth-");
  const databasePath = join(dir, "wake.sqlite");
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runInit({
      flags: initFlags({
        "skip-auth": true,
        preset: "autopilot",
        "auto-enroll-project-id": PROJECT_ID,
        out: join(dir, ".env"),
      }),
      cwd: dir,
      env: { DATABASE_PATH: databasePath },
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    assert.equal(code, 0);
    const skipped = textOf(out);
    assert.match(skipped, /autopilot/);
    assert.match(skipped, /0000000000000000000000000000000000000000/);
    assert.match(skipped, new RegExp(PROJECT_ID));
    assertNoSecrets(skipped);

    const again = join(dir, "reauth.env");
    const second: string[] = [];
    const secondErr: string[] = [];
    const failed = await runInit({
      flags: flags({
        "t3-mcp-url": MCP,
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        "environment-id": ENV_ID,
        preset: "autopilot",
        "auto-enroll-project-id": PROJECT_ID,
        out: again,
      }),
      cwd: dir,
      env: { DATABASE_PATH: databasePath },
      runAuth: async () => {
        throw new ReauthRequiredError(401);
      },
      stdout: (chunk) => second.push(chunk),
      stderr: (chunk) => secondErr.push(chunk),
    });
    assert.equal(failed, 2);
    const printed = textOf(second);
    assert.match(printed, /opt-in autopilot routine/);
    assert.match(printed, new RegExp(ENV_ID));
    assertNoSecrets(printed);
    assert.match(textOf(secondErr), /reauth_required/);
    assert.match(textOf(secondErr), /npm start -- auth/);
    assertNoSecrets(textOf(secondErr));
    const store = new Store(databasePath);
    try {
      assert.equal(store.authView().status, "reauth_required");
      assert.equal(store.authView().httpStatus, "401");
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspectInstanceLock reports none, alive, and stale without removing the file", async () => {
  const dir = await tempDir("t3-wake-lock-");
  const lockPath = join(dir, "wake.sqlite.lock");
  try {
    assert.deepEqual(inspectInstanceLock(lockPath), { state: "none" });
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: WHEN }));
    assert.deepEqual(inspectInstanceLock(lockPath), { state: "alive", pid: process.pid });
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(child, "exit");
    assert.equal(typeof child.pid, "number");
    writeFileSync(lockPath, JSON.stringify({ pid: child.pid, startedAt: WHEN }));
    assert.deepEqual(inspectInstanceLock(lockPath), { state: "stale", pid: child.pid });
    assert.equal(existsSync(lockPath), true);
    writeFileSync(lockPath, "not-json");
    assert.deepEqual(inspectInstanceLock(lockPath), { state: "stale", pid: null });
    assert.equal(existsSync(lockPath), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readiness report keeps webhook delivery beside the poll selection", async () => {
  const session = new SdkEventsSession({
    getProtocolEra: () => "modern",
    getServerCapabilities: () => ({ extensions: { [EVENTS_EXTENSION]: {} } }),
    async request() {
      return {
        events: [
          { name: "thread.run_settled", delivery: ["poll", "webhook"] },
          { name: "thread.needs_input", delivery: ["poll"] },
          { name: "pr.watch_wake", delivery: ["poll"] },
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
  });
  const report = await session.readinessReport();
  assert.equal(report.selection.watch, "polling");
  assert.equal(webhookDeliveryOf(report.listed), "partial");
  assert.deepEqual(report.selection.pollTypes, [
    "thread.run_settled",
    "thread.needs_input",
    "pr.watch_wake",
  ]);
});

test("doctor offline json reports warns without secrets, cursors, or webhook urls", async () => {
  const dir = await tempDir("t3-wake-doctor-ok-");
  try {
    const config = baseConfig(dir);
    writeFileSync(config.oauthTokenPath, `{"access_token":"${TOKEN}"}\n`, { mode: 0o644 });
    const store = new Store(config.databasePath);
    store.notePoll(WHEN);
    store.saveCursor("thread.run_settled", CURSOR, WHEN);
    store.upsertRegistration(
      emptyRegistration({
        environmentId: ENV_ID,
        threadId: THREAD_ID,
        runId: null,
        projectId: PROJECT_ID,
        title: SECRET,
        link: WEBHOOK,
        registeredAt: WHEN,
      }),
    );
    store.close();
    const loose: string[] = [];
    const looseCode = await runDoctor({
      config,
      offline: true,
      ping: false,
      json: true,
      stdout: (chunk) => loose.push(chunk),
      sessionFactory: async () => {
        throw new Error("offline should not connect");
      },
    });
    assert.equal(looseCode, 0);
    const looseBody = JSON.parse(textOf(loose)) as {
      ok: boolean;
      exitCode: number;
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    assert.equal(looseBody.ok, true);
    assert.equal(looseBody.exitCode, 0);
    const token = looseBody.checks.find((check) => check.name === "oauth_token_file");
    assert.equal(token?.status, "warn");
    assert.match(token?.detail ?? "", /looser than 0600/);
    assertNoSecrets(textOf(loose));

    chmodSync(config.oauthTokenPath, 0o600);
    const out: string[] = [];
    const code = await runDoctor({
      config,
      offline: true,
      ping: false,
      json: false,
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    const printed = textOf(out);
    assert.match(printed, /config ok required settings are set/);
    assert.match(printed, /oauth_token_file ok mode 0600/);
    assert.match(printed, /instance_lock ok none/);
    assert.match(printed, /registrations=1 pending=0 sending=0 accepted=0 failed=0/);
    assert.match(printed, new RegExp(`lastPollAt=${WHEN}`));
    assert.match(printed, /auth=unknown/);
    assert.match(printed, /t3_mcp ok skipped \(offline\)/);
    assert.equal(printed.includes("{"), false);
    assertNoSecrets(printed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor warns on a stale lock, fails closed config, and keeps windows token mode advisory", async () => {
  const dir = await tempDir("t3-wake-doctor-warn-");
  try {
    const config = baseConfig(dir, {
      t3McpUrl: "http://evil.example/mcp",
      webhookUrl: "",
      webhookSecret: "",
      environmentId: SECRET,
    });
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(child, "exit");
    writeFileSync(
      `${config.databasePath}.lock`,
      JSON.stringify({ pid: child.pid, startedAt: WHEN }),
    );
    const out: string[] = [];
    const code = await runDoctor({
      config,
      offline: true,
      ping: false,
      json: true,
      platform: "win32",
      stdout: (chunk) => out.push(chunk),
    });
    writeFileSync(config.oauthTokenPath, "{}\n", { mode: 0o644 });
    const withToken: string[] = [];
    await runDoctor({
      config,
      offline: true,
      ping: false,
      json: true,
      platform: "win32",
      stdout: (chunk) => withToken.push(chunk),
    });
    assert.equal(code, 1);
    const body = JSON.parse(textOf(out)) as {
      exitCode: number;
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    assert.equal(body.exitCode, 1);
    const configCheck = body.checks.find((check) => check.name === "config");
    assert.equal(configCheck?.status, "fail");
    assert.match(configCheck?.detail ?? "", /T3_MCP_URL \(invalid\)/);
    assert.match(configCheck?.detail ?? "", /GROK_BOT_WEBHOOK_SECRET/);
    assert.equal(textOf(out).includes("evil.example"), false);
    assert.equal(textOf(out).includes(SECRET), false);
    const lock = body.checks.find((check) => check.name === "instance_lock");
    assert.equal(lock?.status, "warn");
    assert.match(lock?.detail ?? "", /stale pid=/);
    assert.equal(existsSync(`${config.databasePath}.lock`), true);
    const token = JSON.parse(textOf(withToken)) as {
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    const tokenCheck = token.checks.find((check) => check.name === "oauth_token_file");
    assert.equal(tokenCheck?.status, "ok");
    assert.equal(tokenCheck?.detail, "token file is present");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor fails the store when re-authorization is required and reports an alive lock", async () => {
  const dir = await tempDir("t3-wake-doctor-auth-");
  try {
    const config = baseConfig(dir);
    const store = new Store(config.databasePath);
    store.setAuthFailure(403, WHEN);
    store.close();
    writeFileSync(`${config.databasePath}.lock`, JSON.stringify({ pid: process.pid, startedAt: WHEN }));
    const out: string[] = [];
    const code = await runDoctor({
      config,
      offline: true,
      ping: false,
      json: true,
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 1);
    const body = JSON.parse(textOf(out)) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; detail: string }>;
    };
    assert.equal(body.ok, false);
    const storeCheck = body.checks.find((check) => check.name === "store");
    assert.equal(storeCheck?.status, "fail");
    assert.match(storeCheck?.detail ?? "", /auth=reauth_required/);
    assert.match(storeCheck?.detail ?? "", /http=403/);
    assert.match(storeCheck?.detail ?? "", /npm start -- auth/);
    const lock = body.checks.find((check) => check.name === "instance_lock");
    assert.equal(lock?.status, "ok");
    assert.equal(lock?.detail, `alive pid=${process.pid}`);
    assertNoSecrets(textOf(out));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor mcp probe reports webhook delivery and exit 2 on 401 or 403", async () => {
  const dir = await tempDir("t3-wake-doctor-mcp-");
  try {
    const config = baseConfig(dir);
    let closed = 0;
    const advertised = async (): Promise<DoctorSession> => ({
      async readiness() {
        return {
          listed: [
            { name: "thread.run_settled", delivery: ["poll", "webhook"] },
            { name: "thread.needs_input", delivery: ["poll", "webhook"] },
          ],
          selection: {
            pollTypes: ["thread.run_settled", "thread.needs_input"],
            watch: "absent",
            unknownNames: [],
          },
        };
      },
      async close() {
        closed += 1;
      },
    });
    const okOut: string[] = [];
    const okCode = await runDoctor({
      config,
      offline: false,
      ping: false,
      json: false,
      sessionFactory: advertised,
      stdout: (chunk) => okOut.push(chunk),
    });
    assert.equal(okCode, 0);
    assert.match(textOf(okOut), /pollTypes=thread.run_settled,thread.needs_input watch=absent webhookDelivery=advertised/);
    assert.equal(closed, 1);
    assertNoSecrets(textOf(okOut));

    const failedOut: string[] = [];
    const failed = await runDoctor({
      config,
      offline: false,
      ping: false,
      json: true,
      sessionFactory: async () => ({
        async readiness() {
          throw new ReauthRequiredError(403);
        },
        async close() {
          closed += 1;
        },
      }),
      stdout: (chunk) => failedOut.push(chunk),
    });
    assert.equal(failed, 2);
    assert.equal(closed, 2);
    const body = JSON.parse(textOf(failedOut)) as { ok: boolean; exitCode: number; checks: Array<{ name: string; detail: string }> };
    assert.equal(body.ok, false);
    assert.equal(body.exitCode, 2);
    const mcp = body.checks.find((check) => check.name === "t3_mcp");
    assert.match(mcp?.detail ?? "", /re-authorization is required/);
    assert.match(mcp?.detail ?? "", /npm start -- auth/);
    assertNoSecrets(textOf(failedOut));

    const scrubbed: string[] = [];
    const scrubCode = await runDoctor({
      config,
      offline: false,
      ping: false,
      json: false,
      sessionFactory: async () => {
        throw new Error(`connect failed ${WEBHOOK} ${SECRET}`);
      },
      stdout: (chunk) => scrubbed.push(chunk),
    });
    assert.equal(scrubCode, 1);
    assert.match(textOf(scrubbed), /t3_mcp fail/);
    assertNoSecrets(textOf(scrubbed));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor ping posts daemon.ping and fails closed without echoing the webhook", async () => {
  const dir = await tempDir("t3-wake-doctor-ping-");
  const now = 1_700_000_000_000;
  const clock = { now: () => now, sleep: async () => undefined };
  try {
    const config = baseConfig(dir);
    const posts: Array<{ url: string; body: unknown; key: string | null; auth: string | null }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      posts.push({
        url,
        body: JSON.parse(String(init?.body)),
        key: headers.get("idempotency-key"),
        auth: headers.get("authorization"),
      });
      return new Response("ok", { status: 202 });
    };
    const out: string[] = [];
    const code = await runDoctor({
      config,
      offline: true,
      ping: true,
      json: true,
      clock,
      fetchImpl,
      sessionFactory: async () => {
        throw new Error("offline");
      },
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, WEBHOOK);
    assert.equal(posts[0]?.key, `ping:${now}`);
    assert.equal(posts[0]?.auth, `Bearer ${SECRET}`);
    assert.deepEqual(posts[0]?.body, {
      schemaVersion: 1,
      source: "daemon",
      eventType: "daemon.ping",
      occurredAt: new Date(now).toISOString(),
      environmentId: ENV_ID,
      untrusted: true,
    });
    const body = JSON.parse(textOf(out)) as { checks: Array<{ name: string; status: string; detail: string }> };
    const ping = body.checks.find((check) => check.name === "webhook_ping");
    assert.equal(ping?.status, "ok");
    assert.equal(ping?.detail, "accepted");
    assertNoSecrets(textOf(out));

    const denied = await runDoctor({
      config,
      offline: true,
      ping: true,
      json: false,
      clock,
      fetchImpl: async () => new Response("no", { status: 500 }),
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(denied, 1);
    assert.match(textOf(out), /webhook_ping fail http 500/);
    assertNoSecrets(textOf(out));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor uses exit 2 when MCP reauth coincides with a failed ping", async () => {
  const dir = await tempDir("t3-wake-doctor-exit-");
  let pings = 0;
  try {
    const code = await runDoctor({
      config: baseConfig(dir),
      offline: false,
      ping: true,
      json: true,
      clock: { now: () => 10, sleep: async () => undefined },
      sessionFactory: async () => {
        throw new ReauthRequiredError(401);
      },
      fetchImpl: async () => {
        pings += 1;
        return new Response("no", { status: 500 });
      },
      stdout() {},
    });
    assert.equal(code, 2);
    assert.equal(pings, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor live MCP 401 exits 2 without printing the webhook secret", async () => {
  const dir = await tempDir("t3-wake-doctor-live-");
  const server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("doctor mock has no port");
  const out: string[] = [];
  try {
    const code = await Promise.race([
      runDoctor({
        config: baseConfig(dir, {
          t3McpUrl: `http://127.0.0.1:${address.port}/mcp`,
          mcpRequestTimeoutMs: 2_000,
        }),
        offline: false,
        ping: false,
        json: true,
        stdout: (chunk) => out.push(chunk),
      }),
      new Promise<number>((_resolve, reject) => {
        setTimeout(() => reject(new Error("doctor hung")), 8_000);
      }),
    ]);
    assert.equal(code, 2);
    const body = JSON.parse(textOf(out)) as { exitCode: number };
    assert.equal(body.exitCode, 2);
    assertNoSecrets(textOf(out));
  } finally {
    await new Promise<void>((resolvePromise, reject) => {
      server.close((error) => (error ? reject(error) : resolvePromise()));
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("service directories and rendered units keep secrets out of the unit", () => {
  assert.equal(
    defaultServiceDirectory("linux", { XDG_CONFIG_HOME: "/tmp/xdg", HOME: "/tmp/home" }),
    "/tmp/xdg/systemd/user",
  );
  assert.equal(
    defaultServiceDirectory("linux", { HOME: "/tmp/home" }),
    "/tmp/home/.config/systemd/user",
  );
  assert.equal(
    defaultServiceDirectory("darwin", { HOME: "/tmp/home" }),
    "/tmp/home/Library/LaunchAgents",
  );
  assert.throws(() => defaultServiceDirectory("linux", {}), /HOME or XDG_CONFIG_HOME/);
  const unit = renderService({
    platform: "linux",
    cwd: "/work/my dir",
    envFile: "/work/my dir/.env",
    nodePath: "/usr/bin/node",
    binPath: "/opt/app/bin/t3-mcp-events-wake.js",
    cliPath: "/opt/app/src/cli.ts",
  });
  assert.match(unit, /WorkingDirectory="\/work\/my dir"/);
  assert.match(unit, /EnvironmentFile="\/work\/my dir\/\.env"/);
  assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/app\/bin\/t3-mcp-events-wake\.js run/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /RestartPreventExitStatus=2/);
  assert.match(unit, /NoNewPrivileges=true/);
  assert.match(unit, /WantedBy=default\.target/);
  assert.equal(/^User=/m.test(unit), false);
  assert.equal(unit.includes(SECRET), false);
  const plist = renderService({
    platform: "darwin",
    cwd: "/Users/me",
    envFile: `/Users/me/a<b>"c.env`,
    nodePath: "node&co",
    binPath: "/opt/bin",
    cliPath: "/opt/src/cli.ts",
  });
  assert.match(plist, /<key>Label<\/key>/);
  assert.match(plist, /com\.t3-mcp-events-wake/);
  assert.match(plist, /<string>node&amp;co<\/string>/);
  assert.match(plist, /--env-file=\/Users\/me\/a&lt;b&gt;&quot;c\.env/);
  assert.match(plist, /--experimental-strip-types/);
  assert.match(plist, /<string>\/opt\/src\/cli\.ts<\/string>/);
  assert.match(plist, /<string>run<\/string>/);
  assert.match(plist, /exit status 2/);
  assert.match(plist, /<key>KeepAlive<\/key>\n {2}<dict>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\n {4}<false\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\n {2}<true\/>/);
  assert.match(plist, /<key>T3_WAKE_SUPERVISED<\/key>/);
  assert.match(plist, /<string>launchd<\/string>/);
  assert.match(plist, /launchd\.stdout\.log/);
  assert.match(plist, /ThrottleInterval/);
  assert.equal(plist.includes("GROK_BOT_WEBHOOK"), false);
  assert.equal(plist.includes("node&co"), false);
  assert.throws(
    () =>
      renderService({
        platform: "linux",
        cwd: "/tmp/a\nb",
        envFile: "/tmp/.env",
        nodePath: "node",
        binPath: "bin",
        cliPath: "cli",
      }),
    /CR or LF/,
  );
});

test("service install, dry-run, apply, and uninstall stay inside the requested directory", async () => {
  const dir = await tempDir("t3-wake-service-");
  const work = join(dir, "work");
  const unitDir = join(dir, "units");
  mkdirSync(work);
  const calls: string[][] = [];
  const runCommand: CommandRunner = async (file, args) => {
    calls.push([file, ...args]);
    return 0;
  };
  const spec = {
    platform: "linux" as const,
    cwd: resolve(work),
    envFile: resolve(work, ".env"),
    nodePath: "/usr/bin/node",
    binPath: "/opt/app/bin/t3-mcp-events-wake.js",
    cliPath: "/opt/app/src/cli.ts",
  };
  try {
    const dry: string[] = [];
    const dryCode = await runService({
      action: "install",
      cwd: work,
      env: { HOME: "/should/not/write", GROK_BOT_WEBHOOK_SECRET: SECRET },
      platform: "linux",
      dir: unitDir,
      dryRun: true,
      apply: true,
      ...specPaths(spec),
      runCommand,
      stdout: (chunk) => dry.push(chunk),
    });
    assert.equal(dryCode, 0);
    assert.equal(existsSync(join(unitDir, "t3-mcp-events-wake.service")), false);
    assert.equal(calls.length, 0);
    assert.match(textOf(dry), /dry-run/);
    assert.match(textOf(dry), /WantedBy=default\.target/);
    assert.match(textOf(dry), /systemctl --user enable --now t3-mcp-events-wake\.service/);
    assert.equal(textOf(dry).includes(SECRET), false);

    const installed: string[] = [];
    const installCode = await runService({
      action: "install",
      cwd: work,
      env: { GROK_BOT_WEBHOOK_SECRET: SECRET, GROK_BOT_WEBHOOK_URL: WEBHOOK },
      platform: "linux",
      dir: unitDir,
      ...specPaths(spec),
      runCommand,
      stdout: (chunk) => installed.push(chunk),
    });
    assert.equal(installCode, 0);
    assert.equal(calls.length, 0);
    const unitPath = join(unitDir, "t3-mcp-events-wake.service");
    const unit = await readFile(unitPath, "utf8");
    assert.equal(unit, renderService(spec));
    assert.equal(statSync(unitPath).mode & 0o777, 0o644);
    assert.equal(unit.includes(SECRET), false);
    assert.equal(unit.includes(WEBHOOK), false);
    assert.match(textOf(installed), /installed /);
    assert.equal(textOf(installed).includes(SECRET), false);

    calls.length = 0;
    const applied: string[] = [];
    const applyCode = await runService({
      action: "install",
      cwd: work,
      env: {},
      platform: "linux",
      dir: unitDir,
      apply: true,
      ...specPaths(spec),
      runCommand,
      stdout: (chunk) => applied.push(chunk),
    });
    assert.equal(applyCode, 0);
    assert.deepEqual(calls, [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "t3-mcp-events-wake.service"],
    ]);
    assert.equal(textOf(applied).includes(SECRET), false);

    const failing: string[] = [];
    const failCode = await runService({
      action: "install",
      cwd: work,
      env: {},
      platform: "darwin",
      dir: unitDir,
      apply: true,
      uid: 501,
      nodePath: "node&co",
      binPath: "/opt/bin",
      cliPath: "/opt/src/cli.ts",
      runCommand: async () => 3,
      stdout: (chunk) => failing.push(chunk),
      stderr: (chunk) => failing.push(chunk),
    });
    assert.equal(failCode, 3);
    const plistPath = join(unitDir, "com.t3-mcp-events-wake.plist");
    const plist = await readFile(plistPath, "utf8");
    assert.match(plist, /--env-file=/);
    assert.match(plist, /--experimental-strip-types/);
    assert.match(plist, /node&amp;co/);
    assert.equal(plist.includes(SECRET), false);
    assert.match(textOf(failing), /command exited 3/);

    const removed: string[] = [];
    const removeCalls: string[][] = [];
    const removeCode = await runService({
      action: "uninstall",
      cwd: work,
      env: { GROK_BOT_WEBHOOK_SECRET: SECRET },
      platform: "linux",
      dir: unitDir,
      apply: true,
      runCommand: async (file, args) => {
        removeCalls.push([file, ...args]);
        return 0;
      },
      stdout: (chunk) => removed.push(chunk),
    });
    assert.equal(removeCode, 0);
    assert.equal(existsSync(unitPath), false);
    assert.deepEqual(removeCalls, [
      ["systemctl", "--user", "disable", "--now", "t3-mcp-events-wake.service"],
      ["systemctl", "--user", "daemon-reload"],
    ]);
    assert.match(textOf(removed), /removed /);
    assert.equal(textOf(removed).includes(SECRET), false);

    const removedPlist: string[] = [];
    const removedPlistCode = await runService({
      action: "uninstall",
      cwd: work,
      env: {},
      platform: "darwin",
      dir: unitDir,
      uid: 501,
      stdout: (chunk) => removedPlist.push(chunk),
      runCommand: async () => {
        throw new Error("should not run");
      },
    });
    assert.equal(removedPlistCode, 0);
    assert.match(textOf(removedPlist), /removed /);
    assert.match(textOf(removedPlist), /launchctl bootout gui\/501/);
    assert.equal(existsSync(plistPath), false);
    const absent: string[] = [];
    const absentCode = await runService({
      action: "uninstall",
      cwd: work,
      env: {},
      platform: "darwin",
      dir: unitDir,
      uid: 501,
      stdout: (chunk) => absent.push(chunk),
    });
    assert.equal(absentCode, 0);
    assert.match(textOf(absent), /absent /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function specPaths(spec: { nodePath: string; binPath: string; cliPath: string }): {
  nodePath: string;
  binPath: string;
  cliPath: string;
} {
  return { nodePath: spec.nodePath, binPath: spec.binPath, cliPath: spec.cliPath };
}

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += chunk.toString();
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err += chunk.toString();
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await run();
    return { code, out, err };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

test("cli help, init, doctor, and service stay quiet about secrets", { concurrency: false }, async () => {
  const dir = await tempDir("t3-wake-cli-");
  const unitDir = join(dir, "units");
  try {
    const help = await capture(() => main(["help"], {}, dir));
    assert.equal(help.code, 0);
    assert.match(help.out, /init                 Write a \.env/);
    assert.match(help.out, /doctor               Check config/);
    assert.match(help.out, /service              Print, install, or remove/);
    assert.match(help.out, /--skip-auth/);
    assert.match(help.out, /--offline/);
    assert.match(help.out, /--apply/);

    const init = await capture(() =>
      main(
        [
          "init",
          "--t3-mcp-url",
          "http://127.0.0.1:9/mcp",
          "--webhook-url",
          WEBHOOK,
          "--webhook-secret",
          SECRET,
          "--environment-id",
          ENV_ID,
          "--preset",
          "notify-only",
          "--out",
          join(dir, ".env"),
          "--skip-auth",
        ],
        { DATABASE_PATH: join(dir, "wake.sqlite") },
        dir,
      ),
    );
    assert.equal(init.code, 0);
    assert.match(init.out, /auth skipped/);
    assert.match(init.out, /notify-only routine/);
    assert.match(init.out, new RegExp(ENV_ID));
    assertNoSecrets(init.out);
    assertNoSecrets(init.err);
    assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
    assert.equal(parseEnv(await readFile(join(dir, ".env"), "utf8")).GROK_BOT_WEBHOOK_SECRET, SECRET);

    const doctor = await capture(() =>
      main(
        ["doctor", "--json", "--offline"],
        {
          T3_MCP_URL: MCP,
          GROK_BOT_WEBHOOK_URL: WEBHOOK,
          GROK_BOT_WEBHOOK_SECRET: SECRET,
          ENVIRONMENT_ID: ENV_ID,
          DATABASE_PATH: join(dir, "wake.sqlite"),
          OAUTH_TOKEN_PATH: join(dir, "oauth-tokens.json"),
        },
        dir,
      ),
    );
    assert.equal(doctor.code, 0);
    const body = JSON.parse(doctor.out) as { ok: boolean; checks: Array<{ name: string }> };
    assert.equal(body.ok, true);
    assert.deepEqual(
      body.checks.map((check) => check.name),
      ["config", "oauth_token_file", "instance_lock", "store", "t3_mcp"],
    );
    assertNoSecrets(doctor.out);
    assertNoSecrets(doctor.err);

    const printed = await capture(() =>
      main(
        ["service", "print", "--platform", "darwin", "--env-file", join(dir, ".env")],
        { GROK_BOT_WEBHOOK_SECRET: SECRET, GROK_BOT_WEBHOOK_URL: WEBHOOK },
        dir,
      ),
    );
    assert.equal(printed.code, 0);
    assert.match(printed.out, /--env-file=/);
    assert.match(printed.out, /--experimental-strip-types/);
    assert.match(printed.out, /KeepAlive/);
    assert.equal(printed.out.includes(SECRET), false);
    assert.equal(printed.out.includes(WEBHOOK), false);
    assert.equal(existsSync(join(dir, "com.t3-mcp-events-wake.plist")), false);

    const installed = await capture(() =>
      main(
        ["service", "install", "--platform", "linux", "--dir", unitDir, "--env-file", join(dir, ".env")],
        { GROK_BOT_WEBHOOK_SECRET: SECRET },
        dir,
      ),
    );
    assert.equal(installed.code, 0);
    const unit = await readFile(join(unitDir, "t3-mcp-events-wake.service"), "utf8");
    assert.match(unit, /RestartPreventExitStatus=2/);
    assert.match(unit, /NoNewPrivileges=true/);
    assert.match(unit, /WantedBy=default\.target/);
    assert.equal(unit.includes(SECRET), false);
    assert.equal(installed.out.includes(SECRET), false);
    assert.match(installed.out, /systemctl --user enable --now t3-mcp-events-wake\.service/);

    await assert.rejects(() => main(["service"], {}, dir), /service requires print, install, or uninstall/);
    await assert.rejects(() => main(["service", "install", "extra"], {}, dir), /service requires/);
    await assert.rejects(() => main(["service", "print", "--platform", "win32"], {}, dir), /unsupported platform win32/);
    await assert.rejects(() => main(["nope"], {}, dir), /unknown command nope/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
