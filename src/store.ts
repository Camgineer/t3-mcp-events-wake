import { chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isOutcome,
  isPollEventType,
  type PollEventType,
  type Registration,
  type Wake,
} from "./domain.ts";
import { isNoticeClass } from "./notice.ts";
import {
  emptyRegistration,
  nextRegistration,
  readActivity,
  runningRegistration,
} from "./registration-state.ts";

export { emptyRegistration, nextRegistration, runningRegistration, readActivity };

type Row = Record<string, unknown>;

export const SEND_WINDOW_MS = 3_600_000;

export type OutboxRow = {
  id: number;
  dedupKey: string;
  bodyJson: string;
  webhookTarget: string | null;
  attempts: number;
  lastError: string | null;
};

export type OutboxCounts = {
  pending: number;
  sending: number;
  accepted: number;
  failed: number;
};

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

function text(row: Row, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function numberValue(row: Row, key: string): number {
  const value = row[key];
  return typeof value === "number" ? value : Number(value ?? 0);
}

const DAY_MS = 86_400_000;

export function historyCutoff(
  nowMs: number,
  retentionDays: number,
): { outboxBefore: string; inboxBefore: string } {
  const inboxDays = Math.max(retentionDays, 7) * 4;
  return {
    outboxBefore: new Date(nowMs - retentionDays * DAY_MS).toISOString(),
    inboxBefore: new Date(nowMs - inboxDays * DAY_MS).toISOString(),
  };
}

function chmodPrivateDir(path: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const resolved = resolve(directory);
  const shared = new Set(["/", "/tmp", "/var/tmp", "/private/tmp", resolve(tmpdir()), resolve(".")]);
  if (shared.has(resolved)) return;
  try {
    chmodSync(directory, 0o700);
  } catch {
    // A read-only parent is left as the operator created it.
  }
}

function chmodDatabase(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    // The file appears after the first write on some engines.
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      chmodSync(`${path}${suffix}`, 0o600);
    } catch {
      // WAL sidecars are absent until the first write.
    }
  }
}

export class Store {
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    const memory = path === ":memory:";
    if (!memory) chmodPrivateDir(path);
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (!memory) chmodDatabase(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cursor (
        event_type TEXT PRIMARY KEY,
        cursor TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY,
        event_id TEXT,
        dedup_key TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        source TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        request_id TEXT,
        accepted_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS inbox_event_id ON inbox(event_id) WHERE event_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS outbox (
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
      );
      CREATE TABLE IF NOT EXISTS retired_thread (
        environment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        retired_run_id TEXT,
        retired_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, thread_id)
      );
      CREATE TABLE IF NOT EXISTS send_log (
        id INTEGER PRIMARY KEY,
        sent_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS registration (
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
      );
    `);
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
  }

  private ensureColumn(table: string, name: string, ddl: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    const present = rows.some((row) => text(row, "name") === name);
    if (!present) this.db.exec(ddl);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.depth += 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  isBootstrapped(): boolean {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'bootstrapped'").get() as
      | Row
      | undefined;
    return row !== undefined && text(row, "value") === "1";
  }

  setBootstrapped(now: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('bootstrapped', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
      )
      .run();
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('last_poll_at', ?) ON CONFLICT(key) DO NOTHING",
      )
      .run(now);
  }

  notePoll(now: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('last_poll_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(now);
  }

  lastPollAt(): string | null {
    return this.getMeta("last_poll_at");
  }

  setAuthFailure(status: 401 | 403, at: string): void {
    this.setMeta("auth_status", "reauth_required");
    this.setMeta("auth_error_status", String(status));
    this.setMeta("auth_error_at", at);
  }

  clearAuthStatus(): void {
    this.setMeta("auth_status", "ok");
    this.db
      .prepare("DELETE FROM meta WHERE key IN ('auth_error_status', 'auth_error_at', 'reauth_alert_sent_at')")
      .run();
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

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row ? text(row, "value") : null;
  }

  getCursor(eventType: PollEventType): string | null {
    const row = this.db.prepare("SELECT cursor FROM cursor WHERE event_type = ?").get(eventType) as
      | Row
      | undefined;
    if (!row) return null;
    return text(row, "cursor");
  }

  cursorViews(): CursorView[] {
    const rows = this.db.prepare("SELECT event_type, cursor, updated_at FROM cursor").all() as Row[];
    return rows.flatMap((row) => {
      const eventType = text(row, "event_type");
      if (!eventType || !isPollEventType(eventType)) return [];
      return [
        {
          eventType,
          cursor: text(row, "cursor"),
          updatedAt: text(row, "updated_at"),
        },
      ];
    });
  }

  saveCursor(eventType: PollEventType, cursor: string | null, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO cursor (event_type, cursor, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(event_type) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(eventType, cursor, updatedAt);
  }

  acceptWake(wake: Wake, acceptedAt: string, webhookTarget: string | null = null): boolean {
    const eventId = wake.body.eventId;
    if (eventId) {
      const existing = this.db.prepare("SELECT 1 AS hit FROM inbox WHERE event_id = ?").get(eventId) as
        | Row
        | undefined;
      if (existing) return false;
    }
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox (
           event_id, dedup_key, event_type, source, thread_id, run_id, request_id, accepted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        wake.dedupKey,
        wake.body.eventType,
        wake.body.source,
        wake.body.threadId,
        wake.body.runId,
        wake.body.requestId,
        acceptedAt,
      );
    if (inserted.changes !== 1) return false;
    this.db
      .prepare(
        `INSERT INTO outbox (dedup_key, event_id, body_json, state, attempts, created_at, updated_at, webhook_target)
         VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(wake.dedupKey, eventId, JSON.stringify(wake.body), acceptedAt, acceptedAt, webhookTarget);
    return true;
  }

  pendingOutbox(limit: number): OutboxRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, dedup_key, body_json, webhook_target, attempts, last_error FROM outbox
         WHERE state = 'pending' ORDER BY id LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map((row) => this.outboxFromRow(row));
  }

