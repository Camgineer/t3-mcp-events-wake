const WEBHOOK_PREFIX = "whsec_";
const DEFAULT_TOLERANCE_SEC = 300;

export const REAUTH_LINK_PURPOSE = "reauth";
export const REAUTH_LINK_TTL_SEC = 900;

export type HeaderSource = Headers | Record<string, string | undefined>;

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bytesToBinary(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return binary;
}

function binaryToBytes(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return btoa(bytesToBinary(bytes));
}

export function base64ToBytes(value: string): Uint8Array | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length % 4 !== 0) return undefined;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return undefined;
  try {
    return binaryToBytes(atob(trimmed));
  } catch {
    return undefined;
  }
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function base64UrlToBytes(value: string): Uint8Array | undefined {
  if (value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  return base64ToBytes(value.replaceAll("-", "+").replaceAll("_", "/") + pad);
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    bufferOf(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, bufferOf(utf8(message)));
  return new Uint8Array(signature);
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  const length = Math.max(left.length, right.length);
  let diff = left.length === right.length ? 0 : 1;
  for (let index = 0; index < length; index += 1) {
    const a = index < left.length ? (left[index] ?? 0) : 0;
    const b = index < right.length ? (right[index] ?? 0) : 0;
    diff |= a ^ b;
  }
  return diff === 0;
}

function signingKey(secret: string): Uint8Array | undefined {
  const trimmed = secret.trim();
  const encoded = trimmed.startsWith(WEBHOOK_PREFIX) ? trimmed.slice(WEBHOOK_PREFIX.length) : trimmed;
  const key = base64ToBytes(encoded);
  if (!key || key.byteLength < 24 || key.byteLength > 64) return undefined;
  return key;
}

export function generateWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${WEBHOOK_PREFIX}${bytesToBase64(bytes)}`;
}

export async function signStandardWebhook(input: {
  secret: string;
  webhookId: string;
  timestampSec: number;
  rawBody: string;
}): Promise<string> {
  const key = signingKey(input.secret);
  if (!key) throw new Error("webhook secret is not a whsec_ key");
  if (!Number.isInteger(input.timestampSec)) throw new Error("webhook timestamp must be an integer");
  const signature = await hmacSha256(key, `${input.webhookId}.${input.timestampSec}.${input.rawBody}`);
  return `v1,${bytesToBase64(signature)}`;
}

function headerValue(headers: HeaderSource, name: string): string | undefined {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const value = headers.get(name);
    return value === null ? undefined : value;
  }
  const record = headers as Record<string, string | undefined>;
  if (typeof record[name] === "string") return record[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return undefined;
}

function integerTimestamp(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^[0-9]+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return parsed;
}

export async function verifyStandardWebhook(input: {
  secret: string;
  headers: HeaderSource;
  rawBody: string;
  nowSec: number;
  toleranceSec?: number;
}): Promise<boolean> {
  const webhookId = headerValue(input.headers, "webhook-id")?.trim() ?? "";
  const timestamp = integerTimestamp(headerValue(input.headers, "webhook-timestamp"));
  const signatureHeader = headerValue(input.headers, "webhook-signature");
  const tolerance = input.toleranceSec ?? DEFAULT_TOLERANCE_SEC;
  if (webhookId.length === 0 || timestamp === undefined || signatureHeader === undefined) return false;
  if (!Number.isFinite(input.nowSec) || !Number.isFinite(tolerance) || tolerance < 0) return false;
  if (Math.abs(input.nowSec - timestamp) > tolerance) return false;
  const key = signingKey(input.secret);
  if (!key) return false;
  const expected = await hmacSha256(key, `${webhookId}.${timestamp}.${input.rawBody}`);
  let matched = false;
  for (const part of signatureHeader.trim().split(/\s+/)) {
    if (!part.startsWith("v1,")) continue;
    const actual = base64ToBytes(part.slice(3));
    if (actual && constantTimeEqual(actual, expected)) matched = true;
  }
  return matched;
}

type LinkPayload = {
  purpose: string;
  exp: number;
};

export async function signedLinkToken(input: {
  secret: string;
  purpose: string;
  expSec: number;
}): Promise<string> {
  if (!Number.isInteger(input.expSec)) throw new Error("link expiry must be an integer");
  const payload = bytesToBase64Url(utf8(JSON.stringify({ purpose: input.purpose, exp: input.expSec } satisfies LinkPayload)));
  const signature = await hmacSha256(utf8(input.secret), payload);
  return `${payload}.${bytesToBase64Url(signature)}`;
}

export async function verifySignedLinkToken(input: {
  secret: string;
  token: string;
  purpose: string;
  nowSec: number;
}): Promise<boolean> {
  const parts = input.token.split(".");
  if (parts.length !== 2) return false;
  const payload = parts[0] ?? "";
  const presented = parts[1] ?? "";
  if (payload.length === 0 || presented.length === 0) return false;
  const actual = base64UrlToBytes(presented);
  if (!actual) return false;
  const expected = await hmacSha256(utf8(input.secret), payload);
  if (!constantTimeEqual(actual, expected)) return false;
  const decoded = base64UrlToBytes(payload);
  if (!decoded) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(decoded)) as unknown;
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (record.purpose !== input.purpose) return false;
  if (typeof record.exp !== "number" || !Number.isInteger(record.exp)) return false;
  if (!Number.isFinite(input.nowSec) || input.nowSec > record.exp) return false;
  return true;
}
