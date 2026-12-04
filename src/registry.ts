import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { Registration } from "./domain.ts";

export type RegistryFile = {
  schemaVersion: 1;
  updatedAt: string;
  destinationHint: "configured in the Grok Bot routine prompt, not in this file";
  registrations: Array<{
    environmentId: string;
    threadId: string;
    runId: string | null;
    projectId: string | null;
    title: string | null;
    link: string | null;
    chatId: string | null;
    conversationId: string | null;
    sessionId: string | null;
    replyTo: string | null;
    webhookTarget: string | null;
    registeredAt: string;
    lastEventType: Registration["lastEventType"];
    lastEventId: string | null;
    lastKnownStatus: Registration["lastKnownStatus"];
    lastOutcome: Registration["lastOutcome"];
    lastNoticeClass: Registration["lastNoticeClass"];
  }>;
};

export function registryDocument(registrations: readonly Registration[], updatedAt: string): RegistryFile {
  return {
    schemaVersion: 1,
    updatedAt,
    destinationHint: "configured in the Grok Bot routine prompt, not in this file",
    registrations: registrations.map((registration) => ({
      environmentId: registration.environmentId,
      threadId: registration.threadId,
      runId: registration.runId,
      projectId: registration.projectId,
      title: registration.title,
      link: registration.link,
      chatId: registration.chatId,
      conversationId: registration.conversationId,
      sessionId: registration.sessionId,
      replyTo: registration.replyTo,
      webhookTarget: registration.webhookTarget,
      registeredAt: registration.registeredAt,
      lastEventType: registration.lastEventType,
      lastEventId: registration.lastEventId,
      lastKnownStatus: registration.lastKnownStatus,
      lastOutcome: registration.lastOutcome,
      lastNoticeClass: registration.lastNoticeClass,
    })),
  };
}

function registrationJson(registrations: readonly Registration[]): string {
  return JSON.stringify(registryDocument(registrations, "").registrations);
}

function sameRegistrations(path: string, registrations: readonly Registration[]): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const existing = (parsed as { registrations?: unknown }).registrations;
    return JSON.stringify(existing) === registrationJson(registrations);
  } catch {
    return false;
  }
}

export function writeRegistry(path: string, registrations: readonly Registration[], updatedAt: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (sameRegistrations(path, registrations)) {
    try {
      if ((statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
    } catch {
      // A missing file falls through to the rewrite below on the next call.
    }
    return;
  }
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const body = `${JSON.stringify(registryDocument(registrations, updatedAt), null, 2)}\n`;
  try {
    writeFileSync(temporary, body, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temp file was not created, or another writer already removed it.
    }
    throw error;
  }
}
