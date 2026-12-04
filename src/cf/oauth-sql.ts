import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";

import { bytesToBase64Url, constantTimeEqual } from "../standard-webhooks.ts";
import type { SqlStore } from "./sql-store.ts";

const OAUTH_KEY = "oauth";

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
  if (actual === null || actual.length === 0 || expected === undefined || expected.length === 0) {
    throw new Error("OAuth state mismatch");
  }
  const actualBytes = new TextEncoder().encode(actual);
  const expectedBytes = new TextEncoder().encode(expected);
  if (!constantTimeEqual(actualBytes, expectedBytes)) throw new Error("OAuth state mismatch");
}

function issuersMatch(left: string, right: string): boolean {
  return (
    left === right ||
    (left.endsWith("/") && left.slice(0, -1) === right) ||
    (right.endsWith("/") && right.slice(0, -1) === left)
  );
}

function randomState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export class SqlOAuthClientProvider implements OAuthClientProvider {
  private data: PersistedOAuth = {};
  private readonly store: SqlStore;
  private readonly metadata: OAuthClientMetadata;
  private readonly onRedirect: (authorizationUrl: URL) => void;

  constructor(store: SqlStore, metadata: OAuthClientMetadata, onRedirect: (authorizationUrl: URL) => void) {
    this.store = store;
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
    this.data = this.load();
    return this.readCredential(ctx, "clientInformation");
  }

  saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): void {
    this.data = this.load();
    this.storeCredential("clientInformation", clientInformation, clientInformation.issuer ?? ctx?.issuer);
  }

  tokens(ctx?: OAuthClientInformationContext): StoredOAuthTokens | undefined {
    this.data = this.load();
    return this.readCredential(ctx, "tokens");
  }

  saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): void {
    this.data = this.load();
    this.storeCredential("tokens", tokens, tokens.issuer ?? ctx?.issuer);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.data = this.load();
    this.data.codeVerifier = codeVerifier;
    this.persist();
  }

  codeVerifier(): string {
    this.data = this.load();
    if (!this.data.codeVerifier) throw new Error("OAuth code verifier is missing");
    return this.data.codeVerifier;
  }

  state(): string {
    this.data = this.load();
    const next = randomState();
    this.data.oauthState = next;
    this.persist();
    return next;
  }

  currentState(): string | undefined {
    this.data = this.load();
    const value = this.data.oauthState;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  clearOAuthState(): void {
    this.data = this.load();
    delete this.data.oauthState;
    this.persist();
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.data = this.load();
    this.data.discoveryState = state;
    this.persist();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    this.data = this.load();
    return this.data.discoveryState;
  }

  saveAuthorizationServerUrl(authorizationServerUrl: string): void {
    this.data = this.load();
    this.data.authorizationServerUrl = authorizationServerUrl;
    this.persist();
  }

  saveResourceUrl(resourceUrl: string): void {
    this.data = this.load();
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
    const raw = this.store.getKv(OAUTH_KEY);
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as PersistedOAuth;
      }
    } catch {
      return {};
    }
    return {};
  }

  private persist(): void {
    this.store.setKv(OAUTH_KEY, JSON.stringify(this.data));
  }
}
