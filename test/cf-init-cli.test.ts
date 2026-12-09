import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import type { CfConfig } from "../src/cf/config.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { WakeBridgeRuntime } from "../src/cf/worker-core.ts";
import {
  deriveWorkerName,
  isValidWorkerName,
  renderWranglerToml,
  runCfInit,
  WRANGLER_VERSION,
  type WranglerExec,
} from "../src/cf-init.ts";
import { main, parse } from "../src/cli.ts";
import type { Clock } from "../src/clock.ts";
import { runInit } from "../src/init.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000010";
const OTHER_ENV = "00000000-0000-4000-8000-000000000099";
const SECRET = "fixture-bearer-secret-9f3c";
const WEBHOOK = "https://hooks.example.invalid/routine-secret-path";
const MCP = "https://mcp.example.invalid/t3";
const PUBLIC_BASE = "https://wake.example.invalid";
const ADMIN = "admin-secret-do-not-leak";
const WEBHOOK_SECRET = "webhook-secret-do-not-leak";
const WEBHOOK_URL = "https://hook.example/do-not-leak-url";
const NAMED_URL = "https://hook.example/named-do-not-leak";
const NAMED_SECRET = "named-webhook-secret-do-not-leak";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const AUTH_URL = "https://auth.example.invalid/authorize?request=click-once";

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

function cfFlags(extra?: Record<string, string | true>): Map<string, string | true> {
  return flags({
    "t3-mcp-url": MCP,
    "public-base-url": `${PUBLIC_BASE}/`,
    "environment-id": ENV_ID,
    ...extra,
  });
}

function textOf(chunks: string[]): string {
  return chunks.join("");
}

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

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

function fixedClock(): Clock {
  return { now: () => NOW, sleep: async () => undefined };
}

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: MCP,
    publicBaseUrl: PUBLIC_BASE,
    adminSecret: ADMIN,
    environmentId: ENV_ID,
    webhookUrl: WEBHOOK_URL,
    webhookSecret: WEBHOOK_SECRET,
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
    enableMcpProxy: false,
    mcpProxySecret: "",
    mcpProxyDenyTools: [],
    ...overrides,
  };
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

function bridge(options: {
  config?: Partial<CfConfig>;
  fetchImpl?: FetchLike;
  lines?: string[];
}): { runtime: WakeBridgeRuntime; lines: string[] } {
  const lines = options.lines ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: options.fetchImpl ?? (async () => new Response("{}", { status: 200 })),
    clock: fixedClock(),
    sessionFactory: async () => {
      throw new Error("ping must not open a session");
    },
    log: { log: (line) => lines.push(line) },
  });
  return { runtime, lines };
}

