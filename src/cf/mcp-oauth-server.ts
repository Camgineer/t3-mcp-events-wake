// Workers-safe MCP OAuth 2.1 authorization server.
// Storage is injected so this file stays free of D1 and node: imports.
import { derivePurposeKey, isHttpsNoUserinfo, randomHex } from "./auth-crypto.ts";
import { base64UrlToBytes, bytesToBase64Url, constantTimeEqual } from "../standard-webhooks.ts";

export const MCP_OAUTH_ACCESS_TTL_SEC = 60 * 60;
export const MCP_OAUTH_REFRESH_TTL_SEC = 180 * 24 * 3600;
export const MCP_OAUTH_CODE_TTL_SEC = 120;
export const MCP_OAUTH_MAX_CLIENTS = 64;
export const MCP_OAUTH_DEFAULT_SCOPE = "mcp";
export const MCP_OAUTH_REGISTER_LIMIT = 96;
export const MCP_OAUTH_REGISTER_WINDOW_MS = 10 * 60 * 1000;
const CONSENT_PURPOSE = "mcp_oauth_consent";

const CONSENT_TTL_SEC = 5 * 60;
const MAX_REDIRECT_URIS = 8;
const MAX_CLIENT_NAME = 120;
const MAX_REDIRECT_LENGTH = 2048;
const MAX_STATE_LENGTH = 1024;
const MAX_BODY_CHARS = 64 * 1024;
const MAX_BEARER_CHARS = 512;
const TARGET_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CUSTOM_SCHEME = /^[a-z][a-z0-9+.-]{1,31}:$/i;
const DANGEROUS_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
const OPENID_CONFIGURATION_PATH = "/.well-known/openid-configuration";
// Omit form-action: Chromium applies form-action to the entire 302 redirect chain of a POST form,
// which silently blocks OAuth redirects to cross-origin or custom-scheme redirect_uris.
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

export type OAuthClientRecord = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
  lastUsedAt: number;
};

export type OAuthAuthCodeRecord = {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | null;
  scope: string;
  expiresAt: number;
  createdAt: number;
};

export type OAuthTokenRecord = {
  tokenId: string;
  tokenHash: string;
  clientId: string;
  clientName: string;
  scope: string;
  resource: string | null;
  expiresAt: number;
  createdAt: number;
  lastUsedAt: number;
  familyId?: string | null;
};

export type OAuthRefreshRecord = {
  tokenId: string;
  tokenHash: string;
  clientId: string;
  clientName: string;
  scope: string;
  resource: string | null;
  expiresAt: number;
  createdAt: number;
  familyId?: string | null;
};

export type OAuthSpentRecord = {
  tokenHash: string;
  kind: "code" | "refresh";
  clientId: string;
  familyId: string | null;
  expiresAt?: number | null;
};

export type RegistrationSlot = { allowed: true } | { allowed: false; retryAfterSec: number };

export interface McpOAuthStore {
  saveMcpOAuthClient(client: OAuthClientRecord): void;
  getMcpOAuthClient(clientId: string): OAuthClientRecord | undefined;
  listMcpOAuthClients(): OAuthClientRecord[];
  deleteMcpOAuthClient(clientId: string): boolean;
  saveMcpOAuthCode(record: OAuthAuthCodeRecord): void;
  consumeMcpOAuthCode(codeHash: string, nowMs: number): OAuthAuthCodeRecord | undefined;
  saveMcpOAuthToken(record: OAuthTokenRecord): void;
  getMcpOAuthTokenByHash(tokenHash: string): OAuthTokenRecord | undefined;
  touchMcpOAuthToken(tokenId: string, nowMs: number): void;
  listMcpOAuthTokens(): OAuthTokenRecord[];
  revokeMcpOAuthToken(tokenId: string): boolean;
  revokeMcpOAuthTokenByHash(tokenHash: string): boolean;
  revokeMcpOAuthTokensByClient(clientId: string): number;
  saveMcpOAuthRefresh(record: OAuthRefreshRecord): void;
  consumeMcpOAuthRefresh(tokenHash: string, nowMs: number): OAuthRefreshRecord | undefined;
  revokeMcpOAuthRefreshByHash(tokenHash: string): boolean;
  revokeMcpOAuthRefreshesByClient(clientId: string): number;
  listMcpOAuthRefreshes(): OAuthRefreshRecord[];
  noteMcpOAuthSpent(record: OAuthSpentRecord): void;
  findMcpOAuthSpent(tokenHash: string): OAuthSpentRecord | undefined;
  revokeMcpOAuthFamily(clientId: string, familyId: string): void;
  consumeRegistrationSlot(nowMs: number): RegistrationSlot;
  pruneExpiredMcpOAuth(nowMs: number): void;
}

export type SetupPasswordResult =
  | { ok: true; setCookie?: string }
  | { ok: false; lockedRetryAfterSec?: number };

export type McpOAuthHandlerOptions = {
  request: Request;
  url: URL;
  publicBaseUrl: string;
  proxyEnabled: boolean;
  store: McpOAuthStore;
  nowMs: number;
  isSetupInitialized: boolean;
  isSetupAuthorized: () => Promise<boolean>;
  verifySetupPassword: (password: string) => Promise<SetupPasswordResult>;
  csrfSecret: () => string;
  denyTools: readonly string[];
  extraTargets?: readonly string[];
  consentWake?: ConsentWake;
  log?: (line: string) => void;
};

export type ConsentWakeDraft = {
  kind: string;
  url: string;
  secret: string;
  chatId: string;
  test: boolean;
};

export type ConsentWakeSave =
  | { ok: true; skipped: true }
  | { ok: true; name: string; test: boolean }
  | { ok: false; error: string };

export type ConsentWake = {
  bound(clientId: string): boolean;
  save(clientId: string, clientName: string, draft: ConsentWakeDraft): Promise<ConsentWakeSave>;
  test(name: string): Promise<{ outcome: "accepted" | "failed" | "unresolved"; status?: number }>;
};

export type McpOAuthAccessCheck =
  | { valid: true; tokenId: string; clientId: string; clientName: string; resource: string | null }
  | { valid: false };

type OAuthRoute =
  | { kind: "protected-resource"; target: string | null }
  | { kind: "authorization-server" }
  | { kind: "register" }
  | { kind: "authorize" }
  | { kind: "token" }
  | { kind: "revoke" };

type TokenRequest =
  | {
      kind: "authorization_code";
      code: string;
      clientId: string;
      redirectUri: string;
      codeVerifier: string;
      resource: string;
    }
  | { kind: "refresh_token"; refreshToken: string; clientId: string }
  | { kind: "unsupported" }
  | { kind: "invalid" };

type ConsentDecision = "approve" | "deny";

type PasswordOutcome =
  | { kind: "ok"; setCookie?: string }
  | { kind: "locked"; retryAfterSec: number }
  | { kind: "rejected" };

type ConsentTicket = {
  v: 1;
  iss: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  resource: string;
  scope: string;
  expSec: number;
};

type PageCopy = {
  lang: "en" | "zh";
  title: string;
  kicker: string;
  heading: string;
  asking: string;
  clientLabel: string;
  endpointLabel: string;
  denyLabel: string;
  denyEmpty: string;
  routesLabel: string;
  passwordLabel: string;
  approve: string;
  approveLogin: string;
  deny: string;
  badPassword: string;
  locked: (seconds: number) => string;
  rejectedTitle: string;
  rejectedBody: string;
  csrfTitle: string;
  csrfBody: string;
  originTitle: string;
  originBody: string;
  handoffApprovedTitle: string;
  handoffApprovedBody: string;
  handoffDeniedTitle: string;
  handoffDeniedBody: string;
  handoffButton: string;
  handoffCloseHint: string;
  sendsToLabel: string;
  wakeTitle: string;
  wakeHint: string;
  wakeKindLabel: string;
  wakeUrlLabel: string;
  wakeSecretLabel: string;
  wakeChatLabel: string;
  wakeTestLabel: string;
  wakeKindBearer: string;
  wakeKindNtfy: string;
  wakeKindDiscord: string;
  wakeKindSlack: string;
  wakeKindFeishu: string;
  wakeKindTelegram: string;
  wakeUrlError: string;
  wakeSecretError: string;
  wakeChatError: string;
  wakeKindError: string;
  wakeLimitError: string;
  wakeInvalid: string;
  wakeSaved: string;
  wakeTestAccepted: string;
  wakeTestFailed: string;
  wakeTestUnresolved: string;
};

