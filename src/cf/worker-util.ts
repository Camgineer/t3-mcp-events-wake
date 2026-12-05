import type { SubscriptionRow } from "./sql-store.ts";

const PLACEHOLDER_ENVIRONMENT_ID = "00000000-0000-4000-8000-000000000000";

export function json(body: unknown, status = 200, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

export function isPlaceholderUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0) return true;
  try {
    return new URL(trimmed).hostname.endsWith(".example.invalid");
  } catch {
    return false;
  }
}

export function isPlaceholderUuid(id: string): boolean {
  const trimmed = id.trim();
  if (trimmed.length === 0) return true;
  return trimmed.toLowerCase() === PLACEHOLDER_ENVIRONMENT_ID;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  const raw = await request.text();
  if (raw.length > 65_536) return undefined;
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

export function subscriptionLive(row: SubscriptionRow, nowMs: number): boolean {
  if (!row.expiresAt) return true;
  const expires = Date.parse(row.expiresAt);
  if (Number.isNaN(expires)) return true;
  return expires > nowMs;
}

export function targetLabel(name: string | null): string {
  return name && name.length > 0 ? name : "default";
}