function pingRequest(token: string | undefined, body?: string): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
  return new Request(`${PUBLIC_BASE}/admin/ping`, {
    method: "POST",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

function assertNoLeak(text: string, extra: readonly string[] = []): void {
  for (const secret of [ADMIN, WEBHOOK_SECRET, WEBHOOK_URL, NAMED_SECRET, NAMED_URL, SECRET, WEBHOOK, ...extra]) {
    assert.equal(text.includes(secret), false, secret);
  }
}

function tomlInput(overrides: Partial<Parameters<typeof renderWranglerToml>[0]> = {}) {
  return {
    workerName: "t3-mcp-events-wake",
    t3McpUrl: MCP,
    publicBaseUrl: PUBLIC_BASE,
    environmentId: ENV_ID,
    enableMcpProxy: false,
    denyTools: "",
    ...overrides,
  };
}

test("init skips optional prompts when every required flag is set on a TTY", async () => {
  const dir = await tempDir("t3-wake-v05-init-tty-");
  const out: string[] = [];
  let prompted = 0;
  try {
    const code = await runInit({
      flags: initFlags({ out: join(dir, ".env") }),
      cwd: dir,
      env: { DATABASE_PATH: join(dir, "wake.sqlite") },
      interactive: true,
      prompt: async () => {
        prompted += 1;
        throw new Error("prompted");
      },
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    assert.equal(prompted, 0);
    const printed = textOf(out);
    assert.match(printed, /auth skipped/);
    assert.match(printed, /preset notify-only/);
    assert.match(printed, /notify-only routine/);
    const parsed = parseEnv(await readFile(join(dir, ".env"), "utf8"));
    assert.equal(parsed.T3_MCP_URL, MCP);
    assert.equal(parsed.ENVIRONMENT_ID, ENV_ID);
    assert.equal(parsed.AUTO_ENROLL_ENVIRONMENT_IDS, undefined);
    assertNoLeak(printed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init --yes fails fast when a required flag is missing and does not prompt", async () => {
  const dir = await tempDir("t3-wake-v05-init-yes-");
  let prompted = 0;
  try {
    await assert.rejects(
      () =>
        runInit({
          flags: flags({ yes: true, "t3-mcp-url": MCP, out: join(dir, ".env") }),
          cwd: dir,
          env: {},
          interactive: true,
          prompt: async () => {
            prompted += 1;
            return "should-not-run";
          },
          stdout() {},
        }),
      /--webhook-url is required/,
    );
    assert.equal(prompted, 0);
    assert.equal(existsSync(join(dir, ".env")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init still prompts for optional fields when a required flag is missing", async () => {
  const dir = await tempDir("t3-wake-v05-init-partial-");
  const seen: string[] = [];
  const answers: Record<string, string> = {
    "Environment id: ": ENV_ID,
    "Auto-enroll title prefix (optional): ": "",
    "Auto-enroll project id (optional): ": "",
    "Preset [notify-only]: ": "",
  };
  try {
    const code = await runInit({
      flags: flags({
        "t3-mcp-url": MCP,
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        "skip-auth": true,
        out: join(dir, ".env"),
      }),
      cwd: dir,
      env: { DATABASE_PATH: join(dir, "wake.sqlite") },
      interactive: true,
      prompt: async (question) => {
        seen.push(question);
        const answer = answers[question];
        if (answer === undefined) throw new Error(`unexpected question ${question}`);
        return answer;
      },
      stdout() {},
    });
    assert.equal(code, 0);
    assert.deepEqual(seen, [
      "Environment id: ",
      "Auto-enroll title prefix (optional): ",
      "Auto-enroll project id (optional): ",
      "Preset [notify-only]: ",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("init --auto-enroll-all and --auto-enroll-environment-id write AUTO_ENROLL_ENVIRONMENT_IDS", async () => {
  const dir = await tempDir("t3-wake-v05-init-enroll-");
  try {
    const allPath = join(dir, "all.env");
    const all = await runInit({
      flags: initFlags({ "auto-enroll-all": true, out: allPath }),
      cwd: dir,
      env: { DATABASE_PATH: join(dir, "wake.sqlite") },
      interactive: true,
      prompt: async () => {
        throw new Error("prompted");
      },
      stdout() {},
    });
    assert.equal(all, 0);
    assert.equal(parseEnv(await readFile(allPath, "utf8")).AUTO_ENROLL_ENVIRONMENT_IDS, ENV_ID);

    const picked = join(dir, "picked.env");
    const code = await runInit({
      flags: initFlags({
        "auto-enroll-all": true,
        "auto-enroll-environment-id": OTHER_ENV,
        out: picked,
      }),
      cwd: dir,
      env: { DATABASE_PATH: join(dir, "wake.sqlite") },
      stdout() {},
    });
    assert.equal(code, 0);
    assert.equal(parseEnv(await readFile(picked, "utf8")).AUTO_ENROLL_ENVIRONMENT_IDS, OTHER_ENV);

    await assert.rejects(
      () =>
        runInit({
          flags: initFlags({ "auto-enroll-environment-id": "not-a-uuid", out: join(dir, "bad.env") }),
          cwd: dir,
          env: {},
          stdout() {},
        }),
      /AUTO_ENROLL_ENVIRONMENT_IDS must be a UUID/,
    );
    assert.equal(existsSync(join(dir, "bad.env")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /admin/ping authorizes, validates, delivers, and leaks nothing", async () => {
  const lines: string[] = [];
  const hits: Hit[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    hits.push({
      url,
      method: init.method ?? "GET",
      headers: headerRecord(init.headers),
      body: typeof init.body === "string" ? init.body : "",
    });
    const leak = `${WEBHOOK_URL} ${WEBHOOK_SECRET} ${NAMED_URL} ${NAMED_SECRET} ${ADMIN}`;
    return new Response(leak, { status: 200, headers: { "content-type": "application/json" } });
  };
  const { runtime } = bridge({
    fetchImpl,
    lines,
    config: {
      webhookTargets: { alerts: { url: NAMED_URL, secret: NAMED_SECRET } },
    },
  });

  const missing = await runtime.fetch(pingRequest(undefined, "{}"));
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: "unauthorized" });

  const wrong = await runtime.fetch(pingRequest("wrong-secret", "{}"));
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "unauthorized" });

  const emptyAdmin = bridge({ config: { adminSecret: "" } });
  const closed = await emptyAdmin.runtime.fetch(pingRequest(ADMIN, "{}"));
  assert.equal(closed.status, 401);

  const invalid = await runtime.fetch(pingRequest(ADMIN, "{"));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid json" });

  const badTarget = await runtime.fetch(pingRequest(ADMIN, JSON.stringify({ target: 5 })));
  assert.equal(badTarget.status, 400);
  assert.deepEqual(await badTarget.json(), { error: "target must be a string" });

  const emptyTarget = await runtime.fetch(pingRequest(ADMIN, JSON.stringify({ target: "" })));
  assert.equal(emptyTarget.status, 400);
  assert.deepEqual(await emptyTarget.json(), { error: "target must be a string" });

  const unresolved = await runtime.fetch(pingRequest(ADMIN, JSON.stringify({ target: "missing" })));
  assert.equal(unresolved.status, 400);
  assert.deepEqual(await unresolved.json(), { error: "webhook target unresolved", target: "missing" });

  const unresolvedDefault = bridge({ config: { webhookUrl: "", webhookSecret: "" } });
  const noDefault = await unresolvedDefault.runtime.fetch(pingRequest(ADMIN, "{}"));
  assert.equal(noDefault.status, 400);
  assert.deepEqual(await noDefault.json(), { error: "webhook target unresolved", target: "default" });

  hits.length = 0;
  const accepted = await runtime.fetch(pingRequest(ADMIN));
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true, target: "default", outcome: "accepted" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, WEBHOOK_URL);
  assert.equal(hits[0]?.method, "POST");
  assert.equal(hits[0]?.headers.authorization, `Bearer ${WEBHOOK_SECRET}`);
  assert.equal(hits[0]?.headers["idempotency-key"], `ping:${NOW}`);
  assert.deepEqual(JSON.parse(hits[0]?.body ?? ""), {
    schemaVersion: 1,
    source: "daemon",
    eventType: "daemon.ping",
    occurredAt: WHEN,
    environmentId: ENV_ID,
    untrusted: true,
  });

  const named = await runtime.fetch(pingRequest(ADMIN, JSON.stringify({ target: "alerts" })));
  assert.equal(named.status, 200);
  assert.deepEqual(await named.json(), { ok: true, target: "alerts", outcome: "accepted" });
  assert.equal(hits[1]?.url, NAMED_URL);
  assert.equal(hits[1]?.headers.authorization, `Bearer ${NAMED_SECRET}`);

  const nullTarget = await runtime.fetch(pingRequest(ADMIN, JSON.stringify({ target: null })));
  assert.equal(nullTarget.status, 200);
  assert.deepEqual(await nullTarget.json(), { ok: true, target: "default", outcome: "accepted" });
  assert.equal(hits[2]?.url, WEBHOOK_URL);

  const failing = bridge({
    lines,
    fetchImpl: async (url, init) => {
      hits.push({
        url,
        method: init.method ?? "GET",
        headers: headerRecord(init.headers),
        body: typeof init.body === "string" ? init.body : "",
      });
      return new Response(`${WEBHOOK_SECRET} ${WEBHOOK_URL}`, { status: 400 });
    },
  });
  const before = hits.length;
  const failed = await failing.runtime.fetch(pingRequest(ADMIN, "{}"));
  assert.equal(failed.status, 502);
  const failedText = await failed.text();
  assert.deepEqual(JSON.parse(failedText), { ok: false, target: "default", outcome: "failed" });
  assert.equal(hits.length, before + 1);
  assertNoLeak(`${failedText}\n${lines.join("\n")}`);
});

test("renderWranglerToml is valid, escaped, and free of secrets", () => {
  const rendered = renderWranglerToml({
    ...tomlInput({ autoEnrollEnvironmentId: ENV_ID, enableMcpProxy: true, denyTools: 'say "no"' }),
    t3McpUrl: String.raw`https://mcp.example.invalid/a"b\c`,
  });
  assert.match(rendered, /^name = "t3-mcp-events-wake"\n/);
  assert.match(rendered, /main = "src\/cf\/index\.ts"/);
  assert.match(rendered, /compatibility_date = "2026-01-15"/);
  assert.match(rendered, /compatibility_flags = \["nodejs_compat"\]/);
  assert.match(rendered, /^workers_dev = true$/m);
  assert.match(rendered, /^preview_urls = false$/m);
  assert.match(rendered, /name = "WAKE_BRIDGE"/);
  assert.match(rendered, /class_name = "WakeBridgeDO"/);
  assert.match(rendered, /tag = "v1"/);
  assert.match(rendered, /new_sqlite_classes = \["WakeBridgeDO"\]/);
  assert.match(rendered, /crons = \["\*\/10 \* \* \* \*"\]/);
  assert.match(rendered, /\[vars\]/);
  assert.equal(rendered.includes(String.raw`T3_MCP_URL = "https://mcp.example.invalid/a\"b\\c"`), true);
  assert.equal(rendered.includes(String.raw`MCP_PROXY_DENY_TOOLS = "say \"no\""`), true);
  assert.match(rendered, /ENABLE_MCP_PROXY = "true"/);
  assert.match(rendered, new RegExp(`AUTO_ENROLL_ENVIRONMENT_IDS = "${ENV_ID}"`));
  for (const banned of ["ADMIN_SECRET", "MCP_PROXY_SECRET", "GROK_BOT_WEBHOOK_URL", "GROK_BOT_WEBHOOK_SECRET"]) {
    assert.equal(rendered.includes(banned), false, banned);
  }
  assert.throws(() => renderWranglerToml(tomlInput({ t3McpUrl: "https://mcp.example.invalid/\n" })), /CR, LF, or NUL/);
  assert.throws(() => renderWranglerToml(tomlInput({ publicBaseUrl: "https://wake.example.invalid/\r" })), /CR, LF, or NUL/);
  assert.throws(() => renderWranglerToml(tomlInput({ denyTools: "bad\0tool" })), /CR, LF, or NUL/);
  assert.throws(() => renderWranglerToml(tomlInput({ workerName: "Bad_Name" })), /worker name/);

  const omitted = renderWranglerToml(tomlInput());
  assert.equal(omitted.includes("AUTO_ENROLL_ENVIRONMENT_IDS"), false);
  assert.match(omitted, /ENABLE_MCP_PROXY = "false"/);
  assert.match(omitted, /MCP_PROXY_DENY_TOOLS = ""/);
});

test("deriveWorkerName uses the workers.dev label and rejects invalid names", () => {
  assert.equal(deriveWorkerName("https://my-wake.account.workers.dev/path"), "my-wake");
  assert.equal(deriveWorkerName("https://my-wake.workers.dev/"), "my-wake");
  assert.equal(deriveWorkerName("https://wake.example.invalid"), "t3-mcp-events-wake");
  assert.equal(deriveWorkerName("https://Bad_Name.workers.dev"), "t3-mcp-events-wake");
  assert.equal(deriveWorkerName("https://-bad.workers.dev"), "t3-mcp-events-wake");
  assert.equal(deriveWorkerName("not a url"), "t3-mcp-events-wake");
  assert.equal(isValidWorkerName("a"), true);
  assert.equal(isValidWorkerName("A"), false);
  assert.equal(isValidWorkerName(""), false);
  assert.equal(isValidWorkerName("-a"), false);
  const sixtyThree = `a${"b".repeat(62)}`;
  assert.equal(sixtyThree.length, 63);
  assert.equal(isValidWorkerName(sixtyThree), true);
  assert.equal(isValidWorkerName(`${sixtyThree}c`), false);
});

test("cf-init skips optional prompts, enrolls by default, and prints wrangler login", async () => {
  const dir = await tempDir("t3-wake-v05-cf-init-");
  const out: string[] = [];
  let prompted = 0;
  const destination = join(dir, "wrangler.local.toml");
  try {
    const code = await runCfInit({
      flags: cfFlags({
        "public-base-url": "https://my-wake.account.workers.dev/",
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        out: destination,
      }),
      cwd: dir,
      interactive: true,
      prompt: async () => {
        prompted += 1;
        throw new Error("prompted");
      },
      execWrangler: async () => {
        throw new Error("should not deploy");
      },
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    assert.equal(prompted, 0);
    const toml = await readFile(destination, "utf8");
    assert.match(toml, /name = "my-wake"/);
    assert.match(toml, /PUBLIC_BASE_URL = "https:\/\/my-wake\.account\.workers\.dev"/);
    assert.match(toml, new RegExp(`AUTO_ENROLL_ENVIRONMENT_IDS = "${ENV_ID}"`));
    assert.match(toml, /ENABLE_MCP_PROXY = "false"/);
    assert.equal(toml.includes(SECRET), false);
    assert.equal(toml.includes(WEBHOOK), false);
    assert.equal(toml.includes("ADMIN_SECRET"), false);
    assert.equal(toml.includes("GROK_BOT_WEBHOOK_URL"), false);
    assert.equal(toml.includes("GROK_BOT_WEBHOOK_SECRET"), false);
    assert.equal(toml.includes("MCP_PROXY_SECRET"), false);
    assert.equal(statSync(destination).mode & 0o777, 0o600);
    const printed = textOf(out);
    const wrangler = WRANGLER_VERSION.replaceAll(".", "\\.");
    assert.match(printed, new RegExp(`npx wrangler@${wrangler} login`));
    assert.match(printed, /no API token/);
    assert.match(printed, new RegExp(`npx wrangler@${wrangler} deploy -c `));
    assert.match(printed, new RegExp(`npx wrangler@${wrangler} secret put ADMIN_SECRET`));
    assert.match(printed, new RegExp(`npx wrangler@${wrangler} secret put GROK_BOT_WEBHOOK_URL`));
    assert.match(printed, new RegExp(`npx wrangler@${wrangler} secret put GROK_BOT_WEBHOOK_SECRET`));
    assert.equal(printed.includes("MCP_PROXY_SECRET"), false);
    assert.match(printed, /\/admin\/ping/);
    assert.match(printed, /\/oauth\/start/);
    assert.equal(printed.includes(SECRET), false);
    assert.equal(printed.includes(WEBHOOK), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cf-init --yes fails fast, --no-auto-enroll omits enroll, and proxy flags are vars", async () => {
  const dir = await tempDir("t3-wake-v05-cf-flags-");
  let prompted = 0;
  try {
    await assert.rejects(
      () =>
        runCfInit({
          flags: flags({ yes: true, "t3-mcp-url": MCP }),
          cwd: dir,
          interactive: true,
          prompt: async () => {
            prompted += 1;
            return "";
          },
          stdout() {},
        }),
      /--public-base-url is required/,
    );
    assert.equal(prompted, 0);

    const destination = join(dir, "custom.toml");
    const out: string[] = [];
    const code = await runCfInit({
      flags: cfFlags({
        "no-auto-enroll": true,
        "enable-mcp-proxy": true,
        "deny-tools": "shell,write",
        "worker-name": "custom-worker",
        out: destination,
      }),
      cwd: dir,
      stdout: (chunk) => out.push(chunk),
    });
    assert.equal(code, 0);
    const toml = await readFile(destination, "utf8");
    assert.match(toml, /name = "custom-worker"/);
    assert.equal(toml.includes("AUTO_ENROLL_ENVIRONMENT_IDS"), false);
    assert.match(toml, /ENABLE_MCP_PROXY = "true"/);
    assert.match(toml, /MCP_PROXY_DENY_TOOLS = "shell,write"/);
    assert.match(textOf(out), new RegExp(`npx wrangler@${WRANGLER_VERSION.replaceAll(".", "\\.")} secret put MCP_PROXY_SECRET`));
    await assert.rejects(
      () =>
        runCfInit({
          flags: cfFlags({ "worker-name": "Bad_Name", out: join(dir, "bad.toml") }),
          cwd: dir,
          stdout() {},
        }),
      /worker name/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cf-init refuses to overwrite unless --force is set", async () => {
  const dir = await tempDir("t3-wake-v05-cf-force-");
  const destination = join(dir, "wrangler.local.toml");
  try {
    writeFileSync(destination, "keep\n");
    await assert.rejects(
      () => runCfInit({ flags: cfFlags({ out: destination }), cwd: dir, stdout() {} }),
      /refusing to overwrite/,
    );
    assert.equal(await readFile(destination, "utf8"), "keep\n");
    const code = await runCfInit({
      flags: cfFlags({ out: destination, force: true }),
      cwd: dir,
      stdout() {},
    });
    assert.equal(code, 0);
    const toml = await readFile(destination, "utf8");
    assert.match(toml, /name = "t3-mcp-events-wake"/);
    assert.equal(toml.includes("keep"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cf-init prompts for deploy webhooks but not optional fields when required flags are set", async () => {
  const dir = await tempDir("t3-wake-v05-cf-prompt-");
  const seen: string[] = [];
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const exec: WranglerExec = async (args, stdin) => {
    calls.push({ args: [...args], ...(stdin !== undefined ? { stdin } : {}) });
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const code = await runCfInit({
      flags: cfFlags({ deploy: true, out: join(dir, "wrangler.local.toml") }),
      cwd: dir,
      interactive: true,
      prompt: async (question) => {
        seen.push(question);
        if (question === "Webhook URL: ") return WEBHOOK;
        if (question === "Webhook secret: ") return SECRET;
        throw new Error(`unexpected question ${question}`);
      },
      execWrangler: exec,
      generateSecret: () => "e".repeat(64),
      fetchImpl: async (url) => {
        if (url.endsWith("/admin/ping")) {
          return new Response(JSON.stringify({ ok: true, target: "default", outcome: "accepted" }), { status: 200 });
        }
        return new Response(JSON.stringify({ authorizationUrl: AUTH_URL }), { status: 200 });
      },
      stdout() {},
    });
    assert.equal(code, 0);
    assert.deepEqual(seen, ["Webhook URL: ", "Webhook secret: "]);
    assert.equal(calls[0]?.args[0], "deploy");
    assert.equal(calls[0]?.stdin, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cf-init --deploy pipes secrets on stdin, writes .env.cf-local, and prints the OAuth URL", async () => {
  const dir = await tempDir("t3-wake-v05-cf-deploy-");
  const destination = join(dir, "wrangler.local.toml");
  const adminSecret = "a".repeat(64);
  const proxySecret = "b".repeat(64);
  const generated = [adminSecret, proxySecret];
  let generatedCount = 0;
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const fetches: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const exec: WranglerExec = async (args, stdin) => {
    const flat = args.join(" ");
    assert.equal(flat.includes(adminSecret), false);
    assert.equal(flat.includes(proxySecret), false);
    assert.equal(flat.includes(SECRET), false);
    assert.equal(flat.includes(WEBHOOK), false);
    calls.push({ args: [...args], ...(stdin !== undefined ? { stdin } : {}) });
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const code = await runCfInit({
      flags: cfFlags({
        deploy: true,
        yes: true,
        "enable-mcp-proxy": true,
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        out: destination,
      }),
      cwd: dir,
      interactive: true,
      prompt: async () => {
        throw new Error("prompted");
      },
      execWrangler: exec,
      generateSecret: () => {
        const next = generated[generatedCount];
        generatedCount += 1;
        if (!next) throw new Error("unexpected generate");
        return next;
      },
      fetchImpl: async (url, init) => {
        fetches.push({
          url,
          method: init.method ?? "GET",
          headers: headerRecord(init.headers),
          body: typeof init.body === "string" ? init.body : "",
        });
        if (url === `${PUBLIC_BASE}/admin/ping`) {
          return new Response(JSON.stringify({ ok: true, target: "default", outcome: "accepted" }), { status: 200 });
        }
        if (url === `${PUBLIC_BASE}/oauth/start`) {
          return new Response(JSON.stringify({ authorizationUrl: AUTH_URL }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    assert.equal(code, 0);
    assert.equal(generatedCount, 2);
    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ["deploy", "-c", destination],
        ["secret", "put", "ADMIN_SECRET", "-c", destination],
        ["secret", "put", "GROK_BOT_WEBHOOK_URL", "-c", destination],
        ["secret", "put", "GROK_BOT_WEBHOOK_SECRET", "-c", destination],
        ["secret", "put", "MCP_PROXY_SECRET", "-c", destination],
      ],
    );
    assert.equal(calls[0]?.stdin, undefined);
    assert.equal(calls[1]?.stdin, adminSecret);
    assert.equal(calls[2]?.stdin, WEBHOOK);
    assert.equal(calls[3]?.stdin, SECRET);
    assert.equal(calls[4]?.stdin, proxySecret);
    const secretsPath = join(dir, ".env.cf-local");
    assert.equal(statSync(secretsPath).mode & 0o777, 0o600);
    const stored = parseEnv(await readFile(secretsPath, "utf8"));
    assert.equal(stored.ADMIN_SECRET, adminSecret);
    assert.equal(stored.MCP_PROXY_SECRET, proxySecret);
    assert.equal(await readFile(secretsPath, "utf8").then((text) => text.includes(SECRET)), false);
    assert.equal(await readFile(secretsPath, "utf8").then((text) => text.includes(WEBHOOK)), false);
    assert.equal(fetches[0]?.method, "POST");
    assert.equal(fetches[0]?.headers.authorization, `Bearer ${adminSecret}`);
    assert.equal(fetches[0]?.body, "{}");
    assert.equal(fetches[1]?.method, "GET");
    assert.equal(fetches[1]?.headers.authorization, `Bearer ${adminSecret}`);
    assert.equal(fetches[1]?.headers.accept, "application/json");
    const printed = textOf(out);
    assert.match(printed, /wrote .+ \(mode 0600\)/);
    assert.match(printed, /ping outcome=accepted target=default/);
    assert.match(printed, new RegExp(AUTH_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assertNoLeak(printed, [adminSecret, proxySecret]);
    assertNoLeak(textOf(err), [adminSecret, proxySecret]);
    const toml = await readFile(destination, "utf8");
    assert.equal(toml.includes(adminSecret), false);
    assert.equal(toml.includes(proxySecret), false);
    assert.equal(toml.includes(SECRET), false);
    assert.equal(toml.includes(WEBHOOK), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cf-init --deploy scrubs secrets from wrangler failures", async () => {
  const dir = await tempDir("t3-wake-v05-cf-scrub-");
  const adminSecret = "c".repeat(64);
  const out: string[] = [];
  const err: string[] = [];
  try {
    const failed = await runCfInit({
      flags: cfFlags({
        deploy: true,
        yes: true,
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        out: join(dir, "wrangler.local.toml"),
      }),
      cwd: dir,
      generateSecret: () => adminSecret,
      execWrangler: async () => ({
        code: 1,
        stdout: `stdout ${SECRET}`,
        stderr: `stderr ${WEBHOOK} ${adminSecret}`,
      }),
      fetchImpl: async () => {
        throw new Error("fetch should not run");
      },
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    assert.equal(failed, 1);
    const thrown = await runCfInit({
      flags: cfFlags({
        deploy: true,
        yes: true,
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        force: true,
        out: join(dir, "wrangler.local.toml"),
      }),
      cwd: dir,
      generateSecret: () => adminSecret,
      execWrangler: async () => {
        throw new Error(`spawn failed ${SECRET} ${WEBHOOK} ${adminSecret}`);
      },
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    assert.equal(thrown, 1);
    const printed = `${textOf(out)}\n${textOf(err)}`;
    assert.match(textOf(err), /\[redacted\]/);
    assertNoLeak(printed, [adminSecret]);
    assert.equal(existsSync(join(dir, ".env.cf-local")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cf-init --deploy --yes requires the webhook flags before it deploys", async () => {
  const dir = await tempDir("t3-wake-v05-cf-deploy-yes-");
  let called = 0;
  try {
    await assert.rejects(
      () =>
        runCfInit({
          flags: cfFlags({ deploy: true, yes: true, out: join(dir, "wrangler.local.toml") }),
          cwd: dir,
          interactive: true,
          prompt: async () => {
            throw new Error("prompted");
          },
          execWrangler: async () => {
            called += 1;
            return { code: 0, stdout: "", stderr: "" };
          },
          stdout() {},
        }),
      /--webhook-url is required/,
    );
    assert.equal(called, 0);
    assert.equal(existsSync(join(dir, "wrangler.local.toml")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("-y aliases --yes and cf-init is a command", () => {
  const parsed = parse(["cf-init", "--force", "-y", "--t3-mcp-url", MCP]);
  assert.equal(parsed.command, "cf-init");
  assert.equal(parsed.flags.get("yes"), true);
  assert.equal(parsed.flags.get("force"), true);
  assert.equal(parsed.flags.get("t3-mcp-url"), MCP);
  const long = parse(["cf-init", "--yes"]);
  assert.equal(long.flags.get("yes"), true);
});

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

test("cli help and cf-init -y dispatch without printing secrets", { concurrency: false }, async () => {
  const dir = await tempDir("t3-wake-v05-cli-");
  try {
    const help = await capture(() => main(["help"], {}, dir));
    assert.equal(help.code, 0);
    assert.match(help.out, /cf-init              Write wrangler\.local\.toml/);
    assert.match(help.out, /--no-auto-enroll/);
    assert.match(help.out, /-y is the short form/);
    assert.match(help.out, /init                 Write a \.env/);

    const destination = join(dir, "custom.toml");
    const ran = await capture(() =>
      main(
        [
          "cf-init",
          "--t3-mcp-url",
          MCP,
          "--public-base-url",
          "https://bridge.example.workers.dev",
          "--environment-id",
          ENV_ID,
          "--enable-mcp-proxy",
          "--deny-tools",
          "shell,write",
          "--no-auto-enroll",
          "--out",
          destination,
          "-y",
        ],
        {},
        dir,
      ),
    );
    assert.equal(ran.code, 0);
    const toml = await readFile(destination, "utf8");
    assert.match(toml, /name = "bridge"/);
    assert.match(toml, /ENABLE_MCP_PROXY = "true"/);
    assert.match(toml, /MCP_PROXY_DENY_TOOLS = "shell,write"/);
    assert.equal(toml.includes("AUTO_ENROLL_ENVIRONMENT_IDS"), false);
    assert.match(ran.out, new RegExp(`npx wrangler@${WRANGLER_VERSION.replaceAll(".", "\\.")} login`));
    assert.match(ran.out, /MCP_PROXY_SECRET/);
    assert.equal(ran.out.includes(SECRET), false);
    assert.equal(ran.err.includes(SECRET), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gitignore keeps local wrangler config and .env.cf-local ignored", async () => {
  const text = await readFile(fileURLToPath(new URL("../.gitignore", import.meta.url)), "utf8");
  assert.match(text, /^wrangler\.local\.toml$/m);
  assert.match(text, /^\*\.local\.toml$/m);
  assert.match(text, /^\.env\.\*$/m);
});

test("cloudflare and shared runtime sources do not import node builtins", async () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const files = [
    ...(await readdir(join(root, "cf"))).map((name) => join(root, "cf", name)),
    join(root, "standard-webhooks.ts"),
    join(root, "subscribe.ts"),
    join(root, "registration-state.ts"),
  ];
  for (const path of files) {
    if (!path.endsWith(".ts")) continue;
    const text = await readFile(path, "utf8");
    assert.equal(/\bfrom\s+["']node:/.test(text), false, path);
    assert.equal(/\brequire\(["']node:/.test(text), false, path);
  }
});

test("cf-init --deploy still prints OAuth URL if ping throws, and init ignores --auto-enroll-all=false", async () => {
  const dir = await tempDir("t3-wake-v05-audit-");
  const out: string[] = [];
  const err: string[] = [];
  const adminSecret = "f".repeat(64);
  try {
    const code = await runCfInit({
      flags: cfFlags({
        deploy: true,
        yes: true,
        "webhook-url": WEBHOOK,
        "webhook-secret": SECRET,
        out: join(dir, "wrangler.local.toml"),
      }),
      cwd: dir,
      generateSecret: () => adminSecret,
      execWrangler: async () => ({ code: 0, stdout: "", stderr: "" }),
      fetchImpl: async (url) => {
        if (url === `${PUBLIC_BASE}/admin/ping`) throw new Error("transient edge error");
        if (url === `${PUBLIC_BASE}/oauth/start`) {
          return new Response(JSON.stringify({ authorizationUrl: AUTH_URL }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
      stdout: (chunk) => out.push(chunk),
      stderr: (chunk) => err.push(chunk),
    });
    assert.equal(code, 1);
    const printed = textOf(out);
    assert.match(printed, /ping outcome=failed target=default/);
    assert.match(printed, new RegExp(AUTH_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assertNoLeak(printed, [adminSecret]);
    assertNoLeak(textOf(err), [adminSecret]);

    const envPath = join(dir, ".env");
    const initCode = await runInit({
      flags: initFlags({ "auto-enroll-all": "false", out: envPath }),
      env: {},
      cwd: dir,
      interactive: true,
      prompt: async () => {
        throw new Error("should not prompt");
      },
      stdout() {},
    });
    assert.equal(initCode, 0);
    const parsed = parseEnv(await readFile(envPath, "utf8"));
    assert.equal(parsed.AUTO_ENROLL_ENVIRONMENT_IDS, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
