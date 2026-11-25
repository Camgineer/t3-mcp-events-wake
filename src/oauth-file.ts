import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";

type PersistedOAuth = {
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  authorizationServerUrl?: string;
  resourceUrl?: string;
};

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

  clientInformation(
    _ctx?: OAuthClientInformationContext,
  ): StoredOAuthClientInformation | undefined {
    return this.data.clientInformation;
  }

  saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    _ctx?: OAuthClientInformationContext,
  ): void {
    this.data.clientInformation = clientInformation;
    this.persist();
  }

  tokens(_ctx?: OAuthClientInformationContext): StoredOAuthTokens | undefined {
    return this.data.tokens;
  }

  saveTokens(tokens: StoredOAuthTokens, _ctx?: OAuthClientInformationContext): void {
    this.data.tokens = tokens;
    this.persist();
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
    writeFileSync(this.path, JSON.stringify(this.data), { mode: 0o600 });
    chmodSync(this.path, 0o600);
  }
}
