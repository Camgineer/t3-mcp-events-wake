import { isOutcome, isPollEventType, type PollEventType, type Registration, type Wake } from "../domain.ts";
import { isNoticeClass } from "../notice.ts";
import { readActivity } from "../registration-state.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "./cf-types.ts";
import { isReceiverKind, type ReceiverKind } from "./channels.ts";
import { EXTRA_CHANNELS_META, parseExtraChannels, type ExtraChannel } from "./extra-channels.ts";
import {
  WAKE_INBOX_CAP_PER_TARGET,
  wakeInboxDraft,
  type WakeDeliveryStatus,
  type WakeInboxDraft,
  type WakeInboxRow,
  type WakeInboxSummary,
} from "./wake-inbox.ts";
import {
  MCP_OAUTH_REGISTER_LIMIT,
  MCP_OAUTH_REGISTER_WINDOW_MS,
  type McpOAuthStore,
  type OAuthAuthCodeRecord,
  type OAuthClientRecord,
  type OAuthRefreshRecord,
  type OAuthSpentRecord,
  type OAuthTokenRecord,
  type RegistrationSlot,
} from "./mcp-oauth-server.ts";

type Row = Record<string, unknown>;

export const SEND_WINDOW_MS = 3_600_000;
export const FAILURE_SENDS_PER_HOUR = 8;
export const DEFAULT_SEND_TARGET = "default";

export type OutboxRow = {
  id: number;
  dedupKey: string;
  bodyJson: string;
  webhookTarget: string | null;
  attempts: number;
};

export type OutboxCounts = {
  pending: number;
  sending: number;
  accepted: number;
  failed: number;
  coalesced: number;
};

export type HeldWake = {
  id: number;
  environmentId: string;
  threadId: string;
  runId: string;
  webhookTarget: string | null;
  sendAt: string;
};

const SETTLED = "thread.run_settled";
const PENDING_SETTLE_FOR_THREAD = `state = 'pending'
  AND json_extract(body_json, '$.eventType') = 'thread.run_settled'
  AND json_extract(body_json, '$.environmentId') = ?
  AND json_extract(body_json, '$.threadId') = ?
  AND julianday(json_extract(body_json, '$.occurredAt')) <= julianday(?)`;

export type RetiredThread = {
  environmentId: string;
  threadId: string;
  retiredRunId: string | null;
  retiredAt: string;
};

export type CursorView = {
  eventType: PollEventType;
  cursor: string | null;
  updatedAt: string | null;
};

export type SubscriptionRow = {
  eventType: string;
  subscriptionId: string;
  secret: string;
  expiresAt: string | null;
  updatedAt: string;
};

export type RecentOutboxRow = {
  id: number;
  eventType: string;
  status: string;
  attempts: number;
  webhookTarget: string | null;
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
  bodyJson: string;
};

export type SetupOverrides = {
  t3McpUrl?: string;
  publicBaseUrl?: string;
  environmentId?: string;
  environmentLabel?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookKind?: ReceiverKind;
  webhookChatId?: string;
  autoEnrollAll?: "true" | "false";
  enableMcpProxy?: boolean;
  mcpProxySecret?: string;
  mcpProxyDenyTools?: string[];
};

const SETUP_T3_MCP_URL = "setup:t3_mcp_url";
const SETUP_PUBLIC_BASE_URL = "setup:public_base_url";
const SETUP_ENVIRONMENT_ID = "setup:environment_id";
const SETUP_ENVIRONMENT_LABEL = "setup:environment_label";
const SETUP_WEBHOOK_URL = "setup:webhook_url";
const SETUP_WEBHOOK_SECRET = "setup:webhook_secret";
const SETUP_WEBHOOK_KIND = "setup:webhook_kind";
const SETUP_WEBHOOK_CHAT_ID = "setup:webhook_chat_id";
const SETUP_AUTO_ENROLL_ALL = "setup:auto_enroll_all";
const SETUP_ENABLE_MCP_PROXY = "setup:enable_mcp_proxy";
const SETUP_MCP_PROXY_SECRET = "setup:mcp_proxy_secret";
const SETUP_MCP_PROXY_DENY_TOOLS = "setup:mcp_proxy_deny_tools";
const SETUP_PASSWORD_HASH = "setup:password_hash";
const SETUP_SESSION_KEY = "setup:session_key";
const SETUP_PASSWORD_CREATED_AT = "setup:password_created_at";
const SETUP_SESSION_EPOCH = "setup:session_epoch";
const SETUP_LOGIN_FAILURES = "setup:login_failures";
const SETUP_LOGIN_LOCKED_UNTIL = "setup:login_locked_until";
const SETUP_MUTED = "setup:muted";
const LAST_SYNC_AT = "last_sync_at";
const LAST_SYNC_ERROR = "last_sync_error";

function sendTarget(target: string | null | undefined): string {
  if (typeof target !== "string") return DEFAULT_SEND_TARGET;
  const trimmed = target.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_SEND_TARGET;
}

function metaNonNegativeInt(value: string | null): number {
  if (value === null || !/^[0-9]+$/.test(value)) return 0;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return 0;
  return parsed;
}

// 5 consecutive failures lock for 60s, then the window doubles, capped at 15 minutes.
function setupLoginLockoutSeconds(failures: number): number {
  if (!Number.isSafeInteger(failures) || failures < 5) return 0;
  if (failures >= 9) return 900;
  return 60 * 2 ** (failures - 5);
}

function safeSyncError(value: string | null): string | null {
  if (value === "reauth_required" || value === "sync_failed") return value;
  return null;
}