  claimPendingOutbox(limit: number, nowIso: string, leaseMs = 300_000): OutboxRow[] {
    const lease = leaseMs > 0 ? leaseMs : 300_000;
    const parsedNow = Date.parse(nowIso);
    const leaseBefore = Number.isNaN(parsedNow) ? nowIso : new Date(parsedNow - lease).toISOString();
    return this.transaction(() => {
      const due = this.db
        .prepare(
          `SELECT id FROM outbox
           WHERE (state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
              OR (state = 'sending' AND updated_at <= ?)
           ORDER BY id
           LIMIT ?`,
        )
        .all(nowIso, leaseBefore, limit) as Row[];
      const ids = due.map((row) => numberValue(row, "id")).filter((id) => id > 0);
      if (ids.length === 0) return [];
      const claim = this.db.prepare("UPDATE outbox SET state = 'sending', updated_at = ? WHERE id = ?");
      for (const id of ids) claim.run(nowIso, id);
      const placeholders = ids.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, dedup_key, body_json, webhook_target, attempts, last_error FROM outbox
           WHERE id IN (${placeholders}) ORDER BY id`,
        )
        .all(...ids) as Row[];
      return rows.map((row) => this.outboxFromRow(row));
    });
  }

  releaseOutbox(id: number): void {
    this.db.prepare("UPDATE outbox SET state = 'pending' WHERE id = ? AND state = 'sending'").run(id);
  }

  deferOutbox(id: number, now: string, nextAttemptAt: string, lastError: string): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET state = 'pending', updated_at = ?, next_attempt_at = ?, last_error = ?
         WHERE id = ? AND state = 'sending'`,
      )
      .run(now, nextAttemptAt, lastError, id);
  }

  acceptDuplicate(id: number, now: string): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET state = 'accepted', updated_at = ?, last_error = 'accepted-duplicate', next_attempt_at = NULL
         WHERE id = ? AND state = 'sending'`,
      )
      .run(now, id);
  }

  claimFailedOutbox(id: number, nowIso: string): boolean {
    const result = this.db
      .prepare("UPDATE outbox SET state = 'sending', updated_at = ? WHERE id = ? AND state = 'failed'")
      .run(nowIso, id);
    return result.changes === 1;
  }

  restoreFailed(id: number, nowIso: string): void {
    this.db
      .prepare("UPDATE outbox SET state = 'failed', updated_at = ? WHERE id = ? AND state = 'sending'")
      .run(nowIso, id);
  }

  failedOutbox(limit: number, id?: number): OutboxRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, dedup_key, body_json, webhook_target, attempts, last_error FROM outbox
         WHERE state = 'failed' AND (? IS NULL OR id = ?)
         ORDER BY id LIMIT ?`,
      )
      .all(id ?? null, id ?? null, limit) as Row[];
    return rows.map((row) => this.outboxFromRow(row));
  }

  private outboxFromRow(row: Row): OutboxRow {
    return {
      id: numberValue(row, "id"),
      dedupKey: text(row, "dedup_key") ?? "",
      bodyJson: text(row, "body_json") ?? "{}",
      webhookTarget: text(row, "webhook_target"),
      attempts: numberValue(row, "attempts"),
      lastError: text(row, "last_error"),
    };
  }

  canSend(max: number, now: number, windowMs: number): boolean {
    return this.countSendsSince(now - windowMs) < max;
  }

  markOutbox(id: number, state: "accepted" | "failed", now: string, lastError: string | null): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET state = ?, attempts = attempts + 1, updated_at = ?, last_error = ?, next_attempt_at = NULL
         WHERE id = ?`,
      )
      .run(state, now, lastError, id);
  }

  rescheduleOutbox(id: number, now: string, nextAttemptAt: string, lastError: string): void {
    this.db
      .prepare(
        `UPDATE outbox
         SET state = 'pending', attempts = attempts + 1, updated_at = ?, next_attempt_at = ?, last_error = ?
         WHERE id = ?`,
      )
      .run(now, nextAttemptAt, lastError, id);
  }

  countSendsSince(epochMs: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM send_log WHERE sent_at >= ?")
      .get(epochMs) as Row;
    return numberValue(row, "n");
  }

  recordSend(epochMs: number): void {
    this.db.prepare("INSERT INTO send_log (sent_at) VALUES (?)").run(epochMs);
    this.db.prepare("DELETE FROM send_log WHERE sent_at < ?").run(epochMs - 86_400_000);
  }

  counts(): OutboxCounts {
    const rows = this.db
      .prepare("SELECT state, COUNT(*) AS n FROM outbox GROUP BY state")
      .all() as Row[];
    const counts = { pending: 0, sending: 0, accepted: 0, failed: 0 };
    for (const row of rows) {
      const state = text(row, "state");
      if (state === "pending" || state === "sending" || state === "accepted" || state === "failed") {
        counts[state] = numberValue(row, "n");
      }
    }
    return counts;
  }

  pruneHistory(outboxBeforeIso: string, inboxBeforeIso: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM outbox WHERE state = 'accepted' AND updated_at < ?").run(outboxBeforeIso);
      this.db
        .prepare(
          `DELETE FROM inbox
           WHERE accepted_at < ?
             AND dedup_key NOT IN (
               SELECT dedup_key FROM outbox WHERE state IN ('pending', 'sending', 'failed')
             )`,
        )
        .run(inboxBeforeIso);
    });
  }

  recordRetiredThread(
    environmentId: string,
    threadId: string,
    retiredRunId: string | null,
    retiredAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO retired_thread (environment_id, thread_id, retired_run_id, retired_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(environment_id, thread_id) DO UPDATE SET
           retired_run_id = excluded.retired_run_id,
           retired_at = excluded.retired_at`,
      )
      .run(environmentId, threadId, retiredRunId, retiredAt);
  }

  getRetiredThread(environmentId: string, threadId: string): RetiredThread | undefined {
    const row = this.db
      .prepare(
        `SELECT environment_id, thread_id, retired_run_id, retired_at
         FROM retired_thread WHERE environment_id = ? AND thread_id = ?`,
      )
      .get(environmentId, threadId) as Row | undefined;
    if (!row) return undefined;
    return {
      environmentId: text(row, "environment_id") ?? environmentId,
      threadId: text(row, "thread_id") ?? threadId,
      retiredRunId: text(row, "retired_run_id"),
      retiredAt: text(row, "retired_at") ?? "",
    };
  }

  clearRetiredThread(environmentId: string, threadId: string): void {
    this.db
      .prepare("DELETE FROM retired_thread WHERE environment_id = ? AND thread_id = ?")
      .run(environmentId, threadId);
  }

  upsertRegistration(registration: Registration): void {
    this.db
      .prepare(
        `INSERT INTO registration (
           environment_id, thread_id, run_key, project_id, title, link, registered_at,
           last_event_type, last_event_id, last_known_status, last_outcome, last_notice_class,
           snapshotted, chat_id, conversation_id, session_id, reply_to, webhook_target,
           pr_watch_ended, settled_run_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, thread_id, run_key) DO UPDATE SET
           project_id = excluded.project_id,
           title = COALESCE(excluded.title, registration.title),
           link = COALESCE(excluded.link, registration.link),
           chat_id = COALESCE(excluded.chat_id, registration.chat_id),
           conversation_id = COALESCE(excluded.conversation_id, registration.conversation_id),
           session_id = COALESCE(excluded.session_id, registration.session_id),
           reply_to = COALESCE(excluded.reply_to, registration.reply_to),
           webhook_target = COALESCE(excluded.webhook_target, registration.webhook_target),
           last_event_type = excluded.last_event_type,
           last_event_id = excluded.last_event_id,
           last_known_status = excluded.last_known_status,
           last_outcome = excluded.last_outcome,
           last_notice_class = excluded.last_notice_class,
           snapshotted = excluded.snapshotted,
           pr_watch_ended = excluded.pr_watch_ended,
           settled_run_id = excluded.settled_run_id`,
      )
      .run(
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
    const result = this.db
      .prepare(
        "DELETE FROM registration WHERE environment_id = ? AND thread_id = ? AND run_key = ?",
      )
      .run(environmentId, threadId, runId ?? "");
    return result.changes === 1;
  }

  listRegistrations(): Registration[] {
    const rows = this.db
      .prepare(
        `SELECT environment_id, thread_id, run_key, project_id, title, link, registered_at,
                last_event_type, last_event_id, last_known_status, last_outcome, last_notice_class,
                snapshotted, chat_id, conversation_id, session_id, reply_to, webhook_target,
                pr_watch_ended, settled_run_id
         FROM registration ORDER BY registered_at`,
      )
      .all() as Row[];
    return rows.map((row) => this.registrationFromRow(row));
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
}


