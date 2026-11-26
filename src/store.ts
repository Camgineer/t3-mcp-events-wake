import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  isOutcome,
  isPollEventType,
  type PollEventType,
  type Registration,
  type Wake,
} from "./domain.ts";
import { activityAfter, isNoticeClass, type Activity } from "./notice.ts";

type Row = Record<string, unknown>;

export type OutboxRow = {
  id: number;
  dedupKey: string;
  bodyJson: string;
};

export type OutboxCounts = {
  pending: number;
  accepted: number;
  failed: number;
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

export class Store {
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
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
        updated_at TEXT NOT NULL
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
        PRIMARY KEY (environment_id, thread_id, run_key)
      );
    `);
    this.ensureNoticeColumn();
  }

  private ensureNoticeColumn(): void {
    const rows = this.db.prepare("PRAGMA table_info(registration)").all() as Row[];
    const present = rows.some((row) => text(row, "name") === "last_notice_class");
    if (!present) this.db.exec("ALTER TABLE registration ADD COLUMN last_notice_class TEXT");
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
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'last_poll_at'").get() as
      | Row
      | undefined;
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

  acceptWake(wake: Wake, acceptedAt: string): boolean {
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
        `INSERT INTO outbox (dedup_key, event_id, body_json, state, attempts, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(wake.dedupKey, eventId, JSON.stringify(wake.body), acceptedAt, acceptedAt);
    return true;
  }

  pendingOutbox(limit: number): OutboxRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, dedup_key, body_json FROM outbox WHERE state = 'pending' ORDER BY id LIMIT ?",
      )
      .all(limit) as Row[];
    return rows.map((row) => ({
      id: numberValue(row, "id"),
      dedupKey: text(row, "dedup_key") ?? "",
      bodyJson: text(row, "body_json") ?? "{}",
    }));
  }

  markOutbox(id: number, state: "accepted" | "failed", now: string, lastError: string | null): void {
    this.db
      .prepare(
        "UPDATE outbox SET state = ?, attempts = attempts + 1, updated_at = ?, last_error = ? WHERE id = ?",
      )
      .run(state, now, lastError, id);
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
    const counts = { pending: 0, accepted: 0, failed: 0 };
    for (const row of rows) {
      const state = text(row, "state");
      if (state === "pending" || state === "accepted" || state === "failed") {
        counts[state] = numberValue(row, "n");
      }
    }
    return counts;
  }

  upsertRegistration(registration: Registration): void {
    this.db
      .prepare(
        `INSERT INTO registration (
           environment_id, thread_id, run_key, project_id, title, link, registered_at,
           last_event_type, last_event_id, last_known_status, last_outcome, last_notice_class,
           snapshotted
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, thread_id, run_key) DO UPDATE SET
           project_id = excluded.project_id,
           title = COALESCE(excluded.title, registration.title),
           link = COALESCE(excluded.link, registration.link),
           last_event_type = excluded.last_event_type,
           last_event_id = excluded.last_event_id,
           last_known_status = excluded.last_known_status,
           last_outcome = excluded.last_outcome,
           last_notice_class = excluded.last_notice_class,
           snapshotted = excluded.snapshotted`,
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
                snapshotted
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

export function emptyRegistration(input: {
  environmentId: string;
  threadId: string;
  runId: string | null;
  projectId: string | null;
  title: string | null;
  link: string | null;
  registeredAt: string;
}): Registration {
  return {
    ...input,
    lastEventType: null,
    lastEventId: null,
    lastKnownStatus: "unknown",
    lastOutcome: null,
    lastNoticeClass: null,
    snapshotted: false,
  };
}

export function readActivity(stored: string): Activity {
  if (stored === "settled") return "turn_ended";
  if (stored === "running" || stored === "needs_input" || stored === "turn_ended" || stored === "unknown") {
    return stored;
  }
  return "unknown";
}

export function nextRegistration(
  registration: Registration,
  wake: Wake,
  view?: { projectId: string | null; title: string | null; link: string | null },
): Registration {
  const lastOutcome = wake.body.eventType === "thread.run_settled" ? wake.body.outcome : registration.lastOutcome;
  return {
    ...registration,
    projectId: view?.projectId ?? wake.body.projectId ?? registration.projectId,
    title: view?.title ?? registration.title,
    link: view?.link ?? registration.link,
    lastEventType: wake.body.eventType,
    lastEventId: wake.body.eventId,
    lastKnownStatus: activityAfter(registration.lastKnownStatus, wake.body.notice),
    lastOutcome,
    lastNoticeClass: wake.body.notice.class,
    snapshotted: true,
  };
}

export function runningRegistration(registration: Registration, view: {
  projectId: string | null;
  title: string | null;
  link: string | null;
}): Registration {
  return {
    ...registration,
    projectId: view.projectId ?? registration.projectId,
    title: view.title ?? registration.title,
    link: view.link ?? registration.link,
    lastKnownStatus:
      registration.lastKnownStatus === "unknown" ? "running" : registration.lastKnownStatus,
    snapshotted: true,
  };
}