const ENGLISH: PageCopy = {
  lang: "en",
  title: "Authorize MCP client",
  kicker: "MCP access",
  heading: "Allow this client to connect?",
  asking: "is asking to connect and call MCP tools on this server.",
  clientLabel: "Client",
  endpointLabel: "MCP endpoint",
  denyLabel: "Blocked tools",
  denyEmpty: "None",
  routesLabel: "Named routes",
  passwordLabel: "Setup password",
  approve: "Approve",
  approveLogin: "Sign in & Approve",
  deny: "Deny",
  badPassword: "Incorrect password.",
  locked: (seconds) => `Too many attempts. Try again in ${seconds}s.`,
  rejectedTitle: "Authorization request rejected",
  rejectedBody: "This authorization request was rejected. The client or redirect URI is not registered.",
  csrfTitle: "Consent could not be confirmed",
  csrfBody: "Consent could not be confirmed. Reload the authorization page and try again.",
  originTitle: "Request origin was rejected",
  originBody: "The request origin was rejected.",
  handoffApprovedTitle: "Approved — returning to client",
  handoffApprovedBody: "Connection approved. Returning to the client now. If it did not open automatically, click the button below.",
  handoffDeniedTitle: "Denied — returning to client",
  handoffDeniedBody: "Connection denied. Returning to the client now. If it did not open automatically, click the button below.",
  handoffButton: "Open client",
  handoffCloseHint: "You can close this tab once the client confirms it is connected.",
  sendsToLabel: "Sends the sign-in result to:",
  wakeTitle: "Where should this bot's wakes go?",
  wakeHint: "Optional. Leave this blank to approve access only. The secret is saved on this server and is not sent back to the bot.",
  wakeKindLabel: "Kind",
  wakeUrlLabel: "Webhook URL",
  wakeSecretLabel: "Secret",
  wakeChatLabel: "Telegram chat ID",
  wakeTestLabel: "Send a test wake",
  wakeKindBearer: "Grok Bot Routine / Bearer webhook",
  wakeKindNtfy: "ntfy",
  wakeKindDiscord: "Discord",
  wakeKindSlack: "Slack",
  wakeKindFeishu: "Feishu",
  wakeKindTelegram: "Telegram",
  wakeUrlError: "Use an https URL with no username or password.",
  wakeSecretError: "Enter a non-empty secret.",
  wakeChatError: "Telegram needs a chat ID.",
  wakeKindError: "Choose a wake method.",
  wakeLimitError: "Too many wake methods are already saved.",
  wakeInvalid: "That wake method could not be saved.",
  wakeSaved: "Wake method saved.",
  wakeTestAccepted: "Test wake accepted.",
  wakeTestFailed: "Wake method saved, but the test wake failed.",
  wakeTestUnresolved: "Wake method saved, but the test wake could not be sent.",
};

const CHINESE: PageCopy = {
  lang: "zh",
  title: "授权 MCP 客户端",
  kicker: "MCP 访问",
  heading: "允许此客户端连接？",
  asking: "请求连接并调用此服务器上的 MCP 工具。",
  clientLabel: "客户端",
  endpointLabel: "MCP 端点",
  denyLabel: "已拒绝的工具",
  denyEmpty: "无",
  routesLabel: "命名路由",
  passwordLabel: "设置密码",
  approve: "允许连接",
  approveLogin: "登录并允许",
  deny: "拒绝",
  badPassword: "密码不正确。",
  locked: (seconds) => `尝试次数过多，请 ${seconds} 秒后再试。`,
  rejectedTitle: "授权请求已被拒绝",
  rejectedBody: "授权请求已被拒绝。客户端或重定向地址未注册。",
  csrfTitle: "无法确认授权",
  csrfBody: "无法确认授权。请重新打开授权页面后再试。",
  originTitle: "请求来源已被拒绝",
  originBody: "请求来源已被拒绝。",
  handoffApprovedTitle: "已批准，正在返回客户端",
  handoffApprovedBody: "已批准连接，正在返回客户端。如果没有自动跳转或弹出应用，请点击下方按钮。",
  handoffDeniedTitle: "已拒绝，正在返回客户端",
  handoffDeniedBody: "已拒绝连接，正在返回客户端。如果没有自动返回，请点击下方按钮。",
  handoffButton: "返回客户端",
  handoffCloseHint: "客户端提示连接完成后，你可以关闭此标签页。",
  sendsToLabel: "登录结果将发送到：",
  wakeTitle: "这个机器人的唤醒发到哪里？",
  wakeHint: "可选。留空则只批准访问。密钥只保存在这台服务器上，不会回传给机器人。",
  wakeKindLabel: "类型",
  wakeUrlLabel: "Webhook 地址",
  wakeSecretLabel: "密钥",
  wakeChatLabel: "Telegram 聊天 ID",
  wakeTestLabel: "发送测试唤醒",
  wakeKindBearer: "Grok Bot Routine / Bearer Webhook",
  wakeKindNtfy: "ntfy",
  wakeKindDiscord: "Discord",
  wakeKindSlack: "Slack",
  wakeKindFeishu: "飞书",
  wakeKindTelegram: "Telegram",
  wakeUrlError: "请使用不含用户名或密码的 https 地址。",
  wakeSecretError: "请填写非空密钥。",
  wakeChatError: "Telegram 需要聊天 ID。",
  wakeKindError: "请选择一种唤醒方式。",
  wakeLimitError: "已保存的唤醒方式过多。",
  wakeInvalid: "无法保存该唤醒方式。",
  wakeSaved: "已保存唤醒方式。",
  wakeTestAccepted: "测试唤醒已接受。",
  wakeTestFailed: "唤醒方式已保存，但测试唤醒失败。",
  wakeTestUnresolved: "唤醒方式已保存，但测试唤醒无法发送。",
};

