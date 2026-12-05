import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.PROBE_ROOT && process.env.PROBE_ROOT.length > 0
  ? process.env.PROBE_ROOT
  : join(import.meta.dirname, "..", "..");

const PUBLIC = "https://wake.example";
const ADMIN = "admin-secret-value";
const PASSWORD = "correct-password";
const NOW = 1_700_000_000_000;

type Check = { name: string; ok: boolean; points: number; detail?: string };
const checks: Check[] = [];

function add(name: string, ok: boolean, points: number, detail?: string): void {
  checks.push({ name, ok, points: ok ? points : 0, ...(detail ? { detail } : {}) });
}

class NodeSqlStorage {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  exec(query: string, ...bindings: Array<string | number | null | bigint | Uint8Array | ArrayBuffer>) {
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

function config(overrides: Record<string, unknown> = {}) {
  return {
    t3McpUrl: "https://mcp.example/t3",
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: "11111111-1111-4111-8111-111111111111",
    webhookUrl: "",
    webhookSecret: "",
    webhookTargets: {},
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    whitelist: { environmentIds: [], threadIds: [], runIds: [] },
    workflowRunIds: [],
    includeSubagentChildren: false,
    pollIntervalMs: 3000,
    pollMaxEvents: 50,
    maxSendsPerHour: 60,
    webhookTimeoutMs: 15_000,
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    ingressMode: "auto" as const,
    subscriptionTtlMs: 3_600_000,
    outboxMaxAttempts: 5,
    reauthAlertEnabled: false,
    retentionDays: 30,
    enableMcpProxy: false,
    mcpProxySecret: "",
    mcpProxyDenyTools: [],
    ...overrides,
  };
}

function post(path: string, body: unknown): Request {
  return new Request(`${PUBLIC}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: PUBLIC },
    body: JSON.stringify(body),
  });
}

async function main(): Promise<void> {
  const workerHref = pathToFileURL(join(root, "src/cf/worker-core.ts")).href;
  const mod = await import(workerHref) as {
    WakeBridgeRuntime: new (options: {
      sql: NodeSqlStorage;
      config: ReturnType<typeof config>;
      fetchImpl: () => Promise<Response>;
      clock: { now: () => number; sleep: () => Promise<void> };
      sessionFactory: () => Promise<never>;
    }) => { fetch: (request: Request) => Promise<Response> };
  };

  const runtime = new mod.WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: config(),
    fetchImpl: async () => new Response("{}", { status: 200 }),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: async () => {
      throw new Error("session not used");
    },
  });

  const adminHeaders = { authorization: `Bearer ${ADMIN}` };
  const status = await runtime.fetch(new Request(`${PUBLIC}/admin/status`, { headers: adminHeaders }));
  const statusBody = await status.json() as { outboxLeaseMs?: unknown };
  const statusText = JSON.stringify(statusBody);
  add(
    "admin-status",
    status.status === 200 && statusBody.outboxLeaseMs === 300_000 && !statusText.includes(ADMIN),
    1,
    `status=${status.status} outboxLeaseMs=${String(statusBody.outboxLeaseMs)}`,
  );

  const state = await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: adminHeaders }));
  const stateBody = await state.json() as { outboxLeaseMs?: unknown };
  const stateText = JSON.stringify(stateBody);
  add(
    "setup-state",
    state.status === 200 && stateBody.outboxLeaseMs === 300_000 && !stateText.includes(ADMIN),
    1,
    `status=${state.status} outboxLeaseMs=${String(stateBody.outboxLeaseMs)}`,
  );

  const bareStatus = await runtime.fetch(new Request(`${PUBLIC}/admin/status`));
  const bareState = await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`));
  const bareStatusText = await bareStatus.text();
  const bareStateText = await bareState.text();
  const hygiene = bareStatus.status === 401
    && bareState.status === 401
    && !bareStatusText.includes("outboxLeaseMs")
    && !bareStateText.includes("outboxLeaseMs")
    && !bareStatusText.includes(ADMIN)
    && !bareStateText.includes(ADMIN)
    && !bareStatusText.includes(PASSWORD)
    && !bareStateText.includes(PASSWORD);
  add("unauthorized", hygiene, 1, `status=${bareStatus.status}/${bareState.status}`);

  const proxyOff = await runtime.fetch(new Request(`${PUBLIC}/mcp`, { method: "POST", headers: adminHeaders }));
  const proxyOnRuntime = new mod.WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: config({ enableMcpProxy: true }),
    fetchImpl: async () => new Response("{}", { status: 200 }),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: async () => {
      throw new Error("session not used");
    },
  });
  const proxyOn = await proxyOnRuntime.fetch(new Request(`${PUBLIC}/mcp`, { method: "POST", headers: adminHeaders }));
  add(
    "mcp",
    proxyOff.status === 404 && proxyOn.status === 401,
    1,
    `off=${proxyOff.status} on=${proxyOn.status}`,
  );

  const lock = new mod.WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: config(),
    fetchImpl: async () => new Response("{}", { status: 200 }),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: async () => {
      throw new Error("session not used");
    },
  });
  const wrongs: number[] = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await lock.fetch(post("/setup/api/login", { secret: "not-the-password" }));
    wrongs.push(response.status);
  }
  const during = await lock.fetch(post("/setup/api/login", { secret: PASSWORD }));
  const admin = await lock.fetch(post("/setup/api/login", { secret: ADMIN }));
  const lockOk = wrongs.slice(0, 4).every((status) => status === 401)
    && wrongs[4] === 429
    && during.status === 429
    && admin.status === 200;
  add("lockout", lockOk, 1, `wrongs=${wrongs.join(",")} during=${during.status} admin=${admin.status}`);

  const points = checks.reduce((sum, check) => sum + check.points, 0);
  console.log(JSON.stringify({ task: 2, points, max: 5, checks }, null, 2));
}

await main();
