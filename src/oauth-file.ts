import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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

export class FileOAuthClientProvider implements OAuthClientProvider {
  private data: PersistedOAuth = {};
  private readonly path: string;
  private readonly metadata: OAuthClientMetadata;
  private readonly onRedirect: (authorizationUrl: URL) => void;

  constructor(
    path: string,
    metadata: OAuthClientMetadata,
    onRedirect: (authorizationUrl: URL) => void,
  ) {
    this.path = path;
    this.metadata = metadata;
    this.onRedirect = onRedirect;
    this.data = this.load();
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
    return this.readCredential(ctx, "clientInformation");
  }

  saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.storeCredential("clientInformation", clientInformation, clientInformation.issuer ?? ctx?.issuer);
  }

  tokens(ctx?: OAuthClientInformationContext): StoredOAuthTokens | undefined {
    return this.readCredential(ctx, "tokens");
  }

  saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): void {
    this.storeCredential("tokens", tokens, tokens.issuer ?? ctx?.issuer);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.data.codeVerifier = codeVerifier;
    this.persist();
  }

  codeVerifier(): string {
    if (!this.data.codeVerifier) throw new Error("OAuth code verifier is missing");
    return this.data.codeVerifier;
  }

  state(): string {
    const next = randomBytes(32).toString("base64url");
    this.data.oauthState = next;
    this.persist();
    return next;
  }

  currentState(): string | undefined {
    const value = this.data.oauthState;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.data.discoveryState = state;
    this.persist();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.data.discoveryState;
  }

  saveAuthorizationServerUrl(authorizationServerUrl: string): void {
    this.data.authorizationServerUrl = authorizationServerUrl;
    this.persist();
  }

  saveResourceUrl(resourceUrl: string): void {
    this.data.resourceUrl = resourceUrl;
    this.persist();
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
    const issuers = this.ensureMap();
    const key = issuer ?? this.data.latestIssuer;
    if (!key) {
      if (kind === "tokens") this.data.tokens = value as StoredOAuthTokens;
      else this.data.clientInformation = value as StoredOAuthClientInformation;
      this.persist();
      return;
    }
    const slot: IssuerSlot = { ...(issuers[key] ?? {}) };
    if (kind === "tokens") slot.tokens = value as StoredOAuthTokens;
    else slot.clientInformation = value as StoredOAuthClientInformation;
    issuers[key] = slot;
    this.data.issuers = issuers;
    this.data.latestIssuer = key;
    delete this.data.tokens;
    delete this.data.clientInformation;
    this.persist();
  }

  private ensureMap(): Record<string, IssuerSlot> {
    if (this.data.issuers && Object.keys(this.data.issuers).length > 0) {
      return { ...this.data.issuers };
    }
    const issuers: Record<string, IssuerSlot> = {};
    if (this.data.tokens || this.data.clientInformation) {
      const key = this.data.tokens?.issuer ?? this.data.clientInformation?.issuer;
      if (key) {
        issuers[key] = {
          tokens: this.data.tokens,
          clientInformation: this.data.clientInformation,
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

  private load(): PersistedOAuth {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as PersistedOAuth;
      }
    } catch {
      return {};
    }
    return {};
  }

  private persist(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(this.data), { mode: 0o600 });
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
}