const PAGE_STYLE = `:root {
  color-scheme: light dark;
  --bg: #f4f6f8;
  --card: #ffffff;
  --text: #14202b;
  --muted: #526170;
  --line: #d5dde5;
  --input-border: #767676;
  --accent: #0b6e4f;
  --accent-text: #ffffff;
  --danger: #9f1239;
  --input: #ffffff;
  accent-color: #0b6e4f;
  background: var(--bg);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 1rem;
  line-height: 1.5;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0e141b;
    --card: #18222d;
    --text: #e8eef5;
    --muted: #a8b6c4;
    --line: #2c3b4a;
    --input-border: #8aa0b4;
    --accent: #3ddc97;
    --accent-text: #06281c;
    --danger: #ff8b8b;
    --input: #0e141b;
    accent-color: #3ddc97;
  }
}
@supports (color: light-dark(white, black)) {
  :root {
    --bg: light-dark(#f4f6f8, #0e141b);
    --card: light-dark(#ffffff, #18222d);
    --text: light-dark(#14202b, #e8eef5);
    --muted: light-dark(#526170, #a8b6c4);
    --line: light-dark(#d5dde5, #2c3b4a);
    --input-border: light-dark(#767676, #8aa0b4);
    --accent: light-dark(#0b6e4f, #3ddc97);
    --accent-text: light-dark(#ffffff, #06281c);
    --danger: light-dark(#9f1239, #ff8b8b);
    --input: light-dark(#ffffff, #0e141b);
    accent-color: light-dark(#0b6e4f, #3ddc97);
  }
}
* { box-sizing: border-box; }
body { margin: 0; }
main { max-inline-size: 34rem; margin-inline: auto; padding: 1.5rem 1rem 3rem; }
h1 { font-size: 1.6rem; line-height: 1.2; margin-block: 0 0.75rem; }
h2 { font-size: 1.2rem; line-height: 1.3; margin-block: 1.5rem 0.5rem; }
p, dd { margin-block: 0; }
.kicker { color: var(--muted); font-size: 0.85rem; letter-spacing: 0.04em; text-transform: uppercase; margin-block-end: 0.5rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 0.75rem; padding: 1rem; }
dl { margin-block: 1rem 0; }
dl div { margin-block-end: 0.75rem; }
dt { color: var(--muted); font-size: 0.85rem; }
dd, code { overflow-wrap: anywhere; }
.field { margin-block: 1rem; }
.field label { display: block; margin-block-end: 0.25rem; }
input[type="password"], input[type="url"], input[type="text"], select, button { font: inherit; font-size: max(1rem, 1em); min-block-size: 3rem; }
input[type="password"], input[type="url"], input[type="text"], select {
  inline-size: 100%;
  padding-inline: 0.75rem;
  border: 1px solid var(--input-border);
  border-radius: 0.5rem;
  background: var(--input);
  color: var(--text);
}
.wake { margin-block: 1rem; }
.wake summary { cursor: pointer; min-block-size: 3rem; display: flex; align-items: center; }
.check { display: flex; gap: 0.5rem; align-items: center; min-block-size: 3rem; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
button, a.btn { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; font: inherit; font-size: max(1rem, 1em); min-block-size: 3rem; padding-inline: 1rem; border-radius: 0.5rem; border: 1px solid transparent; cursor: pointer; }
button.primary, a.btn.primary { background: var(--accent); color: var(--accent-text); }
button.ghost { background: transparent; color: var(--text); border-color: var(--line); }
button:focus-visible, input:focus-visible, a:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.error { color: var(--danger); font-weight: 650; margin-block-end: 1rem; }
.hint { color: var(--muted); font-size: 0.9rem; margin-block-start: 0.75rem; }
a { color: var(--accent); }
`;

function assertNever(value: never): never {
  throw new Error(`unexpected value ${JSON.stringify(value)}`);
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function mediaType(value: string | null): string {
  if (!value) return "";
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function unixSeconds(nowMs: number): number {
  return Math.floor(nowMs / 1000);
}

function prefersChinese(request: Request): boolean {
  const header = request.headers.get("accept-language") ?? "";
  return header.trim().toLowerCase().startsWith("zh");
}

function copyFor(request: Request): PageCopy {
  return prefersChinese(request) ? CHINESE : ENGLISH;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bufferOf(utf8(value)));
  return bytesToHex(new Uint8Array(digest));
}

export async function pkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bufferOf(utf8(verifier)));
  return bytesToBase64Url(new Uint8Array(digest));
}

function mcpResourceSuffix(pathname: string): string {
  if (pathname === "/mcp") return "/mcp";
  if (!pathname.startsWith("/mcp/")) return "";
  const target = pathname.slice("/mcp/".length);
  if (!TARGET_NAME.test(target)) return "";
  return `/mcp/${target}`;
}

export function buildMcpWwwAuthenticate(publicBaseUrl: string, pathname: string): string {
  if (!isHttpsNoUserinfo(publicBaseUrl)) return "Bearer";
  const origin = new URL(publicBaseUrl).origin;
  return `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_PATH}${mcpResourceSuffix(pathname)}"`;
}

function parseRoute(pathname: string): OAuthRoute | undefined {
  if (pathname === PROTECTED_RESOURCE_PATH || pathname === `${PROTECTED_RESOURCE_PATH}/mcp`) {
    return { kind: "protected-resource", target: null };
  }
  const targetPrefix = `${PROTECTED_RESOURCE_PATH}/mcp/`;
  if (pathname.startsWith(targetPrefix)) {
    const target = pathname.slice(targetPrefix.length);
    if (!TARGET_NAME.test(target)) return undefined;
    return { kind: "protected-resource", target };
  }
  if (pathname === AUTHORIZATION_SERVER_PATH || pathname === OPENID_CONFIGURATION_PATH) {
    return { kind: "authorization-server" };
  }
  if (pathname === "/mcp-oauth/register") return { kind: "register" };
  if (pathname === "/mcp-oauth/authorize") return { kind: "authorize" };
  if (pathname === "/mcp-oauth/token") return { kind: "token" };
  if (pathname === "/mcp-oauth/revoke") return { kind: "revoke" };
  return undefined;
}

export function isMcpOAuthPath(pathname: string): boolean {
  return parseRoute(pathname) !== undefined;
}

function resolveIssuer(publicBaseUrl: string, requestUrl: URL): string {
  if (!isHttpsNoUserinfo(publicBaseUrl)) return requestUrl.origin;
  return new URL(publicBaseUrl).origin;
}

function corsHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "authorization, content-type, mcp-protocol-version");
  return headers;
}

function json(body: unknown, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function methodNotAllowed(allow: string, cors: boolean): Response {
  const headers = cors ? corsHeaders() : new Headers();
  headers.set("allow", allow);
  return json({ error: "method_not_allowed" }, 405, headers);
}

function tokenJson(body: unknown, status: number): Response {
  const headers = corsHeaders();
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  return json(body, status, headers);
}

function routeAllowsCors(route: OAuthRoute): boolean {
  switch (route.kind) {
    case "protected-resource":
    case "authorization-server":
    case "register":
    case "token":
    case "revoke":
      return true;
    case "authorize":
      return false;
    default:
      return assertNever(route);
  }
}

function isValidRedirectUri(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REDIRECT_LENGTH) return false;
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") return false;
  const protocol = parsed.protocol.toLowerCase();
  if (DANGEROUS_SCHEMES.has(protocol)) return false;
  if (protocol === "https:") return parsed.hostname.length > 0;
  if (protocol === "http:") return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  return CUSTOM_SCHEME.test(protocol);
}

function normalizeClientName(value: unknown): string | undefined {
  if (value === undefined || value === null) return "MCP Client";
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return "MCP Client";
  if (trimmed.length > MAX_CLIENT_NAME) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeRedirects(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REDIRECT_URIS) return undefined;
  const uris: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isValidRedirectUri(item) || uris.includes(item)) return undefined;
    uris.push(item);
  }
  return uris;
}

function normalizeScope(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return MCP_OAUTH_DEFAULT_SCOPE;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return MCP_OAUTH_DEFAULT_SCOPE;
  // RFC 6749 section 3.3: downscope valid client scope strings to the supported "mcp" scope.
  if (trimmed.length > 256 || !/^[\x20-\x7e]+$/.test(trimmed)) return undefined;
  return MCP_OAUTH_DEFAULT_SCOPE;
}

function normalizeResource(
  raw: string | null | undefined,
  issuer: string,
  extraTargets: readonly string[] | undefined,
): { ok: true; resource: string | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, resource: null };
  const value = raw.trim().replace(/\/+$/, "");
  if (value.length === 0) return { ok: true, resource: null };
  if (value.length > MAX_REDIRECT_LENGTH) return { ok: false };
  if (value === issuer || value === `${issuer}/mcp`) return { ok: true, resource: `${issuer}/mcp` };
  const prefix = `${issuer}/mcp/`;
  if (!value.startsWith(prefix)) return { ok: false };
  const target = value.slice(prefix.length);
  if (!TARGET_NAME.test(target)) return { ok: false };
  if (extraTargets !== undefined && !extraTargets.includes(target)) return { ok: false };
  return { ok: true, resource: value };
}

function lookupClient(store: McpOAuthStore, clientId: string): OAuthClientRecord | undefined {
  if (clientId.length === 0 || clientId.length > 128) return undefined;
  return store.getMcpOAuthClient(clientId);
}

function exactRedirect(client: OAuthClientRecord, redirectUri: string): string | undefined {
  return client.redirectUris.find((candidate) => candidate === redirectUri);
}

function namedTargets(extraTargets: readonly string[] | undefined): string[] {
  if (!extraTargets) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const target of extraTargets) {
    if (!TARGET_NAME.test(target) || seen.has(target)) continue;
    seen.add(target);
    names.push(target);
  }
  return names;
}

