import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";

type IssuerSlot = {
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
};

type PersistedOAuth = {
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  codeVerifier?: string;
  oauthState?: string;
  discoveryState?: OAuthDiscoveryState;
  authorizationServerUrl?: string;
  resourceUrl?: string;
  latestIssuer?: string;
  issuers?: Record<string, IssuerSlot>;
  revision?: number;
};

export function assertCallbackState(params: URLSearchParams, expected: string | undefined): void {
  const actual = params.get("state");
  if (
    actual === null ||
    actual.length === 0 ||
    expected === undefined ||
    expected.length === 0 ||
    actual.length !== expected.length
  ) {
    throw new Error("OAuth state mismatch");
  }
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    throw new Error("OAuth state mismatch");
  }
}

function issuersMatch(left: string, right: string): boolean {
  return (
    left === right ||
    (left.endsWith("/") && left.slice(0, -1) === right) ||
    (right.endsWith("/") && right.slice(0, -1) === left)
  );
}

const LOCK_WAIT_MS = 5_000;

function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

export class FileOAuthClientProvider implements OAuthClientProvider {
  private data: PersistedOAuth = {};
  private readonly path: string;
  private readonly metadata: OAuthClientMetadata;
  private readonly onRedirect: (authorizationUrl: URL) => void;
  private lockDepth = 0;

  constructor(
    path: string,
    metadata: OAuthClientMetadata,
    onRedirect: (authorizationUrl: URL) => void,
  ) {
    this.path = path;
    this.metadata = metadata;
    this.onRedirect = onRedirect;
    this.withLock(() => {
      this.data = this.readDocument().data;
    });
  }

  get redirectUrl(): string {
    const uri = this.metadata.redirect_uris[0];
    if (!uri) throw new Error("OAuth redirect URL is missing");
    return uri;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.metadata;
  }

  clientInformation(ctx?: OAuthClientInformationContext): StoredOAuthClientInformation | undefined {
    this.refreshMemory();
    return this.readCredential(ctx, "clientInformation");
  }

  saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.storeCredential("clientInformation", clientInformation, clientInformation.issuer ?? ctx?.issuer);
  }

  tokens(ctx?: OAuthClientInformationContext): StoredOAuthTokens | undefined {
    this.refreshMemory();
    return this.readCredential(ctx, "tokens");
  }

  saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): void {
    this.storeCredential("tokens", tokens, tokens.issuer ?? ctx?.issuer);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.commit((data) => {
      data.codeVerifier = codeVerifier;
    });
  }

  codeVerifier(): string {
    this.refreshMemory();
    if (!this.data.codeVerifier) throw new Error("OAuth code verifier is missing");
    return this.data.codeVerifier;
  }

  state(): string {
    const next = randomBytes(32).toString("base64url");
    this.commit((data) => {
      data.oauthState = next;
    });
    return next;
  }

  currentState(): string | undefined {
    this.refreshMemory();
    const value = this.data.oauthState;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.commit((data) => {
      data.discoveryState = state;
    });
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    this.refreshMemory();
    return this.data.discoveryState;
  }

  saveAuthorizationServerUrl(authorizationServerUrl: string): void {
    this.commit((data) => {
      data.authorizationServerUrl = authorizationServerUrl;
    });
  }

  saveResourceUrl(resourceUrl: string): void {
    this.commit((data) => {
      data.resourceUrl = resourceUrl;
    });
  }

  private readCredential<Kind extends "tokens" | "clientInformation">(
    ctx: OAuthClientInformationContext | undefined,
    kind: Kind,
  ): IssuerSlot[Kind] {
    if (ctx?.issuer) {
      const slot = this.slotFor(ctx.issuer);
      const value = slot?.[kind];
      if (!value) return undefined;
      const stamp = value.issuer;
      if (typeof stamp === "string" && !issuersMatch(stamp, ctx.issuer)) return undefined;
      return value;
    }
    if (this.data.latestIssuer) {
      const latest = this.slotFor(this.data.latestIssuer);
      if (latest?.[kind]) return latest[kind];
    }
    return this.data[kind];
  }

  private storeCredential(
    kind: "tokens" | "clientInformation",
    value: StoredOAuthTokens | StoredOAuthClientInformation,
    issuer: string | undefined,
  ): void {
    this.commit((data) => {
      const issuers = this.ensureMap(data);
      const key = issuer ?? data.latestIssuer;
      if (!key) {
        if (kind === "tokens") data.tokens = value as StoredOAuthTokens;
        else data.clientInformation = value as StoredOAuthClientInformation;
        return;
      }
      const slot: IssuerSlot = { ...(issuers[key] ?? {}) };
      if (kind === "tokens") slot.tokens = value as StoredOAuthTokens;
      else slot.clientInformation = value as StoredOAuthClientInformation;
      issuers[key] = slot;
      data.issuers = issuers;
      data.latestIssuer = key;
      delete data.tokens;
      delete data.clientInformation;
    });
  }

  private ensureMap(data: PersistedOAuth): Record<string, IssuerSlot> {
    if (data.issuers && Object.keys(data.issuers).length > 0) {
      return { ...data.issuers };
    }
    const issuers: Record<string, IssuerSlot> = {};
    if (data.tokens || data.clientInformation) {
      const key = data.tokens?.issuer ?? data.clientInformation?.issuer;
      if (key) {
        issuers[key] = {
          tokens: data.tokens,
          clientInformation: data.clientInformation,
        };
      }
    }
    return issuers;
  }

  private slotFor(issuer: string): IssuerSlot | undefined {
    for (const [key, slot] of Object.entries(this.data.issuers ?? {})) {
      const stamp = slot.tokens?.issuer ?? slot.clientInformation?.issuer ?? key;
      if (issuersMatch(stamp, issuer)) return slot;
    }
    if (this.data.tokens || this.data.clientInformation) {
      const stamp = this.data.tokens?.issuer ?? this.data.clientInformation?.issuer;
      if (stamp && issuersMatch(stamp, issuer)) {
        return { tokens: this.data.tokens, clientInformation: this.data.clientInformation };
      }
    }
    return undefined;
  }

  private refreshMemory(): void {
    this.withLock(() => {
      this.data = this.readDocument().data;
    });
  }

  private commit(mutate: (data: PersistedOAuth) => void): void {
    this.withLock(() => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const loaded = this.readDocument();
        mutate(loaded.data);
        const again = this.peekStamp();
        if (again.mtimeMs !== loaded.mtimeMs || again.revision !== loaded.revision) continue;
        loaded.data.revision = loaded.revision + 1;
        this.writeAtomic(loaded.data);
        this.data = loaded.data;
        return;
      }
      throw new Error("OAuth token file changed during update");
    });
  }

  private readDocument(): { data: PersistedOAuth; mtimeMs: number; revision: number } {
    let raw: string;
    let mtimeMs: number;
    try {
      const info = statSync(this.path);
      raw = readFileSync(this.path, "utf8");
      mtimeMs = info.mtimeMs;
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return { data: {}, mtimeMs: -1, revision: 0 };
      throw error;
    }
    return this.parseDocument(raw, mtimeMs);
  }

  private peekStamp(): { mtimeMs: number; revision: number } {
    try {
      const info = statSync(this.path);
      const parsed = this.parseDocument(readFileSync(this.path, "utf8"), info.mtimeMs);
      return { mtimeMs: parsed.mtimeMs, revision: parsed.revision };
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return { mtimeMs: -1, revision: 0 };
      throw error;
    }
  }

  private parseDocument(raw: string, mtimeMs: number): { data: PersistedOAuth; mtimeMs: number; revision: number } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.quarantine("invalid JSON");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.quarantine("token file must be a JSON object");
    }
    const data = parsed as PersistedOAuth;
    const revision =
      typeof data.revision === "number" && Number.isInteger(data.revision) && data.revision >= 0 ? data.revision : 0;
    return { data, mtimeMs, revision };
  }

  private quarantine(reason: string): never {
    const dest = `${this.path}.corrupt-${Date.now()}`;
    try {
      renameSync(this.path, dest);
    } catch {
      throw new Error(`OAuth token file failed to parse (${reason})`);
    }
    throw new Error(`OAuth token file failed to parse and was moved to ${dest}`);
  }

  private writeAtomic(data: PersistedOAuth): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // The temp file was not created, or another writer already removed it.
      }
      throw error;
    }
  }

  private lockPath(): string {
    return `${this.path}.lock`;
  }

  private acquireLock(): void {
    const lockPath = this.lockPath();
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    const parking = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, String(process.pid));
        } finally {
          closeSync(fd);
        }
        return;
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") throw error;
        let holder = "";
        try {
          holder = readFileSync(lockPath, "utf8");
        } catch {
          holder = "";
        }
        const pid = Number(holder.trim());
        if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Another waiter removed it.
          }
          continue;
        }
        if (Date.now() >= deadline) throw new Error("OAuth token file is locked");
        Atomics.wait(parking, 0, 0, 25);
      }
    }
  }

  private releaseLock(): void {
    try {
      const holder = readFileSync(this.lockPath(), "utf8").trim();
      if (holder !== String(process.pid)) return;
      unlinkSync(this.lockPath());
    } catch {
      // Already released.
    }
  }

  private withLock(fn: () => void): void {
    if (this.lockDepth > 0) {
      fn();
      return;
    }
    this.acquireLock();
    this.lockDepth = 1;
    try {
      fn();
    } finally {
      this.lockDepth = 0;
      this.releaseLock();
    }
  }
}
