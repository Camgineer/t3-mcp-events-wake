import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { SqlStore } from "../src/cf/sql-store.ts";

class NodeSqlStorage implements CfSqlStorage {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  exec(query: string, ...bindings: SqlValue[]): CfSqlCursor {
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

test("a send_log table from an older release is migrated before its target index is created", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE send_log (id INTEGER PRIMARY KEY, sent_at INTEGER NOT NULL)");
  db.prepare("INSERT INTO send_log (sent_at) VALUES (?)").run(1_000);

  assert.doesNotThrow(() => new SqlStore(new NodeSqlStorage(db)));

  const columns = (db.prepare("PRAGMA table_info(send_log)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(columns.includes("target"));
  const indexes = (db.prepare("PRAGMA index_list(send_log)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(indexes.includes("send_log_target_time"));
  const legacy = db.prepare("SELECT target FROM send_log").all() as Array<{ target: string }>;
  assert.deepEqual(
    legacy.map((row) => row.target),
    ["default"],
  );
});

test("opening the store twice on a fresh database is idempotent", () => {
  const storage = new NodeSqlStorage(new DatabaseSync(":memory:"));
  new SqlStore(storage);
  assert.doesNotThrow(() => new SqlStore(storage));
});

test("pruneExpiredMcpOAuth drops expired spent rows and deleting a client removes its spent rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE mcp_oauth_spent (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      client_id TEXT NOT NULL,
      family_id TEXT
    )`,
  );
  db.prepare("INSERT INTO mcp_oauth_spent (token_hash, kind, client_id, family_id) VALUES (?, ?, ?, ?)").run(
    "legacy",
    "code",
    "mcpc_legacy",
    null,
  );
  const store = new SqlStore(new NodeSqlStorage(db));
  const columns = (db.prepare("PRAGMA table_info(mcp_oauth_spent)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(columns.includes("expires_at"));
  assert.equal(store.findMcpOAuthSpent("legacy")?.expiresAt ?? null, null);

  const clientId = "mcpc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const otherId = "mcpc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  store.saveMcpOAuthClient({
    clientId,
    clientName: "bot-a",
    redirectUris: ["https://client.example.invalid/callback"],
    createdAt: 1,
    lastUsedAt: 1,
  });
  store.saveMcpOAuthClient({
    clientId: otherId,
    clientName: "bot-b",
    redirectUris: ["https://client.example.invalid/callback"],
    createdAt: 2,
    lastUsedAt: 2,
  });
  store.noteMcpOAuthSpent({ tokenHash: "expired", kind: "code", clientId, familyId: "fam-a", expiresAt: 100 });
  store.noteMcpOAuthSpent({ tokenHash: "live", kind: "refresh", clientId: otherId, familyId: "fam-b", expiresAt: 500 });
  store.noteMcpOAuthSpent({ tokenHash: "forever", kind: "code", clientId: otherId, familyId: null, expiresAt: null });
  store.pruneExpiredMcpOAuth(100);
  assert.equal(store.findMcpOAuthSpent("expired"), undefined);
  assert.equal(store.findMcpOAuthSpent("live")?.expiresAt, 500);
  assert.equal(store.findMcpOAuthSpent("forever")?.clientId, otherId);
  assert.equal(store.findMcpOAuthSpent("legacy")?.kind, "code");
  assert.equal(store.deleteMcpOAuthClient(otherId), true);
  assert.equal(store.getMcpOAuthClient(otherId), undefined);
  assert.equal(store.findMcpOAuthSpent("live"), undefined);
  assert.equal(store.findMcpOAuthSpent("forever"), undefined);
  assert.equal(store.findMcpOAuthSpent("legacy")?.clientId, "mcpc_legacy");
  assert.equal(store.getMcpOAuthClient(clientId)?.clientName, "bot-a");
  assert.equal(store.findMcpOAuthSpent("expired"), undefined);
});