function activeClientIds(store: McpOAuthStore, nowMs: number): Set<string> {
  const active = new Set<string>();
  for (const token of store.listMcpOAuthTokens()) {
    if (token.expiresAt > nowMs) active.add(token.clientId);
  }
  for (const refresh of store.listMcpOAuthRefreshes()) {
    if (refresh.expiresAt > nowMs) active.add(refresh.clientId);
  }
  return active;
}

function ensureClientCapacity(store: McpOAuthStore, nowMs: number): boolean {
  // Idle means no unexpired access token and no unexpired refresh token.
  const active = activeClientIds(store, nowMs);
  while (store.listMcpOAuthClients().length >= MCP_OAUTH_MAX_CLIENTS) {
    const idle = store
      .listMcpOAuthClients()
      .filter((client) => !active.has(client.clientId))
      .sort((left, right) => left.createdAt - right.createdAt || left.clientId.localeCompare(right.clientId));
    const victim = idle[0];
    if (!victim) return false;
    store.revokeMcpOAuthTokensByClient(victim.clientId);
    store.revokeMcpOAuthRefreshesByClient(victim.clientId);
    if (!store.deleteMcpOAuthClient(victim.clientId)) return false;
  }
  return true;
}

function touchClient(store: McpOAuthStore, client: OAuthClientRecord, nowMs: number): void {
  store.saveMcpOAuthClient({ ...client, redirectUris: [...client.redirectUris], lastUsedAt: nowMs });
}

function newClientId(store: McpOAuthStore): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const clientId = `mcpc_${randomHex(16)}`;
    if (!store.getMcpOAuthClient(clientId)) return clientId;
  }
  throw new Error("mcp oauth client id collision");
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", bufferOf(utf8(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, bufferOf(utf8(message)));
  return new Uint8Array(signature);
}

async function signConsent(ticket: ConsentTicket, secret: string): Promise<string> {
  const payload = bytesToBase64Url(utf8(JSON.stringify(ticket)));
  const signature = await hmacSha256(await derivePurposeKey(secret, CONSENT_PURPOSE), payload);
  return `${payload}.${bytesToBase64Url(signature)}`;
}

async function verifyConsent(
  token: string,
  secret: string,
  expected: Omit<ConsentTicket, "v" | "expSec">,
  nowSec: number,
): Promise<boolean> {
  if (secret.length === 0 || token.length === 0 || token.length > 4096) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const payloadPart = parts[0] ?? "";
  const signaturePart = parts[1] ?? "";
  if (payloadPart.length === 0 || signaturePart.length === 0) return false;
  const actual = base64UrlToBytes(signaturePart);
  if (!actual) return false;
  const signature = await hmacSha256(await derivePurposeKey(secret, CONSENT_PURPOSE), payloadPart);
  if (!constantTimeEqual(actual, signature)) return false;
  const payloadBytes = base64UrlToBytes(payloadPart);
  if (!payloadBytes) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as unknown;
  } catch {
    return false;
  }
  const record = asRecord(parsed);
  if (!record || record.v !== 1) return false;
  if (record.iss !== expected.iss) return false;
  if (record.clientId !== expected.clientId) return false;
  if (record.redirectUri !== expected.redirectUri) return false;
  if (record.codeChallenge !== expected.codeChallenge) return false;
  if (record.state !== expected.state) return false;
  if (record.resource !== expected.resource) return false;
  if (record.scope !== expected.scope) return false;
  if (typeof record.expSec !== "number" || !Number.isInteger(record.expSec)) return false;
  if (!Number.isFinite(nowSec) || nowSec > record.expSec) return false;
  if (record.expSec > nowSec + CONSENT_TTL_SEC) return false;
  return true;
}

function appendQuery(redirectUri: string, entries: Array<[string, string]>): string {
  const extra = new URLSearchParams();
  for (const [key, value] of entries) extra.append(key, value);
  const encoded = extra.toString();
  if (encoded.length === 0) return redirectUri;
  const hashIndex = redirectUri.indexOf("#");
  const before = hashIndex >= 0 ? redirectUri.slice(0, hashIndex) : redirectUri;
  const hash = hashIndex >= 0 ? redirectUri.slice(hashIndex) : "";
  const join = before.includes("?") ? "&" : "?";
  return `${before}${join}${encoded}${hash}`;
}

function redirectScheme(redirectUri: string): string {
  try {
    return new URL(redirectUri).protocol.replace(/:$/, "").toLowerCase();
  } catch {
    return "unknown";
  }
}

function isHttpRedirect(redirectUri: string): boolean {
  const scheme = redirectScheme(redirectUri);
  return scheme === "https" || scheme === "http";
}

function clientRedirect(redirectUri: string, entries: Array<[string, string]>, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("location", appendQuery(redirectUri, entries));
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  return new Response(null, { status: 302, headers });
}

function clientHandoffPage(input: {
  request: Request;
  redirectUri: string;
  entries: Array<[string, string]>;
  approved: boolean;
  extra?: HeadersInit;
  note?: string;
  delaySec?: number;
}): Response {
  const copy = copyFor(input.request);
  const target = appendQuery(input.redirectUri, input.entries);
  const escaped = escapeHtml(target);
  const heading = input.approved ? copy.handoffApprovedTitle : copy.handoffDeniedTitle;
  const bodyText = input.approved ? copy.handoffApprovedBody : copy.handoffDeniedBody;
  const delay = input.delaySec ?? 0;
  const note = input.note ? `<p>${escapeHtml(input.note)}</p>` : "";
  const html = `<!doctype html>
<html lang="${copy.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="${delay};url=${escaped}">
<title>${escapeHtml(heading)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main class="card">
<p class="kicker">${escapeHtml(copy.kicker)}</p>
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(bodyText)}</p>
${note}
<div class="actions" style="margin-block-start:1rem">
<a class="btn primary" href="${escaped}">${escapeHtml(copy.handoffButton)}</a>
</div>
<p class="hint">${escapeHtml(copy.handoffCloseHint)}</p>
</main>
</body>
</html>`;
  const headers = new Headers(input.extra);
  headers.set("referrer-policy", "no-referrer");
  return htmlResponse(html, 200, headers);
}

function respondToClientCallback(input: {
  options: McpOAuthHandlerOptions;
  redirectUri: string;
  entries: Array<[string, string]>;
  approved: boolean;
  extra?: HeadersInit;
  note?: string;
}): Response {
  const scheme = redirectScheme(input.redirectUri);
  if (isHttpRedirect(input.redirectUri) && !input.note) {
    input.options.log?.(`mcp oauth authorize post status=302 scheme=${scheme}`);
    return clientRedirect(input.redirectUri, input.entries, input.extra);
  }
  // Custom app schemes (e.g. cursor://, grokbot://) stay on the page in browsers after a bare 302;
  // render a visible handoff page with meta refresh plus a clickable fallback button.
  // A saved wake method uses the same page so the test result is visible before the redirect.
  input.options.log?.(`mcp oauth authorize post status=200 scheme=${scheme}`);
  return clientHandoffPage({
    request: input.options.request,
    redirectUri: input.redirectUri,
    entries: input.entries,
    approved: input.approved,
    extra: input.extra,
    note: input.note,
    delaySec: input.note ? 2 : 0,
  });
}

function errorQuery(error: string, state: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [["error", error]];
  if (state.length > 0) entries.push(["state", state]);
  return entries;
}

function htmlResponse(body: string, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  if (!headers.has("referrer-policy")) headers.set("referrer-policy", "same-origin");
  headers.set("content-security-policy", HTML_CSP);
  headers.set("x-content-type-options", "nosniff");
  headers.set("vary", "accept-language");
  return new Response(body, { status, headers });
}

function documentPage(copy: PageCopy, body: string): string {
  return `<!doctype html>
<html lang="${copy.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="same-origin">
<title>${escapeHtml(copy.title)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main class="card">
<p class="kicker">${escapeHtml(copy.kicker)}</p>
${body}
</main>
</body>
</html>`;
}

