import { base64UrlToBytes, bytesToBase64Url, constantTimeEqual } from "../standard-webhooks.ts";

export const SETUP_COOKIE_NAME = "t3_wake_session";

const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_BITS = 256;

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function hexToBytes(hex: string): Uint8Array | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    const parsed = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    if (!Number.isInteger(parsed)) return undefined;
    bytes[index] = parsed;
  }
  return bytes;
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function derivePbkdf2(password: string, salt: Uint8Array, iterations: number, bits: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", bufferOf(new TextEncoder().encode(password)), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: bufferOf(salt), iterations },
    key,
    bits,
  );
  return new Uint8Array(derived);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derivePbkdf2(password, salt, PBKDF2_ITERATIONS, PBKDF2_BITS);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4) return false;
  const algorithm = parts[0];
  const iterationsRaw = parts[1];
  const saltHex = parts[2];
  const hashHex = parts[3];
  if (algorithm !== "pbkdf2_sha256" || iterationsRaw === undefined || saltHex === undefined || hashHex === undefined) {
    return false;
  }
  if (!/^[0-9]+$/.test(iterationsRaw)) return false;
  const iterations = Number(iterationsRaw);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1_000_000) return false;
  const salt = hexToBytes(saltHex);
  const expected = hexToBytes(hashHex);
  if (!salt || !expected || salt.byteLength < 8 || salt.byteLength > 64 || expected.byteLength < 16 || expected.byteLength > 64) {
    return false;
  }
  const actual = await derivePbkdf2(password, salt, iterations, expected.byteLength * 8);
  return constantTimeEqual(actual, expected);
}

export async function secretEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  const [a, b] = await Promise.all([digest(left), digest(right)]);
  return constantTimeEqual(a, b);
}

export function isHttpsNoUserinfo(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
}

export function setupCookie(token: string, maxAge: number): string {
  return `${SETUP_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

export function clearSetupCookie(): string {
  return `${SETUP_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", bufferOf(utf8(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, bufferOf(utf8(message)));
  return new Uint8Array(signature);
}

// HMAC-SHA256(secret, purpose) as hex. Callers use that hex string as the next HMAC key.
export async function derivePurposeKey(secret: string, purpose: string): Promise<string> {
  if (secret.length === 0) return "";
  return bytesToHex(await hmacSha256(secret, purpose));
}

export async function signSetupSession(input: { secret: string; expSec: number; epoch: number }): Promise<string> {
  if (!Number.isInteger(input.expSec) || !Number.isInteger(input.epoch) || input.epoch < 0) {
    throw new Error("session expiry and epoch must be integers");
  }
  const payload = bytesToBase64Url(
    utf8(JSON.stringify({ purpose: "setup_session", exp: input.expSec, epoch: input.epoch })),
  );
  const signature = await hmacSha256(input.secret, payload);
  return `${payload}.${bytesToBase64Url(signature)}`;
}

export async function verifySetupSession(input: {
  secret: string;
  token: string;
  nowSec: number;
}): Promise<{ ok: true; epoch: number } | { ok: false }> {
  if (input.secret.length === 0 || input.token.length === 0 || input.token.length > 4096) return { ok: false };
  const parts = input.token.split(".");
  if (parts.length !== 2) return { ok: false };
  const payload = parts[0] ?? "";
  const presented = parts[1] ?? "";
  if (payload.length === 0 || presented.length === 0) return { ok: false };
  const actual = base64UrlToBytes(presented);
  if (!actual) return { ok: false };
  const expected = await hmacSha256(input.secret, payload);
  if (!constantTimeEqual(actual, expected)) return { ok: false };
  const decoded = base64UrlToBytes(payload);
  if (!decoded) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(decoded)) as unknown;
  } catch {
    return { ok: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  const record = parsed as Record<string, unknown>;
  if (record.purpose !== "setup_session") return { ok: false };
  if (typeof record.exp !== "number" || !Number.isInteger(record.exp)) return { ok: false };
  if (!Number.isFinite(input.nowSec) || input.nowSec > record.exp) return { ok: false };
  if (typeof record.epoch !== "number" || !Number.isInteger(record.epoch) || record.epoch < 0) return { ok: false };
  return { ok: true, epoch: record.epoch };
}

export function parseCookie(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) !== name) continue;
    const raw = trimmed.slice(eq + 1);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}
