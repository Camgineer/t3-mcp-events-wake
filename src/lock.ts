import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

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
  bootId?: string;
  startTicks?: string;
};

export type LockIdentity = {
  pid: number;
  bootId?: string;
  startTicks?: string;
};

export type LockHooks = {
  probe(pid: number): "alive" | "dead" | "eperm";
  identity(pid: number): LockIdentity | "dead" | "eperm";
  self(): LockIdentity;
};

export type LockInspection =
  | { state: "none" }
  | { state: "alive"; pid: number | null }
  | { state: "stale"; pid: number | null };

type ReadResult =
  | { kind: "missing" }
  | { kind: "denied" }
  | { kind: "unreadable" }
  | { kind: "data"; raw: string; lock: LockFile | undefined };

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
    const record = parsed as { pid?: unknown; startedAt?: unknown; bootId?: unknown; startTicks?: unknown };
    if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return undefined;
    if (typeof record.startedAt !== "string" || record.startedAt.length === 0) return undefined;
    const lock: LockFile = { pid: record.pid, startedAt: record.startedAt };
    if (typeof record.bootId === "string" && record.bootId.length > 0) lock.bootId = record.bootId;
    if (typeof record.startTicks === "string" && record.startTicks.length > 0) lock.startTicks = record.startTicks;
    return lock;
  } catch {
    return undefined;
  }
}

function readProcStart(pid: number): LockIdentity | "dead" | "eperm" {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return "dead";
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    const startTicks = fields[19];
    if (!startTicks) return "dead";
    return { pid, startTicks };
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ESRCH") return "dead";
    return "eperm";
  }
}

function readBootId(): string | undefined {
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

let cachedSelf: LockIdentity | undefined;

function defaultSelf(): LockIdentity {
  if (cachedSelf && cachedSelf.pid === process.pid) return cachedSelf;
  const bootId = readBootId();
  const proc = readProcStart(process.pid);
  cachedSelf = {
    pid: process.pid,
    ...(bootId ? { bootId } : {}),
    ...(proc !== "dead" && proc !== "eperm" && proc.startTicks ? { startTicks: proc.startTicks } : {}),
  };
  return cachedSelf;
}

const defaultHooks: LockHooks = {
  probe(pid: number): "alive" | "dead" | "eperm" {
    try {
      process.kill(pid, 0);
      return "alive";
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ESRCH") return "dead";
      if (code === "EPERM" || code === "EACCES") return "eperm";
      return "eperm";
    }
  },
  identity(pid: number): LockIdentity | "dead" | "eperm" {
    const proc = readProcStart(pid);
    if (proc === "dead" || proc === "eperm") return proc;
    const bootId = readBootId();
    return { pid, ...(bootId ? { bootId } : {}), ...(proc.startTicks ? { startTicks: proc.startTicks } : {}) };
  },
  self: defaultSelf,
};

function readExisting(lockPath: string): ReadResult {
  try {
    const raw = readFileSync(lockPath, "utf8");
    return { kind: "data", raw, lock: parseLock(raw) };
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "EPERM" || code === "EACCES") return { kind: "denied" };
    return { kind: "unreadable" };
  }
}

function holderState(lock: LockFile, hooks: LockHooks): "alive" | "stale" {
  const probed = hooks.probe(lock.pid);
  if (probed === "dead") return "stale";
  if (probed === "eperm") return "alive";
  const identity = hooks.identity(lock.pid);
  if (identity === "dead") return "stale";
  if (identity === "eperm") return "alive";
  if (lock.bootId && identity.bootId && lock.bootId !== identity.bootId) return "stale";
  if (lock.startTicks && identity.startTicks && lock.startTicks !== identity.startTicks) return "stale";
  return "alive";
}

function isStale(lock: LockFile | undefined, hooks: LockHooks): boolean {
  if (!lock) return true;
  return holderState(lock, hooks) === "stale";
}

function sameHolder(lock: LockFile, identity: LockIdentity): boolean {
  if (lock.pid !== identity.pid) return false;
  if (lock.bootId && identity.bootId && lock.bootId !== identity.bootId) return false;
  if (lock.startTicks && identity.startTicks && lock.startTicks !== identity.startTicks) return false;
  return true;
}