function messagePage(request: Request, status: number, title: string, message: string): Response {
  const copy = copyFor(request);
  const html = documentPage(copy, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
  return htmlResponse(html, status);
}

function setupRequiredPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="same-origin">
<title>Setup required · 需要先完成设置</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main class="card">
<p class="kicker">MCP access</p>
<h1>Setup required</h1>
<p>Open /setup first and create a setup password before connecting an MCP client.</p>
<p><a href="/setup">/setup</a></p>
<h2 lang="zh">需要先完成设置</h2>
<p lang="zh">请先打开 /setup 创建密码，然后再连接 MCP 客户端。</p>
</main>
</body>
</html>`;
  return htmlResponse(html, 200);
}

function redirectDestination(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    return url.protocol;
  } catch {
    return redirectUri;
  }
}

function hiddenInput(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

function toolSummary(tools: readonly string[], empty: string): string {
  const cleaned = tools.map((tool) => tool.trim()).filter((tool) => tool.length > 0);
  if (cleaned.length === 0) return escapeHtml(empty);
  return cleaned.map((tool) => escapeHtml(tool)).join(", ");
}

function consentPage(input: {
  request: Request;
  clientName: string;
  endpoint: string;
  denyTools: readonly string[];
  extraTargets: readonly string[] | undefined;
  fields: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
    resource: string;
    scope: string;
    csrf: string;
  };
  authorized: boolean;
  alert?: string;
  status?: number;
  retryAfterSec?: number;
  wake?: ConsentWakeDraft;
}): Response {
  const copy = copyFor(input.request);
  const status = input.status ?? 200;
  const invalid = status === 401 || status === 429;
  const described = invalid ? ` aria-describedby="consent-alert"` : "";
  const invalidAttr = status === 401 ? ` aria-invalid="true"` : "";
  const routes = namedTargets(input.extraTargets);
  const routeRow =
    routes.length === 0
      ? ""
      : `<div><dt>${escapeHtml(copy.routesLabel)}</dt><dd>${routes.map((target) => escapeHtml(target)).join(", ")}</dd></div>`;
  const alert = input.alert ? `<p class="error" id="consent-alert" role="alert">${escapeHtml(input.alert)}</p>` : "";
  const password = input.authorized
    ? ""
    : `<div class="field"><label for="setup-password">${escapeHtml(copy.passwordLabel)} <span aria-hidden="true">*</span></label><input id="setup-password" name="password" type="password" autocomplete="current-password" enterkeyhint="done" required${invalidAttr}${described}></div>`;
  const approveLabel = input.authorized ? copy.approve : copy.approveLogin;
  const wake = input.wake ? wakeSection(copy, input.wake) : "";
  const html = documentPage(
    copy,
    `<h1 id="consent-title">${escapeHtml(copy.heading)}</h1>
<p class="dest"><strong>${escapeHtml(copy.sendsToLabel)}</strong> <code>${escapeHtml(redirectDestination(input.fields.redirectUri))}</code></p>
<p><strong>${escapeHtml(input.clientName)}</strong> ${escapeHtml(copy.asking)}</p>
<dl>
<div><dt>${escapeHtml(copy.clientLabel)}</dt><dd>${escapeHtml(input.clientName)}</dd></div>
<div><dt>${escapeHtml(copy.endpointLabel)}</dt><dd><code>${escapeHtml(input.endpoint)}</code></dd></div>
<div><dt>${escapeHtml(copy.denyLabel)}</dt><dd>${toolSummary(input.denyTools, copy.denyEmpty)}</dd></div>
${routeRow}
</dl>
${alert}
<form method="post" action="/mcp-oauth/authorize" accept-charset="utf-8" aria-labelledby="consent-title">
${hiddenInput("client_id", input.fields.clientId)}
${hiddenInput("redirect_uri", input.fields.redirectUri)}
${hiddenInput("code_challenge", input.fields.codeChallenge)}
${hiddenInput("code_challenge_method", "S256")}
${hiddenInput("state", input.fields.state)}
${hiddenInput("resource", input.fields.resource)}
${hiddenInput("scope", input.fields.scope)}
${hiddenInput("csrf", input.fields.csrf)}
${password}
${wake}
<div class="actions">
<button class="primary" type="submit" name="decision" value="approve">${escapeHtml(approveLabel)}</button>
<button class="ghost" type="submit" name="decision" value="deny" formnovalidate>${escapeHtml(copy.deny)}</button>
</div>
</form>`,
  );
  const extra = new Headers();
  if (input.retryAfterSec !== undefined) extra.set("retry-after", String(input.retryAfterSec));
  return htmlResponse(html, status, extra);
}

async function readLimitedBody(request: Request): Promise<string | undefined> {
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) return undefined;
  return text;
}

function firstEntries(params: URLSearchParams): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [key, value] of params) {
    if (!entries.has(key)) entries.set(key, value);
  }
  return entries;
}

function stringFields(value: unknown): Map<string, string> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const entries = new Map<string, string>();
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") entries.set(key, item);
  }
  return entries;
}

function classifyPassword(result: SetupPasswordResult): PasswordOutcome {
  if (result.ok === true) return { kind: "ok", setCookie: result.setCookie };
  if (result.ok === false) {
    const retry = result.lockedRetryAfterSec;
    if (typeof retry === "number" && Number.isFinite(retry) && retry >= 0) {
      return { kind: "locked", retryAfterSec: Math.trunc(retry) };
    }
    return { kind: "rejected" };
  }
  return assertNever(result);
}

function applySetCookie(headers: Headers, setCookie: string | undefined): void {
  if (!setCookie || /[\r\n]/.test(setCookie)) return;
  headers.set("set-cookie", setCookie);
}

async function issueTokenPair(
  store: McpOAuthStore,
  client: OAuthClientRecord,
  scope: string,
  resource: string | null,
  nowMs: number,
  familyId: string,
): Promise<Response> {
  const accessToken = `mcp_at_${randomHex(32)}`;
  const refreshToken = `mcp_rt_${randomHex(32)}`;
  const [accessHash, refreshHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
  store.saveMcpOAuthToken({
    tokenId: `mcp_tid_${randomHex(16)}`,
    tokenHash: accessHash,
    clientId: client.clientId,
    clientName: client.clientName,
    scope,
    resource,
    expiresAt: nowMs + MCP_OAUTH_ACCESS_TTL_SEC * 1000,
    createdAt: nowMs,
    lastUsedAt: nowMs,
    familyId,
  });
  store.saveMcpOAuthRefresh({
    tokenId: `mcp_rtid_${randomHex(16)}`,
    tokenHash: refreshHash,
    clientId: client.clientId,
    clientName: client.clientName,
    scope,
    resource,
    expiresAt: nowMs + MCP_OAUTH_REFRESH_TTL_SEC * 1000,
    createdAt: nowMs,
    familyId,
  });
  touchClient(store, client, nowMs);
  return tokenJson(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: MCP_OAUTH_ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope,
    },
    200,
  );
}

export async function verifyMcpOAuthAccessToken(
  token: string,
  store: McpOAuthStore,
  nowMs: number,
): Promise<McpOAuthAccessCheck> {
  if (token.length === 0 || token.length > MAX_BEARER_CHARS) return { valid: false };
  const record = store.getMcpOAuthTokenByHash(await sha256Hex(token));
  if (!record || record.expiresAt <= nowMs) return { valid: false };
  store.touchMcpOAuthToken(record.tokenId, nowMs);
  return {
    valid: true,
    tokenId: record.tokenId,
    clientId: record.clientId,
    clientName: record.clientName,
    resource: record.resource,
  };
}

function handleProtectedResource(target: string | null, method: string, issuer: string): Response {
  if (method !== "GET") return methodNotAllowed("GET, OPTIONS", true);
  const resource = target === null ? `${issuer}/mcp` : `${issuer}/mcp/${target}`;
  return json(
    {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [MCP_OAUTH_DEFAULT_SCOPE],
    },
    200,
    corsHeaders(),
  );
}

function handleAuthorizationServer(method: string, issuer: string): Response {
  if (method !== "GET") return methodNotAllowed("GET, OPTIONS", true);
  return json(
    {
      issuer,
      authorization_endpoint: `${issuer}/mcp-oauth/authorize`,
      token_endpoint: `${issuer}/mcp-oauth/token`,
      registration_endpoint: `${issuer}/mcp-oauth/register`,
      revocation_endpoint: `${issuer}/mcp-oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [MCP_OAUTH_DEFAULT_SCOPE],
      revocation_endpoint_auth_methods_supported: ["none"],
    },
    200,
    corsHeaders(),
  );
}