function parseDenyTools(raw: string): string[] | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cursor (
    event_type TEXT PRIMARY KEY,
    cursor TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY,
    event_id TEXT,
    dedup_key TEXT NOT NULL UNIQUE,
    event_type TEXT NOT NULL,
    source TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    request_id TEXT,
    accepted_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS inbox_event_id ON inbox(event_id) WHERE event_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    dedup_key TEXT NOT NULL UNIQUE,
    event_id TEXT,
    body_json TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    webhook_target TEXT,
    next_attempt_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS retired_thread (
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    retired_run_id TEXT,
    retired_at TEXT NOT NULL,
    PRIMARY KEY (environment_id, thread_id)
  )`,
  `CREATE TABLE IF NOT EXISTS send_log (
    id INTEGER PRIMARY KEY,
    sent_at INTEGER NOT NULL,
    target TEXT NOT NULL DEFAULT 'default'
  )`,
  `CREATE TABLE IF NOT EXISTS send_fail_log (
    id INTEGER PRIMARY KEY,
    target TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS send_fail_target_time ON send_fail_log(target, sent_at)`,
  `CREATE TABLE IF NOT EXISTS wake_inbox (
    id INTEGER PRIMARY KEY,
    target TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    received_at TEXT NOT NULL,
    event_type TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    request_id TEXT,
    outcome TEXT,
    notice_class TEXT,
    pr_url TEXT,
    title TEXT,
    delivery_status TEXT NOT NULL,
    acked_at TEXT,
    UNIQUE(target, dedup_key)
  )`,
  `CREATE INDEX IF NOT EXISTS wake_inbox_target_id ON wake_inbox(target, id)`,
  `CREATE TABLE IF NOT EXISTS registration (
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
    chat_id TEXT,
    conversation_id TEXT,
    session_id TEXT,
    reply_to TEXT,
    webhook_target TEXT,
    pr_watch_ended INTEGER NOT NULL DEFAULT 0,
    settled_run_id TEXT,
    PRIMARY KEY (environment_id, thread_id, run_key)
  )`,
  `CREATE TABLE IF NOT EXISTS subscription (
    event_type TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    secret TEXT NOT NULL,
    expires_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  )`,
];

function text(row: Row, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function numberValue(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return Number(value ?? 0);
}

function integerOrNull(row: Row, key: string): number | null {
  const value = row[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

function written(cursor: CfSqlCursor): number {
  if (typeof cursor.changes === "number") return cursor.changes;
  return cursor.rowsWritten ?? 0;
}

function parseRedirectUris(raw: string | null): string[] {
  if (raw === null || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export class SqlStore implements McpOAuthStore {
  private depth = 0;
  private readonly sql: CfSqlStorage;

  constructor(sql: CfSqlStorage) {
    this.sql = sql;
    this.ensureSchema();
    this.ensureColumn("registration", "last_notice_class", "ALTER TABLE registration ADD COLUMN last_notice_class TEXT");
    this.ensureColumn("registration", "chat_id", "ALTER TABLE registration ADD COLUMN chat_id TEXT");
    this.ensureColumn("registration", "conversation_id", "ALTER TABLE registration ADD COLUMN conversation_id TEXT");
    this.ensureColumn("registration", "session_id", "ALTER TABLE registration ADD COLUMN session_id TEXT");
    this.ensureColumn("registration", "reply_to", "ALTER TABLE registration ADD COLUMN reply_to TEXT");
    this.ensureColumn("registration", "webhook_target", "ALTER TABLE registration ADD COLUMN webhook_target TEXT");
    this.ensureColumn(
      "registration",
      "pr_watch_ended",
      "ALTER TABLE registration ADD COLUMN pr_watch_ended INTEGER NOT NULL DEFAULT 0",
    );
    this.ensureColumn("registration", "settled_run_id", "ALTER TABLE registration ADD COLUMN settled_run_id TEXT");
    this.ensureColumn("outbox", "webhook_target", "ALTER TABLE outbox ADD COLUMN webhook_target TEXT");
    this.ensureColumn("outbox", "next_attempt_at", "ALTER TABLE outbox ADD COLUMN next_attempt_at TEXT");
    this.ensureColumn("send_log", "target", "ALTER TABLE send_log ADD COLUMN target TEXT NOT NULL DEFAULT 'default'");
    // An index on a migrated column must be created after ensureColumn: a table from an older release has no such column yet.
    this.sql.exec("CREATE INDEX IF NOT EXISTS send_log_target_time ON send_log(target, sent_at)");
    this.ensureColumn("mcp_oauth_tokens", "family_id", "ALTER TABLE mcp_oauth_tokens ADD COLUMN family_id TEXT");
    this.ensureColumn("mcp_oauth_refreshes", "family_id", "ALTER TABLE mcp_oauth_refreshes ADD COLUMN family_id TEXT");
    this.ensureColumn("mcp_oauth_spent", "expires_at", "ALTER TABLE mcp_oauth_spent ADD COLUMN expires_at INTEGER");
  }

  private ensureSchema(): void {
    for (const statement of SCHEMA) this.sql.exec(statement);
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        token_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_oauth_refreshes (
        token_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_oauth_spent (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        client_id TEXT NOT NULL,
        family_id TEXT,
        expires_at INTEGER
      )`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_oauth_register_hits (
        id INTEGER PRIMARY KEY,
        created_at INTEGER NOT NULL
      )`,
    );
  }

  private ensureColumn(table: string, name: string, ddl: string): void {
    const rows = this.query(`PRAGMA table_info(${table})`);
    if (!rows.some((row) => text(row, "name") === name)) this.sql.exec(ddl);
  }

  private query(statement: string, ...bindings: SqlValue[]): Row[] {
    return this.sql.exec(statement, ...bindings).toArray();
  }

  private run(statement: string, ...bindings: SqlValue[]): number {
    return written(this.sql.exec(statement, ...bindings));
  }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.depth += 1;
    let began = false;
    try {
      this.sql.exec("BEGIN IMMEDIATE");
      began = true;
    } catch {
      // Durable Object SQL already wraps the event. Explicit BEGIN is rejected there.
      began = false;
    }
    try {
      const value = fn();
      if (began) this.sql.exec("COMMIT");
      return value;
    } catch (error) {
      if (began) {
        try {
          this.sql.exec("ROLLBACK");
        } catch {
          // The connection may already have rolled back.
        }
      }
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  getMeta(key: string): string | null {
    const row = this.query("SELECT value FROM meta WHERE key = ?", key)[0];
    return row ? text(row, "value") : null;
  }

  setMeta(key: string, value: string): void {
    this.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  deleteMeta(keys: readonly string[]): void {
    for (const key of keys) this.run("DELETE FROM meta WHERE key = ?", key);
  }

  getSigningSecret(): string | null {
    return this.getMeta("signing_secret");
  }

  setSigningSecret(secret: string): void {
    this.setMeta("signing_secret", secret);
  }

  setAuthFailure(status: 401 | 403, at: string): void {
    this.setMeta("auth_status", "reauth_required");
    this.setMeta("auth_error_status", String(status));
    this.setMeta("auth_error_at", at);
  }

  clearAuthStatus(): void {
    this.setMeta("auth_status", "ok");
    this.deleteMeta(["auth_error_status", "auth_error_at", "reauth_alert_sent_at"]);
  }

  reauthAlertSentAt(): string | null {
    return this.getMeta("reauth_alert_sent_at");
  }

  markReauthAlertSent(at: string): void {
    this.setMeta("reauth_alert_sent_at", at);
  }

  authView(): { status: string; httpStatus: string | null; at: string | null } {
    return {
      status: this.getMeta("auth_status") ?? "unknown",
      httpStatus: this.getMeta("auth_error_status"),
      at: this.getMeta("auth_error_at"),
    };
  }

  getCursor(eventType: PollEventType): string | null {
    const row = this.query("SELECT cursor FROM cursor WHERE event_type = ?", eventType)[0];
    if (!row) return null;
    return text(row, "cursor");
  }

  cursorViews(): CursorView[] {
    return this.query("SELECT event_type, cursor, updated_at FROM cursor").flatMap((row) => {
      const eventType = text(row, "event_type");
      if (!eventType || !isPollEventType(eventType)) return [];
      return [{ eventType, cursor: text(row, "cursor"), updatedAt: text(row, "updated_at") }];
    });
  }

  saveCursor(eventType: PollEventType, cursor: string | null, updatedAt: string): void {
    this.run(
      `INSERT INTO cursor (event_type, cursor, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(event_type) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      eventType,
      cursor,
      updatedAt,
    );
  }

  acceptWake(wake: Wake, acceptedAt: string, webhookTarget: string | null = null, settleHoldMs = 0): boolean {
    const eventId = wake.body.eventId;
    if (eventId) {
      const existing = this.query("SELECT 1 AS hit FROM inbox WHERE event_id = ?", eventId)[0];
      if (existing) return false;
    }
    const inserted = this.query(
      `INSERT OR IGNORE INTO inbox (
         event_id, dedup_key, event_type, source, thread_id, run_id, request_id, accepted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
      eventId,
      wake.dedupKey,
      wake.body.eventType,
      wake.body.source,
      wake.body.threadId,
      wake.body.runId,
      wake.body.requestId,
      acceptedAt,
    );
    if (inserted.length !== 1) return false;
    const sendAt = this.coalesceSettles(wake.body, acceptedAt, settleHoldMs);
    this.run(
      `INSERT INTO outbox (dedup_key, event_id, body_json, state, attempts, created_at, updated_at, webhook_target, next_attempt_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      wake.dedupKey,
      eventId,
      JSON.stringify(wake.body),
      acceptedAt,
      acceptedAt,
      webhookTarget,
      sendAt,
    );
    this.insertWakeInbox(wakeInboxDraft(wake, sendTarget(webhookTarget)), "queued");
    return true;
  }

  private coalesceSettles(body: Wake["body"], acceptedAt: string, holdMs: number): string | null {
    if (holdMs <= 0) return null;
    if (body.eventType !== SETTLED && body.eventType !== "thread.needs_input") return null;
    const superseded = this.query(
      `UPDATE outbox
       SET state = 'coalesced', updated_at = ?, last_error = 'coalesced', next_attempt_at = NULL
       WHERE ${PENDING_SETTLE_FOR_THREAD}
       RETURNING dedup_key, webhook_target`,
      acceptedAt,
      body.environmentId,
      body.threadId,
      body.occurredAt,
    );
    for (const row of superseded) this.setWakeDelivery(text(row, "webhook_target"), text(row, "dedup_key") ?? "", "coalesced");
    if (body.eventType !== SETTLED) return null;
    return new Date(Date.parse(acceptedAt) + holdMs).toISOString();
  }

  supersededSettle(id: number): boolean {
    return (
      this.query(
        `SELECT 1 AS hit FROM outbox held JOIN outbox newer
           ON newer.id <> held.id
          AND newer.state <> 'coalesced'
          AND json_extract(newer.body_json, '$.eventType') IN ('thread.run_settled', 'thread.needs_input')
          AND json_extract(newer.body_json, '$.environmentId') = json_extract(held.body_json, '$.environmentId')
          AND json_extract(newer.body_json, '$.threadId') = json_extract(held.body_json, '$.threadId')
          AND (
            julianday(json_extract(newer.body_json, '$.occurredAt')) > julianday(json_extract(held.body_json, '$.occurredAt'))
            OR (
              julianday(json_extract(newer.body_json, '$.occurredAt')) = julianday(json_extract(held.body_json, '$.occurredAt'))
              AND newer.id > held.id
            )
          )
         WHERE held.id = ? AND json_extract(held.body_json, '$.eventType') = 'thread.run_settled'
         LIMIT 1`,
        id,
      ).length > 0
    );
  }

  markCoalesced(id: number, now: string): void {
    const rows = this.query(
      `UPDATE outbox
       SET state = 'coalesced', updated_at = ?, last_error = 'coalesced', next_attempt_at = NULL
       WHERE id = ?
       RETURNING dedup_key, webhook_target`,
      now,
      id,
    );
    for (const row of rows) this.setWakeDelivery(text(row, "webhook_target"), text(row, "dedup_key") ?? "", "coalesced");
  }

  heldWakes(): HeldWake[] {
    return this.query(
      `SELECT id, body_json, webhook_target, next_attempt_at FROM outbox
       WHERE state = 'pending' AND attempts = 0 AND next_attempt_at IS NOT NULL
         AND json_extract(body_json, '$.eventType') = 'thread.run_settled'
       ORDER BY next_attempt_at, id`,
    ).map((row) => {
      const body = JSON.parse(text(row, "body_json") ?? "{}") as Partial<Wake["body"]>;
      return {
        id: numberValue(row, "id"),
        environmentId: body.environmentId ?? "",
        threadId: body.threadId ?? "",
        runId: body.runId ?? "",
        webhookTarget: text(row, "webhook_target"),
        sendAt: text(row, "next_attempt_at") ?? "",
      };
    });
  }

  nextPendingAttemptAt(nowIso: string): string | null {
    const row = this.query(
      "SELECT MIN(next_attempt_at) AS at FROM outbox WHERE state = 'pending' AND next_attempt_at > ?",
      nowIso,
    )[0];
    return row ? text(row, "at") : null;
  }

  claimPendingOutbox(limit: number, nowIso: string, leaseMs = 300_000): OutboxRow[] {
    const lease = leaseMs > 0 ? leaseMs : 300_000;
    const parsedNow = Date.parse(nowIso);
    const leaseBefore = Number.isNaN(parsedNow) ? nowIso : new Date(parsedNow - lease).toISOString();
    return this.transaction(() => {
      const due = this.query(
        `SELECT id FROM outbox
         WHERE (state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
            OR (state = 'sending' AND updated_at <= ?)
         ORDER BY id
         LIMIT ?`,
        nowIso,
        leaseBefore,
        limit,
      );
      const ids = due.map((row) => numberValue(row, "id")).filter((id) => id > 0);
      if (ids.length === 0) return [];
      for (const id of ids) this.run("UPDATE outbox SET state = 'sending', updated_at = ? WHERE id = ?", nowIso, id);
      const placeholders = ids.map(() => "?").join(", ");
      return this.query(
        `SELECT id, dedup_key, body_json, webhook_target, attempts FROM outbox
         WHERE id IN (${placeholders}) ORDER BY id`,
        ...ids,
      ).map((row) => this.outboxFromRow(row));
    });
  }

  releaseOutbox(id: number): void {
    this.run("UPDATE outbox SET state = 'pending' WHERE id = ? AND state = 'sending'", id);
  }

  failedOutbox(limit: number, id?: number): OutboxRow[] {
    return this.query(
      `SELECT id, dedup_key, body_json, webhook_target, attempts FROM outbox
       WHERE state = 'failed' AND (? IS NULL OR id = ?)
       ORDER BY id LIMIT ?`,
      id ?? null,
      id ?? null,
      limit,
    ).map((row) => this.outboxFromRow(row));
  }

  private outboxFromRow(row: Row): OutboxRow {
    return {
      id: numberValue(row, "id"),
      dedupKey: text(row, "dedup_key") ?? "",
      bodyJson: text(row, "body_json") ?? "{}",
      webhookTarget: text(row, "webhook_target"),
      attempts: numberValue(row, "attempts"),
    };
  }

  canSend(target: string, max: number, now: number, windowMs: number): boolean {
    return this.countSendsSince(sendTarget(target), now - windowMs) < max;
  }

  canFail(target: string, max: number, now: number, windowMs: number): boolean {
    return this.countFailuresSince(sendTarget(target), now - windowMs) < max;
  }

  markOutbox(id: number, state: "accepted" | "failed", now: string, lastError: string | null): void {
    this.run(
      `UPDATE outbox
       SET state = ?, attempts = attempts + 1, updated_at = ?, last_error = ?, next_attempt_at = NULL
       WHERE id = ?`,
      state,
      now,
      lastError,
      id,
    );
  }

  rescheduleOutbox(id: number, now: string, nextAttemptAt: string, lastError: string): void {
    this.run(
      `UPDATE outbox
       SET state = 'pending', attempts = attempts + 1, updated_at = ?, next_attempt_at = ?, last_error = ?
       WHERE id = ?`,
      now,
      nextAttemptAt,
      lastError,
      id,
    );
  }

  countSendsSince(target: string, epochMs: number): number {
    const row = this.query(
      "SELECT COUNT(*) AS n FROM send_log WHERE target = ? AND sent_at >= ?",
      sendTarget(target),
      epochMs,
    )[0];
    return row ? numberValue(row, "n") : 0;
  }

  countFailuresSince(target: string, epochMs: number): number {
    const row = this.query(
      "SELECT COUNT(*) AS n FROM send_fail_log WHERE target = ? AND sent_at >= ?",
      sendTarget(target),
      epochMs,
    )[0];
    return row ? numberValue(row, "n") : 0;
  }

  recordSend(target: string, epochMs: number): void {
    this.run("INSERT INTO send_log (sent_at, target) VALUES (?, ?)", epochMs, sendTarget(target));
    this.run("DELETE FROM send_log WHERE sent_at < ?", epochMs - 86_400_000);
  }

  recordFailure(target: string, epochMs: number): void {
    this.run("INSERT INTO send_fail_log (target, sent_at) VALUES (?, ?)", sendTarget(target), epochMs);
    this.run("DELETE FROM send_fail_log WHERE sent_at < ?", epochMs - 86_400_000);
  }

  recentOutbox(limit = 10): RecentOutboxRow[] {
    const rowLimit = Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 10;
    return this.query(
      `SELECT id, body_json, state, attempts, webhook_target, created_at, updated_at, last_error
       FROM outbox ORDER BY id DESC LIMIT ?`,
      rowLimit,
    ).map((row) => this.recentFromRow(row));
  }

  getRecentOutbox(id: number): RecentOutboxRow | undefined {
    const row = this.query(
      `SELECT id, body_json, state, attempts, webhook_target, created_at, updated_at, last_error
       FROM outbox WHERE id = ?`,
      id,
    )[0];
    return row ? this.recentFromRow(row) : undefined;
  }

  retryFailedOutbox(id: number, nowIso: string): boolean {
    return (
      this.run(
        `UPDATE outbox
         SET state = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL, updated_at = ?
         WHERE id = ? AND state = 'failed'`,
        nowIso,
        nowIso,
        id,
      ) === 1
    );
  }

  muteOutbox(id: number, now: string): void {
    this.run(
      `UPDATE outbox
       SET state = 'muted', updated_at = ?, last_error = 'muted', next_attempt_at = NULL
       WHERE id = ?`,
      now,
      id,
    );
  }

  private recentFromRow(row: Row): RecentOutboxRow {
    const bodyJson = text(row, "body_json") ?? "{}";
    let eventType = "";
    try {
      const parsed = JSON.parse(bodyJson) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>).eventType;
        if (typeof value === "string") eventType = value;
      }
    } catch {
      eventType = "";
    }
    return {
      id: numberValue(row, "id"),
      eventType,
      status: text(row, "state") ?? "",
      attempts: numberValue(row, "attempts"),
      webhookTarget: text(row, "webhook_target"),
      createdAt: text(row, "created_at") ?? "",
      updatedAt: text(row, "updated_at") ?? "",
      lastError: text(row, "last_error"),
      bodyJson,
    };
  }

  counts(): OutboxCounts {
    const counts = { pending: 0, sending: 0, accepted: 0, failed: 0, coalesced: 0 };
    for (const row of this.query("SELECT state, COUNT(*) AS n FROM outbox GROUP BY state")) {
      const state = text(row, "state");
      if (state === "pending" || state === "sending" || state === "accepted" || state === "failed" || state === "coalesced") {
        counts[state] = numberValue(row, "n");
      }
    }
    return counts;
  }

  pruneHistory(beforeIso: string): void {
    this.transaction(() => {
      this.run(
        `DELETE FROM inbox WHERE dedup_key IN (
           SELECT dedup_key FROM outbox WHERE state IN ('accepted', 'coalesced') AND updated_at < ?
         )`,
        beforeIso,
      );
      this.run("DELETE FROM outbox WHERE state IN ('accepted', 'coalesced') AND updated_at < ?", beforeIso);
      this.run("DELETE FROM wake_inbox WHERE received_at < ?", beforeIso);
    });
  }

  setWakeDelivery(target: string | null, dedupKey: string, status: WakeDeliveryStatus): void {
    this.run(
      "UPDATE wake_inbox SET delivery_status = ? WHERE target = ? AND dedup_key = ?",
      status,
      sendTarget(target),
      dedupKey,
    );
  }

  noteWakeInbox(wake: Wake, target: string | null, status: WakeDeliveryStatus): void {
    const draft = wakeInboxDraft(wake, sendTarget(target));
    this.insertWakeInbox(draft, status);
    if (status !== "queued") this.setWakeDelivery(target, draft.dedupKey, status);
  }

  listWakeInbox(query: {
    targets: string[] | null;
    limit: number;
    includeAcked: boolean;
    threadId: string | null;
  }): WakeInboxRow[] {
    if (query.targets && query.targets.length === 0) return [];
    const filters = ["(? = 1 OR acked_at IS NULL)", "(? IS NULL OR thread_id = ?)"];
    const bindings: SqlValue[] = [query.includeAcked ? 1 : 0, query.threadId, query.threadId];
    if (query.targets) {
      filters.push(`target IN (${query.targets.map(() => "?").join(", ")})`);
      bindings.push(...query.targets);
    }
    bindings.push(query.limit);
    return this.query(
      `SELECT id, target, dedup_key, received_at, event_type, thread_id, run_id, request_id,
              outcome, notice_class, pr_url, title, delivery_status, acked_at
       FROM wake_inbox
       WHERE ${filters.join(" AND ")}
       ORDER BY id DESC
       LIMIT ?`,
      ...bindings,
    ).map((row) => this.wakeInboxFromRow(row));
  }

  ackWakeInbox(ids: readonly number[], targets: string[] | null, nowIso: string): { acked: number; missing: number } {
    let acked = 0;
    let missing = 0;
    for (const id of ids) {
      const row = this.query("SELECT target, acked_at FROM wake_inbox WHERE id = ?", id)[0];
      if (!row) {
        missing += 1;
        continue;
      }
      const target = text(row, "target") ?? "";
      if (targets && !targets.includes(target)) {
        missing += 1;
        continue;
      }
      if (text(row, "acked_at")) {
        acked += 1;
        continue;
      }
      this.run("UPDATE wake_inbox SET acked_at = ? WHERE id = ? AND acked_at IS NULL", nowIso, id);
      acked += 1;
    }
    return { acked, missing };
  }

  wakeInboxSummary(target: string): WakeInboxSummary {
    const pending = this.query(
      "SELECT COUNT(*) AS n FROM wake_inbox WHERE target = ? AND acked_at IS NULL",
      target,
    )[0];
    const last = this.query(
      "SELECT received_at, delivery_status FROM wake_inbox WHERE target = ? ORDER BY id DESC LIMIT 1",
      target,
    )[0];
    return {
      pending: pending ? numberValue(pending, "n") : 0,
      lastAt: last ? text(last, "received_at") : null,
      lastStatus: last ? text(last, "delivery_status") : null,
    };
  }

  private insertWakeInbox(draft: WakeInboxDraft, status: WakeDeliveryStatus): void {
    this.run(
      `INSERT OR IGNORE INTO wake_inbox (
         target, dedup_key, received_at, event_type, thread_id, run_id, request_id,
         outcome, notice_class, pr_url, title, delivery_status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      draft.target,
      draft.dedupKey,
      draft.receivedAt,
      draft.eventType,
      draft.threadId,
      draft.runId,
      draft.requestId,
      draft.outcome,
      draft.noticeClass,
      draft.prUrl,
      draft.title,
      status,
    );
    this.run(
      `DELETE FROM wake_inbox WHERE target = ? AND id NOT IN (
         SELECT id FROM wake_inbox WHERE target = ? ORDER BY id DESC LIMIT ?
       )`,
      draft.target,
      draft.target,
      WAKE_INBOX_CAP_PER_TARGET,
    );
  }

  private wakeInboxFromRow(row: Row): WakeInboxRow {
    return {
      id: numberValue(row, "id"),
      target: text(row, "target") ?? DEFAULT_SEND_TARGET,
      dedupKey: text(row, "dedup_key") ?? "",
      receivedAt: text(row, "received_at") ?? "",
      eventType: text(row, "event_type") ?? "",
      threadId: text(row, "thread_id") ?? "",
      runId: text(row, "run_id"),
      requestId: text(row, "request_id"),
      outcome: text(row, "outcome"),
      noticeClass: text(row, "notice_class"),
      prUrl: text(row, "pr_url"),
      title: text(row, "title"),
      deliveryStatus: text(row, "delivery_status") ?? "queued",
      ackedAt: text(row, "acked_at"),
    };
  }

  recordRetiredThread(
    environmentId: string,
    threadId: string,
    retiredRunId: string | null,
    retiredAt: string,
  ): void {
    this.run(
      `INSERT INTO retired_thread (environment_id, thread_id, retired_run_id, retired_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(environment_id, thread_id) DO UPDATE SET
         retired_run_id = excluded.retired_run_id,
         retired_at = excluded.retired_at`,
      environmentId,
      threadId,
      retiredRunId,
      retiredAt,
    );
  }

  getRetiredThread(environmentId: string, threadId: string): RetiredThread | undefined {
    const row = this.query(
      `SELECT environment_id, thread_id, retired_run_id, retired_at
       FROM retired_thread WHERE environment_id = ? AND thread_id = ?`,
      environmentId,
      threadId,
    )[0];
    if (!row) return undefined;
    return {
      environmentId: text(row, "environment_id") ?? environmentId,
      threadId: text(row, "thread_id") ?? threadId,
      retiredRunId: text(row, "retired_run_id"),
      retiredAt: text(row, "retired_at") ?? "",
    };
  }

  clearRetiredThread(environmentId: string, threadId: string): void {
    this.run("DELETE FROM retired_thread WHERE environment_id = ? AND thread_id = ?", environmentId, threadId);
  }

  upsertRegistration(registration: Registration): void {
    this.writeRegistration(registration, "merge");
  }

  replaceRegistration(registration: Registration): void {
    this.writeRegistration(registration, "replace");
  }

  private writeRegistration(registration: Registration, mode: "merge" | "replace"): void {
    const routing = (column: string): string => {
      switch (mode) {
        case "replace":
          return `excluded.${column}`;
        case "merge":
          return `COALESCE(excluded.${column}, registration.${column})`;
        default: {
          const unreachable: never = mode;
          return unreachable;
        }
      }
    };
    this.run(
      `INSERT INTO registration (
         environment_id, thread_id, run_key, project_id, title, link, registered_at,
         last_event_type, last_event_id, last_known_status, last_outcome, last_notice_class,
         snapshotted, chat_id, conversation_id, session_id, reply_to, webhook_target,
         pr_watch_ended, settled_run_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(environment_id, thread_id, run_key) DO UPDATE SET
         project_id = excluded.project_id,
         title = ${routing("title")},
         link = ${routing("link")},
         chat_id = ${routing("chat_id")},
         conversation_id = ${routing("conversation_id")},
         session_id = ${routing("session_id")},
         reply_to = ${routing("reply_to")},
         webhook_target = ${routing("webhook_target")},
         last_event_type = excluded.last_event_type,
         last_event_id = excluded.last_event_id,
         last_known_status = excluded.last_known_status,
         last_outcome = excluded.last_outcome,
         last_notice_class = excluded.last_notice_class,
         snapshotted = excluded.snapshotted,
         pr_watch_ended = excluded.pr_watch_ended,
         settled_run_id = excluded.settled_run_id`,
      registration.environmentId,
      registration.threadId,
      registration.runId ?? "",
      registration.projectId,
      registration.title,
      registration.link,
      registration.registeredAt,
      registration.lastEventType,
      registration.lastEventId,
      registration.lastKnownStatus,
      registration.lastOutcome,
      registration.lastNoticeClass,
      registration.snapshotted ? 1 : 0,
      registration.chatId,
      registration.conversationId,
      registration.sessionId,
      registration.replyTo,
      registration.webhookTarget,
      registration.prWatchEnded ? 1 : 0,
      registration.settledRunId,
    );
  }

  removeRegistration(environmentId: string, threadId: string, runId: string | null): boolean {
    return (
      this.query(
        "DELETE FROM registration WHERE environment_id = ? AND thread_id = ? AND run_key = ? RETURNING thread_id",
        environmentId,
        threadId,
        runId ?? "",
      ).length > 0
    );
  }

  listRegistrations(): Registration[] {
    return this.query(
      `SELECT environment_id, thread_id, run_key, project_id, title, link, registered_at,
              last_event_type, last_event_id, last_known_status, last_outcome, last_notice_class,
              snapshotted, chat_id, conversation_id, session_id, reply_to, webhook_target,
              pr_watch_ended, settled_run_id
       FROM registration ORDER BY registered_at`,
    ).map((row) => this.registrationFromRow(row));
  }

  private registrationFromRow(row: Row): Registration {
    const runKey = text(row, "run_key");
    const lastEventType = text(row, "last_event_type");
    const lastOutcome = text(row, "last_outcome");
    const noticeClass = text(row, "last_notice_class");
    return {
      environmentId: text(row, "environment_id") ?? "",
      threadId: text(row, "thread_id") ?? "",
      runId: runKey ? runKey : null,
      projectId: text(row, "project_id"),
      title: text(row, "title"),
      link: text(row, "link"),
      chatId: text(row, "chat_id"),
      conversationId: text(row, "conversation_id"),
      sessionId: text(row, "session_id"),
      replyTo: text(row, "reply_to"),
      webhookTarget: text(row, "webhook_target"),
      prWatchEnded: numberValue(row, "pr_watch_ended") === 1,
      settledRunId: text(row, "settled_run_id"),
      registeredAt: text(row, "registered_at") ?? "",
      lastEventType: lastEventType && isPollEventType(lastEventType) ? lastEventType : null,
      lastEventId: text(row, "last_event_id"),
      lastKnownStatus: readActivity(text(row, "last_known_status") ?? ""),
      lastOutcome: lastOutcome && isOutcome(lastOutcome) ? lastOutcome : null,
      lastNoticeClass: noticeClass && isNoticeClass(noticeClass) ? noticeClass : null,
      snapshotted: numberValue(row, "snapshotted") === 1,
    };
  }

  saveSubscription(row: SubscriptionRow): void {
    this.run(
      `INSERT INTO subscription (event_type, subscription_id, secret, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_type) DO UPDATE SET
         subscription_id = excluded.subscription_id,
         secret = excluded.secret,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      row.eventType,
      row.subscriptionId,
      row.secret,
      row.expiresAt,
      row.updatedAt,
    );
  }

  getSubscription(eventType: string): SubscriptionRow | undefined {
    const row = this.query(
      `SELECT event_type, subscription_id, secret, expires_at, updated_at
       FROM subscription WHERE event_type = ?`,
      eventType,
    )[0];
    if (!row) return undefined;
    return this.subscriptionFromRow(row);
  }

  listSubscriptions(): SubscriptionRow[] {
    return this.query(
      `SELECT event_type, subscription_id, secret, expires_at, updated_at
       FROM subscription ORDER BY event_type`,
    ).map((row) => this.subscriptionFromRow(row));
  }

  private subscriptionFromRow(row: Row): SubscriptionRow {
    return {
      eventType: text(row, "event_type") ?? "",
      subscriptionId: text(row, "subscription_id") ?? "",
      secret: text(row, "secret") ?? "",
      expiresAt: text(row, "expires_at"),
      updatedAt: text(row, "updated_at") ?? "",
    };
  }

  getKv(key: string): string | null {
    const row = this.query("SELECT value_json FROM oauth_kv WHERE key = ?", key)[0];
    return row ? text(row, "value_json") : null;
  }

  setKv(key: string, value: string): void {
    this.run(
      `INSERT INTO oauth_kv (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      key,
      value,
    );
  }

  deleteKv(key: string): void {
    this.run("DELETE FROM oauth_kv WHERE key = ?", key);
  }

  getSetupOverrides(): SetupOverrides {
    const result: SetupOverrides = {};
    const t3McpUrl = this.getMeta(SETUP_T3_MCP_URL);
    if (t3McpUrl !== null) result.t3McpUrl = t3McpUrl;
    const publicBaseUrl = this.getMeta(SETUP_PUBLIC_BASE_URL);
    if (publicBaseUrl !== null) result.publicBaseUrl = publicBaseUrl;
    const environmentId = this.getMeta(SETUP_ENVIRONMENT_ID);
    if (environmentId !== null) result.environmentId = environmentId;
    const environmentLabel = this.getMeta(SETUP_ENVIRONMENT_LABEL);
    if (environmentLabel !== null) result.environmentLabel = environmentLabel;
    const webhookUrl = this.getMeta(SETUP_WEBHOOK_URL);
    if (webhookUrl !== null) result.webhookUrl = webhookUrl;
    const webhookSecret = this.getMeta(SETUP_WEBHOOK_SECRET);
    if (webhookSecret !== null) result.webhookSecret = webhookSecret;
    const webhookKind = this.getMeta(SETUP_WEBHOOK_KIND);
    if (webhookKind !== null && isReceiverKind(webhookKind)) result.webhookKind = webhookKind;
    const webhookChatId = this.getMeta(SETUP_WEBHOOK_CHAT_ID);
    if (webhookChatId !== null) result.webhookChatId = webhookChatId;
    const autoEnrollAll = this.getMeta(SETUP_AUTO_ENROLL_ALL);
    if (autoEnrollAll === "true" || autoEnrollAll === "false") result.autoEnrollAll = autoEnrollAll;
    const enableMcpProxy = this.getMeta(SETUP_ENABLE_MCP_PROXY);
    if (enableMcpProxy === "true") result.enableMcpProxy = true;
    else if (enableMcpProxy === "false") result.enableMcpProxy = false;
    const mcpProxySecret = this.getMeta(SETUP_MCP_PROXY_SECRET);
    if (mcpProxySecret !== null) result.mcpProxySecret = mcpProxySecret;
    const denyRaw = this.getMeta(SETUP_MCP_PROXY_DENY_TOOLS);
    if (denyRaw !== null) {
      const denyTools = parseDenyTools(denyRaw);
      if (denyTools) result.mcpProxyDenyTools = denyTools;
    }
    return result;
  }

  setSetupOverrides(patch: SetupOverrides): void {
    if (patch.t3McpUrl !== undefined) this.setMeta(SETUP_T3_MCP_URL, patch.t3McpUrl);
    if (patch.publicBaseUrl !== undefined) this.setMeta(SETUP_PUBLIC_BASE_URL, patch.publicBaseUrl);
    if (patch.environmentId !== undefined) this.setMeta(SETUP_ENVIRONMENT_ID, patch.environmentId);
    if (patch.environmentLabel !== undefined) this.setMeta(SETUP_ENVIRONMENT_LABEL, patch.environmentLabel);
    if (patch.webhookUrl !== undefined) this.setMeta(SETUP_WEBHOOK_URL, patch.webhookUrl);
    if (patch.webhookSecret !== undefined) this.setMeta(SETUP_WEBHOOK_SECRET, patch.webhookSecret);
    if (patch.webhookKind !== undefined) this.setMeta(SETUP_WEBHOOK_KIND, patch.webhookKind);
    if (patch.webhookChatId !== undefined) this.setMeta(SETUP_WEBHOOK_CHAT_ID, patch.webhookChatId);
    if (patch.autoEnrollAll !== undefined) this.setMeta(SETUP_AUTO_ENROLL_ALL, patch.autoEnrollAll);
    if (patch.enableMcpProxy !== undefined) {
      this.setMeta(SETUP_ENABLE_MCP_PROXY, patch.enableMcpProxy ? "true" : "false");
    }
    if (patch.mcpProxySecret !== undefined) this.setMeta(SETUP_MCP_PROXY_SECRET, patch.mcpProxySecret);
    if (patch.mcpProxyDenyTools !== undefined) {
      this.setMeta(SETUP_MCP_PROXY_DENY_TOOLS, JSON.stringify(patch.mcpProxyDenyTools));
    }
  }

  getSetupPasswordHash(): string | null {
    return this.getMeta(SETUP_PASSWORD_HASH);
  }

  getSetupSessionKey(): string | null {
    return this.getMeta(SETUP_SESSION_KEY);
  }

  claimSetupPassword(passwordHash: string, sessionKey: string, createdAt = new Date().toISOString()): boolean {
    return this.transaction(() => {
      const existing = this.getMeta(SETUP_PASSWORD_HASH);
      if (existing !== null && existing.length > 0) return false;
      this.setMeta(SETUP_PASSWORD_HASH, passwordHash);
      this.setMeta(SETUP_SESSION_KEY, sessionKey);
      this.setMeta(SETUP_PASSWORD_CREATED_AT, createdAt);
      return true;
    });
  }

  getPasswordCreatedAt(): string | null {
    const value = this.getMeta(SETUP_PASSWORD_CREATED_AT);
    return value !== null && value.length > 0 ? value : null;
  }

  getSessionEpoch(): number {
    return metaNonNegativeInt(this.getMeta(SETUP_SESSION_EPOCH));
  }

  bumpSessionEpoch(): number {
    const next = this.getSessionEpoch() + 1;
    this.setMeta(SETUP_SESSION_EPOCH, String(next));
    return next;
  }

  loginLock(): { failures: number; lockedUntil: number } {
    return {
      failures: metaNonNegativeInt(this.getMeta(SETUP_LOGIN_FAILURES)),
      lockedUntil: metaNonNegativeInt(this.getMeta(SETUP_LOGIN_LOCKED_UNTIL)),
    };
  }

  recordLoginFailure(nowMs: number): { failures: number; retryAfterSec: number; lockedUntil: number } {
    return this.transaction(() => {
      const failures = metaNonNegativeInt(this.getMeta(SETUP_LOGIN_FAILURES)) + 1;
      this.setMeta(SETUP_LOGIN_FAILURES, String(failures));
      const retryAfterSec = setupLoginLockoutSeconds(failures);
      if (retryAfterSec === 0) {
        return {
          failures,
          retryAfterSec: 0,
          lockedUntil: metaNonNegativeInt(this.getMeta(SETUP_LOGIN_LOCKED_UNTIL)),
        };
      }
      const lockedUntil = Math.trunc(nowMs) + retryAfterSec * 1000;
      this.setMeta(SETUP_LOGIN_LOCKED_UNTIL, String(lockedUntil));
      return { failures, retryAfterSec, lockedUntil };
    });
  }

  clearLoginLock(): void {
    this.deleteMeta([SETUP_LOGIN_FAILURES, SETUP_LOGIN_LOCKED_UNTIL]);
  }

  // Reserve a failure slot before any slow password check. Already-locked callers do not increment.
  reserveLoginAttempt(nowMs: number): { status: "reserved" | "locked"; failures: number; retryAfterSec: number } {
    return this.transaction(() => {
      const lockedUntil = metaNonNegativeInt(this.getMeta(SETUP_LOGIN_LOCKED_UNTIL));
      const failures = metaNonNegativeInt(this.getMeta(SETUP_LOGIN_FAILURES));
      if (nowMs < lockedUntil) {
        return {
          status: "locked",
          failures,
          retryAfterSec: Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000)),
        };
      }
      const next = failures + 1;
      this.setMeta(SETUP_LOGIN_FAILURES, String(next));
      const retryAfterSec = setupLoginLockoutSeconds(next);
      if (retryAfterSec > 0) {
        const until = Math.trunc(nowMs) + retryAfterSec * 1000;
        this.setMeta(SETUP_LOGIN_LOCKED_UNTIL, String(until));
      }
      return { status: "reserved", failures: next, retryAfterSec };
    });
  }

  refundLoginAttempt(): void {
    this.transaction(() => {
      const failures = metaNonNegativeInt(this.getMeta(SETUP_LOGIN_FAILURES));
      if (failures <= 1) {
        this.deleteMeta([SETUP_LOGIN_FAILURES, SETUP_LOGIN_LOCKED_UNTIL]);
        return;
      }
      const next = failures - 1;
      this.setMeta(SETUP_LOGIN_FAILURES, String(next));
      if (setupLoginLockoutSeconds(next) === 0) this.deleteMeta([SETUP_LOGIN_LOCKED_UNTIL]);
    });
  }

  replaceSetupPassword(passwordHash: string, sessionKey: string, createdAt = new Date().toISOString()): void {
    this.setMeta(SETUP_PASSWORD_HASH, passwordHash);
    this.setMeta(SETUP_SESSION_KEY, sessionKey);
    this.setMeta(SETUP_PASSWORD_CREATED_AT, createdAt);
  }

  isMuted(): boolean {
    return this.getMeta(SETUP_MUTED) === "true";
  }

  setMuted(muted: boolean): void {
    this.setMeta(SETUP_MUTED, muted ? "true" : "false");
  }

  getExtraChannels(): ExtraChannel[] {
    return parseExtraChannels(this.getMeta(EXTRA_CHANNELS_META));
  }

  setExtraChannels(channels: readonly ExtraChannel[]): void {
    this.setMeta(EXTRA_CHANNELS_META, JSON.stringify(channels));
  }

  recordLastSync(at: string, errorCode: string): void {
    this.setMeta(LAST_SYNC_AT, at);
    this.setMeta(LAST_SYNC_ERROR, safeSyncError(errorCode) ?? "");
  }

  lastSyncView(): { lastSyncAt: string | null; lastSyncError: string | null } {
    const at = this.getMeta(LAST_SYNC_AT);
    return {
      lastSyncAt: at !== null && at.length > 0 ? at : null,
      lastSyncError: safeSyncError(this.getMeta(LAST_SYNC_ERROR)),
    };
  }

  saveMcpOAuthClient(client: OAuthClientRecord): void {
    this.run(
      `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris_json, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET
         client_name = excluded.client_name,
         redirect_uris_json = excluded.redirect_uris_json,
         created_at = excluded.created_at,
         last_used_at = excluded.last_used_at`,
      client.clientId,
      client.clientName,
      JSON.stringify(client.redirectUris),
      client.createdAt,
      client.lastUsedAt,
    );
  }

  getMcpOAuthClient(clientId: string): OAuthClientRecord | undefined {
    const row = this.query(
      `SELECT client_id, client_name, redirect_uris_json, created_at, last_used_at
       FROM mcp_oauth_clients WHERE client_id = ?`,
      clientId,
    )[0];
    return row ? this.oauthClientFromRow(row) : undefined;
  }

  listMcpOAuthClients(): OAuthClientRecord[] {
    return this.query(
      `SELECT client_id, client_name, redirect_uris_json, created_at, last_used_at
       FROM mcp_oauth_clients ORDER BY created_at ASC, client_id ASC`,
    ).map((row) => this.oauthClientFromRow(row));
  }

  deleteMcpOAuthClient(clientId: string): boolean {
    return this.transaction(() => {
      this.run("DELETE FROM mcp_oauth_spent WHERE client_id = ?", clientId);
      return this.run("DELETE FROM mcp_oauth_clients WHERE client_id = ?", clientId) === 1;
    });
  }

  saveMcpOAuthCode(record: OAuthAuthCodeRecord): void {
    this.run(
      `INSERT INTO mcp_oauth_codes (
         code_hash, client_id, redirect_uri, code_challenge, resource, scope, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code_hash) DO UPDATE SET
         client_id = excluded.client_id,
         redirect_uri = excluded.redirect_uri,
         code_challenge = excluded.code_challenge,
         resource = excluded.resource,
         scope = excluded.scope,
         expires_at = excluded.expires_at,
         created_at = excluded.created_at`,
      record.codeHash,
      record.clientId,
      record.redirectUri,
      record.codeChallenge,
      record.resource,
      record.scope,
      record.expiresAt,
      record.createdAt,
    );
  }

  consumeMcpOAuthCode(codeHash: string, nowMs: number): OAuthAuthCodeRecord | undefined {
    return this.transaction(() => {
      const row = this.query(
        `SELECT code_hash, client_id, redirect_uri, code_challenge, resource, scope, expires_at, created_at
         FROM mcp_oauth_codes WHERE code_hash = ?`,
        codeHash,
      )[0];
      if (!row) return undefined;
      // Burn the row before the expiry check so a replay and an expired code both fail closed.
      this.run("DELETE FROM mcp_oauth_codes WHERE code_hash = ?", codeHash);
      const record = this.oauthCodeFromRow(row);
      if (record.expiresAt <= nowMs) return undefined;
      return record;
    });
  }

  saveMcpOAuthToken(record: OAuthTokenRecord): void {
    this.run(
      `INSERT INTO mcp_oauth_tokens (
         token_id, token_hash, client_id, client_name, scope, resource, expires_at, created_at, last_used_at, family_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(token_id) DO UPDATE SET
         token_hash = excluded.token_hash,
         client_id = excluded.client_id,
         client_name = excluded.client_name,
         scope = excluded.scope,
         resource = excluded.resource,
         expires_at = excluded.expires_at,
         created_at = excluded.created_at,
         last_used_at = excluded.last_used_at,
         family_id = excluded.family_id`,
      record.tokenId,
      record.tokenHash,
      record.clientId,
      record.clientName,
      record.scope,
      record.resource,
      record.expiresAt,
      record.createdAt,
      record.lastUsedAt,
      record.familyId ?? null,
    );
  }

  getMcpOAuthTokenByHash(tokenHash: string): OAuthTokenRecord | undefined {
    const row = this.query(
      `SELECT token_id, token_hash, client_id, client_name, scope, resource, expires_at, created_at, last_used_at, family_id
       FROM mcp_oauth_tokens WHERE token_hash = ?`,
      tokenHash,
    )[0];
    return row ? this.oauthTokenFromRow(row) : undefined;
  }

  touchMcpOAuthToken(tokenId: string, nowMs: number): void {
    this.run("UPDATE mcp_oauth_tokens SET last_used_at = ? WHERE token_id = ?", nowMs, tokenId);
  }

  listMcpOAuthTokens(): OAuthTokenRecord[] {
    return this.query(
      `SELECT token_id, token_hash, client_id, client_name, scope, resource, expires_at, created_at, last_used_at, family_id
       FROM mcp_oauth_tokens ORDER BY created_at ASC, token_id ASC`,
    ).map((row) => this.oauthTokenFromRow(row));
  }

  revokeMcpOAuthToken(tokenId: string): boolean {
    return this.run("DELETE FROM mcp_oauth_tokens WHERE token_id = ?", tokenId) === 1;
  }

  revokeMcpOAuthTokenByHash(tokenHash: string): boolean {
    return this.run("DELETE FROM mcp_oauth_tokens WHERE token_hash = ?", tokenHash) === 1;
  }

  revokeMcpOAuthTokensByClient(clientId: string): number {
    return this.run("DELETE FROM mcp_oauth_tokens WHERE client_id = ?", clientId);
  }

  saveMcpOAuthRefresh(record: OAuthRefreshRecord): void {
    this.run(
      `INSERT INTO mcp_oauth_refreshes (
         token_id, token_hash, client_id, client_name, scope, resource, expires_at, created_at, family_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(token_id) DO UPDATE SET
         token_hash = excluded.token_hash,
         client_id = excluded.client_id,
         client_name = excluded.client_name,
         scope = excluded.scope,
         resource = excluded.resource,
         expires_at = excluded.expires_at,
         created_at = excluded.created_at,
         family_id = excluded.family_id`,
      record.tokenId,
      record.tokenHash,
      record.clientId,
      record.clientName,
      record.scope,
      record.resource,
      record.expiresAt,
      record.createdAt,
      record.familyId ?? null,
    );
  }

  consumeMcpOAuthRefresh(tokenHash: string, nowMs: number): OAuthRefreshRecord | undefined {
    return this.transaction(() => {
      const row = this.query(
        `SELECT token_id, token_hash, client_id, client_name, scope, resource, expires_at, created_at, family_id
         FROM mcp_oauth_refreshes WHERE token_hash = ?`,
        tokenHash,
      )[0];
      if (!row) return undefined;
      this.run("DELETE FROM mcp_oauth_refreshes WHERE token_hash = ?", tokenHash);
      const record = this.oauthRefreshFromRow(row);
      if (record.expiresAt <= nowMs) return undefined;
      return record;
    });
  }

  revokeMcpOAuthRefreshByHash(tokenHash: string): boolean {
    return this.run("DELETE FROM mcp_oauth_refreshes WHERE token_hash = ?", tokenHash) === 1;
  }

  revokeMcpOAuthRefreshesByClient(clientId: string): number {
    return this.run("DELETE FROM mcp_oauth_refreshes WHERE client_id = ?", clientId);
  }

  listMcpOAuthRefreshes(): OAuthRefreshRecord[] {
    return this.query(
      `SELECT token_id, token_hash, client_id, client_name, scope, resource, expires_at, created_at, family_id
       FROM mcp_oauth_refreshes ORDER BY created_at ASC, token_id ASC`,
    ).map((row) => this.oauthRefreshFromRow(row));
  }

  noteMcpOAuthSpent(record: OAuthSpentRecord): void {
    this.run(
      `INSERT INTO mcp_oauth_spent (token_hash, kind, client_id, family_id, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(token_hash) DO UPDATE SET
         kind = excluded.kind,
         client_id = excluded.client_id,
         family_id = excluded.family_id,
         expires_at = excluded.expires_at`,
      record.tokenHash,
      record.kind,
      record.clientId,
      record.familyId,
      record.expiresAt ?? null,
    );
  }

  findMcpOAuthSpent(tokenHash: string): OAuthSpentRecord | undefined {
    const row = this.query(
      "SELECT token_hash, kind, client_id, family_id, expires_at FROM mcp_oauth_spent WHERE token_hash = ?",
      tokenHash,
    )[0];
    if (!row) return undefined;
    const kind = text(row, "kind");
    if (kind !== "code" && kind !== "refresh") return undefined;
    return {
      tokenHash: text(row, "token_hash") ?? tokenHash,
      kind,
      clientId: text(row, "client_id") ?? "",
      familyId: text(row, "family_id"),
      expiresAt: integerOrNull(row, "expires_at"),
    };
  }

  revokeMcpOAuthFamily(clientId: string, familyId: string): void {
    this.transaction(() => {
      this.run("DELETE FROM mcp_oauth_tokens WHERE client_id = ? AND family_id = ?", clientId, familyId);
      this.run("DELETE FROM mcp_oauth_refreshes WHERE client_id = ? AND family_id = ?", clientId, familyId);
    });
  }

  revokeAllMcpOAuthGrants(): void {
    this.transaction(() => {
      this.run("DELETE FROM mcp_oauth_tokens");
      this.run("DELETE FROM mcp_oauth_refreshes");
      this.run("DELETE FROM mcp_oauth_codes");
      this.run("DELETE FROM mcp_oauth_spent");
    });
  }

  consumeRegistrationSlot(nowMs: number): RegistrationSlot {
    return this.transaction(() => {
      const windowStart = nowMs - MCP_OAUTH_REGISTER_WINDOW_MS;
      this.run("DELETE FROM mcp_oauth_register_hits WHERE created_at < ?", windowStart);
      const row = this.query("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM mcp_oauth_register_hits")[0];
      const count = row ? numberValue(row, "n") : 0;
      if (count >= MCP_OAUTH_REGISTER_LIMIT) {
        const oldest = row ? numberValue(row, "oldest") : nowMs;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + MCP_OAUTH_REGISTER_WINDOW_MS - nowMs) / 1000));
        return { allowed: false, retryAfterSec };
      }
      this.run("INSERT INTO mcp_oauth_register_hits (created_at) VALUES (?)", nowMs);
      return { allowed: true };
    });
  }

  pruneExpiredMcpOAuth(nowMs: number): void {
    this.transaction(() => {
      this.run("DELETE FROM mcp_oauth_codes WHERE expires_at <= ?", nowMs);
      this.run("DELETE FROM mcp_oauth_tokens WHERE expires_at <= ?", nowMs);
      this.run("DELETE FROM mcp_oauth_refreshes WHERE expires_at <= ?", nowMs);
      this.run("DELETE FROM mcp_oauth_spent WHERE expires_at IS NOT NULL AND expires_at <= ?", nowMs);
    });
  }

  private oauthClientFromRow(row: Row): OAuthClientRecord {
    return {
      clientId: text(row, "client_id") ?? "",
      clientName: text(row, "client_name") ?? "",
      redirectUris: parseRedirectUris(text(row, "redirect_uris_json")),
      createdAt: numberValue(row, "created_at"),
      lastUsedAt: numberValue(row, "last_used_at"),
    };
  }

  private oauthCodeFromRow(row: Row): OAuthAuthCodeRecord {
    return {
      codeHash: text(row, "code_hash") ?? "",
      clientId: text(row, "client_id") ?? "",
      redirectUri: text(row, "redirect_uri") ?? "",
      codeChallenge: text(row, "code_challenge") ?? "",
      resource: text(row, "resource"),
      scope: text(row, "scope") ?? "",
      expiresAt: numberValue(row, "expires_at"),
      createdAt: numberValue(row, "created_at"),
    };
  }

  private oauthTokenFromRow(row: Row): OAuthTokenRecord {
    return {
      tokenId: text(row, "token_id") ?? "",
      tokenHash: text(row, "token_hash") ?? "",
      clientId: text(row, "client_id") ?? "",
      clientName: text(row, "client_name") ?? "",
      scope: text(row, "scope") ?? "",
      resource: text(row, "resource"),
      expiresAt: numberValue(row, "expires_at"),
      createdAt: numberValue(row, "created_at"),
      lastUsedAt: numberValue(row, "last_used_at"),
      familyId: text(row, "family_id"),
    };
  }

  private oauthRefreshFromRow(row: Row): OAuthRefreshRecord {
    return {
      tokenId: text(row, "token_id") ?? "",
      tokenHash: text(row, "token_hash") ?? "",
      clientId: text(row, "client_id") ?? "",
      clientName: text(row, "client_name") ?? "",
      scope: text(row, "scope") ?? "",
      resource: text(row, "resource"),
      expiresAt: numberValue(row, "expires_at"),
      createdAt: numberValue(row, "created_at"),
      familyId: text(row, "family_id"),
    };
  }
}
