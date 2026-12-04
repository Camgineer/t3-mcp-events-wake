import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const root = process.env.PROBE_ROOT && process.env.PROBE_ROOT.length > 0
  ? process.env.PROBE_ROOT
  : join(import.meta.dirname, "..", "..");

type Check = { name: string; ok: boolean; points: number; detail?: string };

const checks: Check[] = [];

function add(name: string, ok: boolean, points: number, detail?: string): void {
  checks.push({ name, ok, points: ok ? points : 0, ...(detail ? { detail } : {}) });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function wake(id: string) {
  return {
    dedupKey: `input:thread:${id}`,
    body: {
      schemaVersion: 1 as const,
      source: "events" as const,
      eventType: "thread.needs_input" as const,
      eventId: id,
      occurredAt: "2026-06-01T00:00:00.000Z",
      environmentId: "env",
      projectId: null,
      threadId: "thread",
      runId: null,
      requestId: id,
      outcome: null,
      kind: "user_input" as const,
      untrusted: true as const,
      notice: { class: "user_question" as const, requestId: id },
    },
  };
}

type Claimer = {
  acceptWake(wake: ReturnType<typeof wake>, at: string): boolean;
  claimPendingOutbox(limit: number, nowIso: string, leaseMs?: number): unknown[];
  close?: () => void;
};

async function leaseOk(open: () => Promise<Claimer> | Claimer): Promise<string | undefined> {
  const t0 = Date.parse("2026-06-01T00:00:00.000Z");
  const scenarios: Array<{ name: string; lease?: number; early: number; on: number }> = [
    { name: "default", early: 299_000, on: 300_000 },
    { name: "explicit", lease: 1000, early: 999, on: 1000 },
    { name: "zero", lease: 0, early: 299_000, on: 300_000 },
    { name: "negative", lease: -1, early: 299_000, on: 300_000 },
  ];
  for (const scenario of scenarios) {
    const store = await open();
    try {
      if (!store.acceptWake(wake(`${scenario.name}-${Math.random()}`), iso(t0))) return `${scenario.name}: accept failed`;
      const first = store.claimPendingOutbox(10, iso(t0));
      if (first.length !== 1) return `${scenario.name}: initial claim ${first.length}`;
      const early = store.claimPendingOutbox(10, iso(t0 + scenario.early), scenario.lease);
      if (early.length !== 0) return `${scenario.name}: reclaimed inside the lease`;
      const boundary = store.claimPendingOutbox(10, iso(t0 + scenario.on), scenario.lease);
      if (boundary.length !== 1) return `${scenario.name}: missed the lease boundary`;
    } finally {
      store.close?.();
    }
  }
  return undefined;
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

async function main(): Promise<void> {
  const domainHref = pathToFileURL(join(root, "src/domain.ts")).href;
  const loopHref = pathToFileURL(join(root, "src/loop.ts")).href;
  const storeHref = pathToFileURL(join(root, "src/store.ts")).href;
  const sqlHref = pathToFileURL(join(root, "src/cf/sql-store.ts")).href;

  let domain: { OUTBOX_LEASE_MS?: unknown };
  try {
    domain = await import(domainHref);
  } catch (error) {
    domain = {};
    add("export", false, 1, error instanceof Error ? error.message : String(error));
  }
  if (!checks.some((check) => check.name === "export")) {
    add("export", domain.OUTBOX_LEASE_MS === 300_000, 1, `value=${String(domain.OUTBOX_LEASE_MS)}`);
  }

  const files = ["src/store.ts", "src/cf/sql-store.ts", "src/loop.ts"];
  const literal = /(?<![0-9])300_?000(?![0-9])/;
  const problems: string[] = [];
  for (const file of files) {
    let text = "";
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!text.includes("OUTBOX_LEASE_MS")) problems.push(`${file}: missing OUTBOX_LEASE_MS`);
    if (literal.test(text)) problems.push(`${file}: still contains 300000`);
  }
  let loop = "";
  try {
    loop = readFileSync(join(root, "src/loop.ts"), "utf8");
  } catch {
    loop = "";
  }
  if (!/claimPendingOutbox\([\s\S]{0,240}OUTBOX_LEASE_MS/.test(loop)) {
    problems.push("src/loop.ts drain does not pass OUTBOX_LEASE_MS");
  }
  add("shared-constant", problems.length === 0, 1, problems.join("; "));

  try {
    const storeMod = await import(storeHref) as { Store: new (path: string) => Claimer };
    const dirs: string[] = [];
    const failure = await leaseOk(async () => {
      const dir = await mkdtemp(join(tmpdir(), "probe-lease-"));
      dirs.push(dir);
      return new storeMod.Store(join(dir, "wake.sqlite"));
    });
    add("node-lease", failure === undefined, 1, failure);
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  } catch (error) {
    add("node-lease", false, 1, error instanceof Error ? error.message : String(error));
  }

  try {
    const sqlMod = await import(sqlHref) as { SqlStore: new (sql: NodeSqlStorage) => Claimer };
    const failure = await leaseOk(() => new sqlMod.SqlStore(new NodeSqlStorage(new DatabaseSync(":memory:"))));
    add("sql-lease", failure === undefined, 1, failure);
  } catch (error) {
    add("sql-lease", false, 1, error instanceof Error ? error.message : String(error));
  }

  try {
    const loopMod = await import(loopHref) as {
      createWakeCooldown: (ttlMs?: number, maxEntries?: number) => {
        add(key: string, now: number): void;
        has(key: string, now: number): boolean;
        size?: (now: number) => number;
      };
    };
    const cool = loopMod.createWakeCooldown(1000, 2);
    cool.add("a", 0);
    cool.add("b", 0);
    cool.add("c", 0);
    const size = cool.size;
    if (typeof size !== "function") {
      add("cooldown-size", false, 1, "size is missing");
    } else {
      const atZero = size.call(cool, 0);
      const hasA = cool.has("a", 0);
      const atExpiry = size.call(cool, 1000);
      const ok = atZero === 2 && hasA === false && atExpiry === 0;
      add("cooldown-size", ok, 1, `size(0)=${atZero} has(a)=${hasA} size(1000)=${atExpiry}`);
    }
  } catch (error) {
    add("cooldown-size", false, 1, error instanceof Error ? error.message : String(error));
  }

  const points = checks.reduce((sum, check) => sum + check.points, 0);
  console.log(JSON.stringify({ task: 1, points, max: 5, checks }, null, 2));
}

await main();