async function handleRegister(options: McpOAuthHandlerOptions): Promise<Response> {
  if (options.request.method.toUpperCase() !== "POST") return methodNotAllowed("POST, OPTIONS", true);
  const slot = options.store.consumeRegistrationSlot(options.nowMs);
  if (!slot.allowed) {
    const headers = corsHeaders();
    headers.set("retry-after", String(slot.retryAfterSec));
    return json({ error: "rate_limited" }, 429, headers);
  }
  if (mediaType(options.request.headers.get("content-type")) !== "application/json") {
    return json({ error: "invalid_client_metadata" }, 400, corsHeaders());
  }
  const text = await readLimitedBody(options.request);
  if (text === undefined) return json({ error: "invalid_client_metadata" }, 400, corsHeaders());
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return json({ error: "invalid_client_metadata" }, 400, corsHeaders());
  }
  const body = asRecord(parsed);
  if (!body) return json({ error: "invalid_client_metadata" }, 400, corsHeaders());
  const redirectUris = normalizeRedirects(body.redirect_uris);
  if (!redirectUris) return json({ error: "invalid_redirect_uri" }, 400, corsHeaders());
  const clientName = normalizeClientName(body.client_name);
  if (!clientName) return json({ error: "invalid_client_metadata" }, 400, corsHeaders());
  if (!ensureClientCapacity(options.store, options.nowMs)) {
    return json({ error: "too_many_clients" }, 429, corsHeaders());
  }
  const client: OAuthClientRecord = {
    clientId: newClientId(options.store),
    clientName,
    redirectUris: [...redirectUris],
    createdAt: options.nowMs,
    lastUsedAt: options.nowMs,
  };
  options.store.saveMcpOAuthClient(client);
  return json(
    {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: [...client.redirectUris],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: unixSeconds(options.nowMs),
    },
    201,
    corsHeaders(),
  );
}

type AuthorizeFields = {
  client: OAuthClientRecord;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  resource: string | null;
  scope: string;
};

function authorizeRequestError(input: {
  responseType: string;
  method: string;
  codeChallenge: string;
  state: string;
  scope: string | undefined;
  resourceOk: boolean;
}): boolean {
  return (
    input.responseType !== "code" ||
    input.method !== "S256" ||
    !CODE_CHALLENGE.test(input.codeChallenge) ||
    input.state.length > MAX_STATE_LENGTH ||
    input.scope === undefined ||
    !input.resourceOk
  );
}

function wakeKindOptions(copy: PageCopy, selected: string): string {
  const options: Array<[string, string]> = [
    ["bearer", copy.wakeKindBearer],
    ["ntfy", copy.wakeKindNtfy],
    ["discord", copy.wakeKindDiscord],
    ["slack", copy.wakeKindSlack],
    ["feishu", copy.wakeKindFeishu],
    ["telegram", copy.wakeKindTelegram],
  ];
  return options
    .map(([value, label]) => {
      const selectedAttr = value === selected ? " selected" : "";
      return `<option value="${value}"${selectedAttr}>${escapeHtml(label)}</option>`;
    })
    .join("");
}

function wakeSection(copy: PageCopy, draft: ConsentWakeDraft): string {
  const open = draft.url.length > 0 || draft.secret.length > 0 || draft.chatId.length > 0 ? " open" : "";
  const checked = draft.test ? " checked" : "";
  return `<details class="wake"${open}>
<summary>${escapeHtml(copy.wakeTitle)}</summary>
<p class="hint">${escapeHtml(copy.wakeHint)}</p>
<div class="field"><label for="wake-kind">${escapeHtml(copy.wakeKindLabel)}</label><select id="wake-kind" name="wake_kind">${wakeKindOptions(copy, draft.kind)}</select></div>
<div class="field"><label for="wake-url">${escapeHtml(copy.wakeUrlLabel)}</label><input id="wake-url" name="wake_url" type="url" inputmode="url" autocomplete="off" spellcheck="false" value="${escapeHtml(draft.url)}"></div>
<div class="field"><label for="wake-secret">${escapeHtml(copy.wakeSecretLabel)}</label><input id="wake-secret" name="wake_secret" type="password" autocomplete="off" value=""></div>
<div class="field"><label for="wake-chat">${escapeHtml(copy.wakeChatLabel)}</label><input id="wake-chat" name="wake_chat" type="text" autocomplete="off" spellcheck="false" value="${escapeHtml(draft.chatId)}"></div>
<label class="check"><input id="wake-test" name="wake_test" type="checkbox" value="1"${checked}> ${escapeHtml(copy.wakeTestLabel)}</label>
</details>`;
}

function emptyWakeDraft(): ConsentWakeDraft {
  return { kind: "bearer", url: "", secret: "", chatId: "", test: true };
}

function wakeDraftFromForm(form: Map<string, string>): ConsentWakeDraft {
  return {
    kind: form.get("wake_kind") ?? "bearer",
    url: form.get("wake_url") ?? "",
    secret: form.get("wake_secret") ?? "",
    chatId: form.get("wake_chat") ?? "",
    test: form.has("wake_test"),
  };
}

function wakeDraftBlank(draft: ConsentWakeDraft): boolean {
  return draft.url.trim().length === 0 && draft.secret.trim().length === 0 && draft.chatId.trim().length === 0;
}

function wakeErrorText(copy: PageCopy, error: string): string {
  if (error.includes("https")) return copy.wakeUrlError;
  if (error.includes("chatId")) return copy.wakeChatError;
  if (error.includes("webhookSecret") || error.includes("secret")) return copy.wakeSecretError;
  if (error.includes("kind")) return copy.wakeKindError;
  if (error.includes("too many")) return copy.wakeLimitError;
  return copy.wakeInvalid;
}

function wakeResultNote(
  copy: PageCopy,
  ping: { outcome: "accepted" | "failed" | "unresolved"; status?: number },
): string {
  if (ping.outcome === "accepted") return copy.wakeTestAccepted;
  if (ping.outcome === "unresolved") return copy.wakeTestUnresolved;
  return copy.wakeTestFailed;
}

function withExtraHeaders(response: Response, extra: Headers): Response {
  if ([...extra.keys()].length === 0) return response;
  const headers = new Headers(response.headers);
  extra.forEach((value, key) => {
    headers.set(key, value);
  });
  return new Response(response.body, { status: response.status, headers });
}

async function renderConsent(
  options: McpOAuthHandlerOptions,
  issuer: string,
  fields: AuthorizeFields,
  authorized: boolean,
  alert?: string,
  status?: number,
  retryAfterSec?: number,
  wakeDraft?: ConsentWakeDraft,
): Promise<Response> {
  const secret = options.csrfSecret();
  if (secret.length === 0) return messagePage(options.request, 500, "Authorization server is not configured.", "Authorization server is not configured.");
  const resource = fields.resource ?? "";
  const csrf = await signConsent(
    {
      v: 1,
      iss: issuer,
      clientId: fields.client.clientId,
      redirectUri: fields.redirectUri,
      codeChallenge: fields.codeChallenge,
      state: fields.state,
      resource,
      scope: fields.scope,
      expSec: unixSeconds(options.nowMs) + CONSENT_TTL_SEC,
    },
    secret,
  );
  return consentPage({
    request: options.request,
    clientName: fields.client.clientName,
    endpoint: fields.resource ?? `${issuer}/mcp`,
    denyTools: options.denyTools,
    extraTargets: options.extraTargets,
    fields: {
      clientId: fields.client.clientId,
      redirectUri: fields.redirectUri,
      codeChallenge: fields.codeChallenge,
      state: fields.state,
      resource,
      scope: fields.scope,
      csrf,
    },
    authorized,
    alert,
    status,
    retryAfterSec,
    ...(options.consentWake && !options.consentWake.bound(fields.client.clientId)
      ? { wake: wakeDraft ?? emptyWakeDraft() }
      : {}),
  });
}

