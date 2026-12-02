import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

export class InstanceLockedError extends Error {
  readonly pid: number | null;

  constructor(pid: number | null) {
    super(pid === null ? "another instance is running" : `another instance is running pid=${pid}`);
    this.name = "InstanceLockedError";
    this.pid = pid;
  }
}

type LockFile = {
  pid: number;
  startedAt: string;
};

function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function parseLock(raw: string): LockFile | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as { pid?: unknown; startedAt?: unknown };
    if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return undefined;
    if (typeof record.startedAt !== "string" || record.startedAt.length === 0) return undefined;
    return { pid: record.pid, startedAt: record.startedAt };
  } catch {
    return undefined;
  }
}

function probe(pid: number): "alive" | "dead" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (errnoCode(error) === "ESRCH") return "dead";
    return "alive";
  }
}

function readExisting(lockPath: string): LockFile | undefined | "missing" {
  try {
    return parseLock(readFileSync(lockPath, "utf8"));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "missing";
    return undefined;
  }
}

function createLock(lockPath: string): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // The descriptor is already unusable.
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // A replacement lock may already be in place.
    }
    throw error;
  }
  closeSync(fd);
  return true;
}

function stealIfStale(lockPath: string): boolean {
  const existing = readExisting(lockPath);
  if (existing === "missing") return true;
  if (existing !== undefined && probe(existing.pid) === "alive") return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return true;
    return false;
  }
}

function releaseLock(lockPath: string): void {
  const existing = readExisting(lockPath);
  if (existing === "missing" || existing === undefined) return;
  if (existing.pid !== process.pid) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // Already removed.
  }
}

export type LockInspection =
  | { state: "none" }
  | { state: "alive"; pid: number }
  | { state: "stale"; pid: number | null };

export function inspectInstanceLock(lockPath: string): LockInspection {
  const existing = readExisting(lockPath);
  if (existing === "missing") return { state: "none" };
  if (existing === undefined) return { state: "stale", pid: null };
  if (probe(existing.pid) === "alive") return { state: "alive", pid: existing.pid };
  return { state: "stale", pid: existing.pid };
}

export function acquireInstanceLock(lockPath: string): { release(): void } {
  if (createLock(lockPath)) return { release: () => releaseLock(lockPath) };
  if (!stealIfStale(lockPath) || !createLock(lockPath)) {
    const existing = readExisting(lockPath);
    const pid = existing !== undefined && existing !== "missing" ? existing.pid : null;
    throw new InstanceLockedError(pid);
  }
  return { release: () => releaseLock(lockPath) };
}