function payloadFor(identity: LockIdentity): string {
  return JSON.stringify({
    pid: identity.pid,
    startedAt: new Date().toISOString(),
    ...(identity.bootId ? { bootId: identity.bootId } : {}),
    ...(identity.startTicks ? { startTicks: identity.startTicks } : {}),
  });
}

function createLock(lockPath: string, hooks: LockHooks): boolean {
  const temporary = `${lockPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, payloadFor(hooks.self()), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    linkSync(temporary, lockPath);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temp file was not created, or another writer already removed it.
    }
    if (errnoCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    unlinkSync(temporary);
  } catch {
    // The lock name already holds the content. The temp name is optional.
  }
  return true;
}

function restoreDisplaced(lockPath: string, displaced: string): void {
  try {
    linkSync(displaced, lockPath);
    try {
      unlinkSync(displaced);
    } catch {
      // The restored name is the one that matters.
    }
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      try {
        unlinkSync(displaced);
      } catch {
        // A newer lock is already in place.
      }
      return;
    }
    try {
      renameSync(displaced, lockPath);
    } catch {
      // Leave the displaced file for the operator.
    }
  }
}

function stealIfStale(lockPath: string, hooks: LockHooks): boolean {
  const existing = readExisting(lockPath);
  if (existing.kind === "missing") return true;
  if (existing.kind === "denied" || existing.kind === "unreadable") return false;
  if (!isStale(existing.lock, hooks)) return false;
  const displaced = `${lockPath}.${process.pid}.${randomBytes(6).toString("hex")}.displaced`;
  try {
    renameSync(lockPath, displaced);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return true;
    if (code === "EPERM" || code === "EACCES") return false;
    return false;
  }
  let moved: string;
  try {
    moved = readFileSync(displaced, "utf8");
  } catch (error) {
    if (errnoCode(error) === "EPERM" || errnoCode(error) === "EACCES") return false;
    return true;
  }
  if (moved !== existing.raw || !isStale(parseLock(moved), hooks)) {
    restoreDisplaced(lockPath, displaced);
    return false;
  }
  try {
    unlinkSync(displaced);
  } catch (error) {
    if (errnoCode(error) === "EPERM" || errnoCode(error) === "EACCES") return false;
  }
  return true;
}

function releaseLock(lockPath: string, hooks: LockHooks): void {
  const existing = readExisting(lockPath);
  if (existing.kind !== "data" || !existing.lock) return;
  if (!sameHolder(existing.lock, hooks.self())) return;
  const displaced = `${lockPath}.${process.pid}.${randomBytes(6).toString("hex")}.displaced`;
  try {
    renameSync(lockPath, displaced);
  } catch {
    return;
  }
  let moved: string;
  try {
    moved = readFileSync(displaced, "utf8");
  } catch {
    return;
  }
  if (moved !== existing.raw) {
    restoreDisplaced(lockPath, displaced);
    return;
  }
  const parsed = parseLock(moved);
  if (!parsed || !sameHolder(parsed, hooks.self())) {
    restoreDisplaced(lockPath, displaced);
    return;
  }
  try {
    unlinkSync(displaced);
  } catch {
    // Already removed.
  }
}

export function inspectInstanceLock(lockPath: string, hooks: LockHooks = defaultHooks): LockInspection {
  const existing = readExisting(lockPath);
  if (existing.kind === "missing") return { state: "none" };
  if (existing.kind === "denied") return { state: "alive", pid: null };
  if (existing.kind === "unreadable") return { state: "stale", pid: null };
  if (!existing.lock) return { state: "stale", pid: null };
  if (holderState(existing.lock, hooks) === "alive") return { state: "alive", pid: existing.lock.pid };
  return { state: "stale", pid: existing.lock.pid };
}

export function acquireInstanceLock(lockPath: string, hooks: LockHooks = defaultHooks): { release(): void } {
  if (createLock(lockPath, hooks)) return { release: () => releaseLock(lockPath, hooks) };
  if (!stealIfStale(lockPath, hooks) || !createLock(lockPath, hooks)) {
    const existing = readExisting(lockPath);
    const pid = existing.kind === "data" && existing.lock ? existing.lock.pid : null;
    throw new InstanceLockedError(pid);
  }
  return { release: () => releaseLock(lockPath, hooks) };
}