async function handleAuthorizeGet(options: McpOAuthHandlerOptions, issuer: string): Promise<Response> {
  const params = options.url.searchParams;
  const client = lookupClient(options.store, params.get("client_id") ?? "");
  const redirectUri = client ? exactRedirect(client, params.get("redirect_uri") ?? "") : undefined;
  // Unregistered clients and redirect URIs never become a Location header.
  if (!client || !redirectUri) {
    const copy = copyFor(options.request);
    return messagePage(options.request, 400, copy.rejectedTitle, copy.rejectedBody);
  }
  const state = params.get("state") ?? "";
  const scope = normalizeScope(params.get("scope"));
  const resource = normalizeResource(params.get("resource"), issuer, options.extraTargets);
  if (
    authorizeRequestError({
      responseType: params.get("response_type") ?? "",
      method: params.get("code_challenge_method") ?? "",
      codeChallenge: params.get("code_challenge") ?? "",
      state,
      scope,
      resourceOk: resource.ok,
    }) ||
    scope === undefined ||
    !resource.ok
  ) {
    return clientRedirect(redirectUri, errorQuery("invalid_request", state));
  }
  if (!options.isSetupInitialized) return setupRequiredPage();
  return renderConsent(options, issuer, {
    client,
    redirectUri,
    codeChallenge: params.get("code_challenge") ?? "",
    state,
    resource: resource.resource,
    scope,
  }, await options.isSetupAuthorized());
}

function isAllowedConsentOrigin(request: Request, requestOrigin: string, issuer: string): boolean {
  const origin = request.headers.get("origin");
  if (origin === null || origin.length === 0) return true;
  if (origin === requestOrigin || origin === issuer) return true;
  if (origin === "null") {
    const fetchSite = (request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
    return fetchSite !== "cross-site";
  }
  return false;
}

async function handleAuthorizePost(options: McpOAuthHandlerOptions, issuer: string): Promise<Response> {
  if (mediaType(options.request.headers.get("content-type")) !== "application/x-www-form-urlencoded") {
    const copy = copyFor(options.request);
    return messagePage(options.request, 400, copy.rejectedTitle, copy.rejectedBody);
  }
  if (!isAllowedConsentOrigin(options.request, options.url.origin, issuer)) {
    const copy = copyFor(options.request);
    return messagePage(options.request, 403, copy.originTitle, copy.originBody);
  }
  const text = await readLimitedBody(options.request);
  const form = text === undefined ? undefined : firstEntries(new URLSearchParams(text));
  const client = lookupClient(options.store, form?.get("client_id") ?? "");
  const redirectUri = client ? exactRedirect(client, form?.get("redirect_uri") ?? "") : undefined;
  if (!form || !client || !redirectUri) {
    const copy = copyFor(options.request);
    return messagePage(options.request, 400, copy.rejectedTitle, copy.rejectedBody);
  }
  const state = form.get("state") ?? "";
  const resourceField = form.get("resource") ?? "";
  const scopeField = form.get("scope") ?? "";
  const codeChallenge = form.get("code_challenge") ?? "";
  const secret = options.csrfSecret();
  const csrfOk = await verifyConsent(
    form.get("csrf") ?? "",
    secret,
    {
      iss: issuer,
      clientId: client.clientId,
      redirectUri,
      codeChallenge,
      state,
      resource: resourceField,
      scope: scopeField,
    },
    unixSeconds(options.nowMs),
  );
  if (!csrfOk) {
    const copy = copyFor(options.request);
    return messagePage(options.request, 400, copy.csrfTitle, copy.csrfBody);
  }
  const scope = normalizeScope(scopeField);
  const resource = normalizeResource(resourceField.length === 0 ? null : resourceField, issuer, options.extraTargets);
  if (
    form.get("code_challenge_method") !== "S256" ||
    !CODE_CHALLENGE.test(codeChallenge) ||
    scope === undefined ||
    !resource.ok
  ) {
    return clientRedirect(redirectUri, errorQuery("invalid_request", state));
  }
  const decision = form.get("decision");
  if (decision !== "approve" && decision !== "deny") {
    return clientRedirect(redirectUri, errorQuery("invalid_request", state));
  }
  return finishConsent(
    options,
    issuer,
    decision,
    {
      client,
      redirectUri,
      codeChallenge,
      state,
      resource: resource.resource,
      scope,
    },
    form.get("password") ?? "",
    form,
  );
}

async function finishConsent(
  options: McpOAuthHandlerOptions,
  issuer: string,
  decision: ConsentDecision,
  fields: AuthorizeFields,
  password: string,
  form: Map<string, string>,
): Promise<Response> {
  switch (decision) {
    case "deny":
      return respondToClientCallback({
        options,
        redirectUri: fields.redirectUri,
        entries: errorQuery("access_denied", fields.state),
        approved: false,
      });
    case "approve":
      return approveConsent(options, issuer, fields, password, form);
    default:
      return assertNever(decision);
  }
}

async function approveConsent(
  options: McpOAuthHandlerOptions,
  issuer: string,
  fields: AuthorizeFields,
  password: string,
  form: Map<string, string>,
): Promise<Response> {
  if (!options.isSetupInitialized) return setupRequiredPage();
  let setCookie: string | undefined;
  if (!(await options.isSetupAuthorized())) {
    const outcome = classifyPassword(await options.verifySetupPassword(password));
    switch (outcome.kind) {
      case "ok":
        setCookie = outcome.setCookie;
        break;
      case "locked": {
        const copy = copyFor(options.request);
        return renderConsent(options, issuer, fields, false, copy.locked(outcome.retryAfterSec), 429, outcome.retryAfterSec);
      }
      case "rejected": {
        const copy = copyFor(options.request);
        return renderConsent(options, issuer, fields, false, copy.badPassword, 401);
      }
      default:
        return assertNever(outcome);
    }
  }
  const cookieHeaders = new Headers();
  applySetCookie(cookieHeaders, setCookie);
  let note: string | undefined;
  const wake = options.consentWake;
  if (wake && !wake.bound(fields.client.clientId)) {
    const draft = wakeDraftFromForm(form);
    if (!wakeDraftBlank(draft)) {
      const saved = await wake.save(fields.client.clientId, fields.client.clientName, draft);
      if (!saved.ok) {
        const copy = copyFor(options.request);
        const page = await renderConsent(options, issuer, fields, true, wakeErrorText(copy, saved.error), 200, undefined, draft);
        return withExtraHeaders(page, cookieHeaders);
      }
      if (!("skipped" in saved)) {
        if (saved.test) note = wakeResultNote(copyFor(options.request), await wake.test(saved.name));
        else note = copyFor(options.request).wakeSaved;
      }
    }
  }
  const code = `mcp_code_${randomHex(24)}`;
  options.store.saveMcpOAuthCode({
    codeHash: await sha256Hex(code),
    clientId: fields.client.clientId,
    redirectUri: fields.redirectUri,
    codeChallenge: fields.codeChallenge,
    resource: fields.resource,
    scope: fields.scope,
    expiresAt: options.nowMs + MCP_OAUTH_CODE_TTL_SEC * 1000,
    createdAt: options.nowMs,
  });
  touchClient(options.store, fields.client, options.nowMs);
  const entries: Array<[string, string]> = [["code", code]];
  if (fields.state.length > 0) entries.push(["state", fields.state]);
  const headers = new Headers();
  applySetCookie(headers, setCookie);
  return respondToClientCallback({
    options,
    redirectUri: fields.redirectUri,
    entries,
    approved: true,
    extra: headers,
    note,
  });
}

function parseTokenRequest(fields: Map<string, string> | undefined): TokenRequest {
  if (!fields) return { kind: "invalid" };
  const grant = fields.get("grant_type");
  if (grant === undefined || grant.length === 0) return { kind: "invalid" };
  if (grant === "authorization_code") {
    const code = fields.get("code") ?? "";
    const clientId = fields.get("client_id") ?? "";
    const redirectUri = fields.get("redirect_uri") ?? "";
    const codeVerifier = fields.get("code_verifier") ?? "";
    if (code.length === 0 || clientId.length === 0 || redirectUri.length === 0 || !CODE_VERIFIER.test(codeVerifier)) {
      return { kind: "invalid" };
    }
    return { kind: "authorization_code", code, clientId, redirectUri, codeVerifier, resource: fields.get("resource") ?? "" };
  }
  if (grant === "refresh_token") {
    const refreshToken = fields.get("refresh_token") ?? "";
    const clientId = fields.get("client_id") ?? "";
    if (refreshToken.length === 0 || refreshToken.length > MAX_BEARER_CHARS) return { kind: "invalid" };
    return { kind: "refresh_token", refreshToken, clientId };
  }
  return { kind: "unsupported" };
}

async function readTokenFields(request: Request): Promise<Map<string, string> | undefined> {
  const type = mediaType(request.headers.get("content-type"));
  if (type !== "application/x-www-form-urlencoded" && type !== "application/json" && type !== "") return undefined;
  const text = await readLimitedBody(request);
  if (text === undefined) return undefined;
  if (type === "application/json") {
    try {
      return stringFields(JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
  }
  return firstEntries(new URLSearchParams(text));
}

function revokeSpentFamily(store: McpOAuthStore, tokenHash: string, kind: OAuthSpentRecord["kind"]): void {
  const spent = store.findMcpOAuthSpent(tokenHash);
  if (!spent || spent.kind !== kind) return;
  if (spent.familyId && spent.familyId.length > 0) {
    store.revokeMcpOAuthFamily(spent.clientId, spent.familyId);
    return;
  }
  store.revokeMcpOAuthTokensByClient(spent.clientId);
  store.revokeMcpOAuthRefreshesByClient(spent.clientId);
}

async function handleAuthorizationCodeGrant(options: McpOAuthHandlerOptions, request: Extract<TokenRequest, { kind: "authorization_code" }>): Promise<Response> {
  // Burn the code before PKCE so a wrong verifier and a replay both fail closed.
  const codeHash = await sha256Hex(request.code);
  const record = options.store.consumeMcpOAuthCode(codeHash, options.nowMs);
  if (!record || record.clientId !== request.clientId || record.redirectUri !== request.redirectUri) {
    if (!record) revokeSpentFamily(options.store, codeHash, "code");
    return tokenJson({ error: "invalid_grant" }, 400);
  }
  if (request.resource.length > 0 && record.resource !== null && request.resource !== record.resource) {
    return tokenJson({ error: "invalid_grant" }, 400);
  }
  const challenge = await pkceS256Challenge(request.codeVerifier);
  if (!constantTimeEqual(utf8(challenge), utf8(record.codeChallenge))) {
    return tokenJson({ error: "invalid_grant" }, 400);
  }
  const client = lookupClient(options.store, record.clientId);
  if (!client) return tokenJson({ error: "invalid_grant" }, 400);
  const familyId = `mcp_fam_${randomHex(16)}`;
  options.store.noteMcpOAuthSpent({
    tokenHash: codeHash,
    kind: "code",
    clientId: record.clientId,
    familyId,
    expiresAt: record.expiresAt,
  });
  return issueTokenPair(options.store, client, record.scope, record.resource, options.nowMs, familyId);
}

async function handleRefreshGrant(options: McpOAuthHandlerOptions, request: Extract<TokenRequest, { kind: "refresh_token" }>): Promise<Response> {
  const refreshHash = await sha256Hex(request.refreshToken);
  const record = options.store.consumeMcpOAuthRefresh(refreshHash, options.nowMs);
  if (!record) {
    revokeSpentFamily(options.store, refreshHash, "refresh");
    return tokenJson({ error: "invalid_grant" }, 400);
  }
  if (request.clientId.length > 0 && record.clientId !== request.clientId) {
    return tokenJson({ error: "invalid_grant" }, 400);
  }
  const client = lookupClient(options.store, record.clientId);
  if (!client) return tokenJson({ error: "invalid_grant" }, 400);
  const familyId = record.familyId && record.familyId.length > 0 ? record.familyId : `mcp_fam_${randomHex(16)}`;
  options.store.noteMcpOAuthSpent({
    tokenHash: refreshHash,
    kind: "refresh",
    clientId: record.clientId,
    familyId,
    expiresAt: record.expiresAt,
  });
  return issueTokenPair(options.store, client, record.scope, record.resource, options.nowMs, familyId);
}

async function handleToken(options: McpOAuthHandlerOptions): Promise<Response> {
  if (options.request.method.toUpperCase() !== "POST") return methodNotAllowed("POST, OPTIONS", true);
  const parsed = parseTokenRequest(await readTokenFields(options.request));
  switch (parsed.kind) {
    case "invalid":
      return tokenJson({ error: "invalid_request" }, 400);
    case "unsupported":
      return tokenJson({ error: "unsupported_grant_type" }, 400);
    case "authorization_code":
      return handleAuthorizationCodeGrant(options, parsed);
    case "refresh_token":
      return handleRefreshGrant(options, parsed);
    default:
      return assertNever(parsed);
  }
}

async function handleRevoke(options: McpOAuthHandlerOptions): Promise<Response> {
  if (options.request.method.toUpperCase() !== "POST") return methodNotAllowed("POST, OPTIONS", true);
  const type = mediaType(options.request.headers.get("content-type"));
  const text = await readLimitedBody(options.request);
  let token = "";
  if (text !== undefined && (type === "application/json" || type === "application/x-www-form-urlencoded" || type === "")) {
    if (type === "application/json") {
      try {
        const fields = stringFields(JSON.parse(text) as unknown);
        token = fields?.get("token") ?? "";
      } catch {
        token = "";
      }
    } else {
      token = firstEntries(new URLSearchParams(text)).get("token") ?? "";
    }
  }
  if (token.length > 0 && token.length <= MAX_BEARER_CHARS) {
    const hash = await sha256Hex(token);
    options.store.revokeMcpOAuthTokenByHash(hash);
    options.store.revokeMcpOAuthRefreshByHash(hash);
  }
  return json({ ok: true }, 200, corsHeaders());
}

async function dispatch(route: OAuthRoute, options: McpOAuthHandlerOptions, issuer: string): Promise<Response> {
  const method = options.request.method.toUpperCase();
  switch (route.kind) {
    case "protected-resource":
      return handleProtectedResource(route.target, method, issuer);
    case "authorization-server":
      return handleAuthorizationServer(method, issuer);
    case "register":
      return handleRegister(options);
    case "authorize":
      if (method === "GET") return handleAuthorizeGet(options, issuer);
      if (method === "POST") return handleAuthorizePost(options, issuer);
      return methodNotAllowed("GET, POST", false);
    case "token":
      return handleToken(options);
    case "revoke":
      return handleRevoke(options);
    default:
      return assertNever(route);
  }
}

export async function handleMcpOAuthRequest(options: McpOAuthHandlerOptions): Promise<Response> {
  if (!options.proxyEnabled) return json({ error: "not found" }, 404);
  if (!Number.isFinite(options.nowMs)) return json({ error: "invalid_request" }, 400);
  options.store.pruneExpiredMcpOAuth(options.nowMs);
  const route = parseRoute(options.url.pathname);
  if (!route) return json({ error: "not found" }, 404);
  if (options.request.method.toUpperCase() === "OPTIONS" && routeAllowsCors(route)) {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  return dispatch(route, options, resolveIssuer(options.publicBaseUrl, options.url));
}
