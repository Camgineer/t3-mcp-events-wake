import { UnauthorizedError, type OAuthClientMetadata, type OAuthClientProvider } from "@modelcontextprotocol/client";

import { iso, type Clock } from "../clock.ts";
import {
  allows,
  ingestEvent,
  isPollEventType,
  wakesFromSnapshot,
  type PollEvent,
  type PollEventType,
  type PollPage,
  type Registration,
  type DaemonPingBody,
  type ReauthAlertBody,
  type Wake,
  type Whitelist,
} from "../domain.ts";
import {
  enrollmentConfigured,
  enrollmentMatches,
  enrollmentVisible,
  selectWebhookTargetName,
  shouldAutoUnregister,
  withRouting,
} from "../policy.ts";
import {
  selectPollTypes,
  type ListedEventType,
  type PollArguments,
  type PollSelection,
} from "../protocol.ts";
import { redact, type Logger } from "../redact.ts";
import { emptyRegistration, nextRegistration, runningRegistration } from "../registration-state.ts";
import { ReauthRequiredError, StaleCursorError } from "../session.ts";
import {
  parseSubscribeResult,
  parseWebhookDelivery,
  selectWebhookTypes,
  subscribeParams,
  type WebhookSelection,
} from "../subscribe.ts";
import {
  generateWebhookSecret,
  REAUTH_LINK_PURPOSE,
  REAUTH_LINK_TTL_SEC,
  signedLinkToken,
  verifySignedLinkToken,
  verifyStandardWebhook,
} from "../standard-webhooks.ts";
import { outboxDelayMs, postWake, type FetchLike } from "../webhook.ts";
import {
  isChannelConfigured,
  isReceiverKind,
  normalizeNtfyUrl,
  normalizeT3McpUrl,
  normalizeWebhookSecret,
  postChannelWake,
  type ChannelConfig,
  type DeliveryResult,
  type ReceiverKind,
} from "./channels.ts";
import {
  clearSetupCookie,
  derivePurposeKey,
  hashPassword,
  isHttpsNoUserinfo,
  parseCookie,
  randomHex,
  secretEqual,
  SETUP_COOKIE_NAME,
  setupCookie,
  signSetupSession,
  verifyPassword,
  verifySetupSession,
} from "./auth-crypto.ts";
import { cfRedactionSecrets, parseCfConfig, resolveCfWebhook, type CfConfig } from "./config.ts";
import type { CfEnv, CfSqlStorage } from "./cf-types.ts";
import { annotateThreadWake, contextFromArgs, registerNextSteps, resolveAutoWebhookTarget } from "./bots.ts";
import {
  extraChannelView,
  matchExtraChannelTarget,
  prepareExtraChannel,
  removeExtraChannel,
  uniqueChannelName,
  type ExtraChannel,
} from "./extra-channels.ts";
import {
  buildMcpWwwAuthenticate,
  handleMcpOAuthRequest,
  isMcpOAuthPath,
  verifyMcpOAuthAccessToken,
  type ConsentWakeDraft,
  type ConsentWakeSave,
  type SetupPasswordResult,
} from "./mcp-oauth-server.ts";
import {
  handleMcpProxy,
  WAKE_ACK_TOOL,
  WAKE_BIND_THREAD_TOOL,
  WAKE_INBOX_TOOL,
  WAKE_REGISTER_CHANNEL_TOOL,
  WAKE_STATUS_TOOL,
  type McpProxyCaller,
  type McpProxyRegistration,
  type SyntheticToolOutcome,
} from "./mcp-proxy.ts";
import { assertCallbackState, SqlOAuthClientProvider } from "./oauth-sql.ts";
import { renderSetupHtml } from "./setup-ui.ts";
import {
  FAILURE_SENDS_PER_HOUR,
  SEND_WINDOW_MS,
  SqlStore,
  type RecentOutboxRow,
  type SetupOverrides,
  type SubscriptionRow,
} from "./sql-store.ts";
import { ackToolResult, inboxToolResult, statusToolResult } from "./wake-inbox.ts";

const PLACEHOLDER_ENVIRONMENT_ID = "00000000-0000-4000-8000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { SETUP_COOKIE_NAME, hashPassword, verifyPassword };
export const SETUP_SESSION_PURPOSE = "setup_session";
export const SETUP_SESSION_TTL_SEC = 43_200;
const REAUTH_ALERT_WINDOW_MS = 86_400_000;
const WORKER_REAUTH_HINT = "Open reauthUrl in a browser to sign in again.";
const WORKER_REAUTH_FALLBACK = "Sign in again from the setup page.";
const OUTBOX_LEASE_MS = 300_000;
const PRUNE_INTERVAL_MS = 3_600_000;
const AUTO_ENROLL_INTERVAL_MS = 30_000;
const MAX_WEBHOOK_BYTES = 256 * 1024;
const MAX_CHALLENGE_BYTES = 8 * 1024;
const HUMAN_KINDS = new Set<ReceiverKind>(["ntfy", "discord", "slack", "feishu", "telegram"]);

export type BridgeSession = {
  listEvents(): Promise<ListedEventType[]>;
  subscribe(params: Record<string, unknown>): Promise<unknown>;
  poll(request: {
    name: PollSelection["pollTypes"][number];
    arguments: PollArguments;
    cursor: string | null;
    maxEvents?: number;
  }): Promise<PollPage>;
  readThread(input: { environmentId: string; threadId: string }): Promise<
    { available: false } | { available: true; view: Parameters<typeof wakesFromSnapshot>[1] }
  >;
  listThreads(input: {
    environmentId: string;
    projectIds: readonly string[];
  }): Promise<
    { available: false } | { available: true; threads: Parameters<typeof enrollmentMatches>[1][] }
  >;
  readEnvironment?: () => Promise<{
    available: boolean;
    environmentId?: string;
    label?: string;
    serverVersion?: string;
  }>;
  close(): Promise<void>;
};

export type SessionFactory = (provider: OAuthClientProvider, config?: CfConfig) => Promise<BridgeSession>;

export type FinishAuth = (
  provider: OAuthClientProvider,
  params: URLSearchParams,
  config?: CfConfig,
) => Promise<void>;

export type SyncResult = {
  ingress: "webhook" | "poll" | "skipped";
  auth: "ok" | "reauth_required";
};

export type RuntimeOptions = {
  sql: CfSqlStorage;
  config?: CfConfig;
  env?: CfEnv;
  fetchImpl: FetchLike;
  clock: Clock;
  sessionFactory: SessionFactory;
  finishAuth?: FinishAuth;
  scheduleAlarm?: (epochMs: number) => void | Promise<void>;
  log?: Logger;
};

type ReplayItem = {
  id: number;
  target: string;
  action: "dry-run" | "accepted" | "failed" | "unresolved";
};

function json(body: unknown, status = 200, extra?: HeadersInit): Response {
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

function stripPlaceholderUrl(value: string): string {
  return isPlaceholderUrl(value) ? "" : value;
}

function stripPlaceholderUuid(value: string): string {
  return isPlaceholderUuid(value) ? "" : value;
}

function present(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  return value;
}



function html(message: string, status = 200): Response {
  return new Response(`<!doctype html><title>Sign-in</title><p>${message}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readOptionalText(
  record: Record<string, unknown>,
  key: string,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return { ok: true, value: null };
  const value = record[key];
  if (typeof value !== "string") return { ok: false, error: `${key} must be a string` };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function nullableString(record: Record<string, unknown>, key: string): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  const value = record[key];
  if (value === null) return null;
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  const raw = await request.text();
  if (raw.length > 65_536) return undefined;
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

async function readPingTarget(request: Request): Promise<string | null | Response> {
  const raw = await request.text();
  if (raw.length > 65_536) return json({ error: "invalid json" }, 400);
  if (raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const record = asRecord(parsed);
  if (!record) return json({ error: "invalid json" }, 400);
  if (!Object.prototype.hasOwnProperty.call(record, "target")) return null;
  const value = record.target;
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) return json({ error: "target must be a string" }, 400);
  return value;
}

function sameRegistration(left: Registration, right: Registration): boolean {
  return left.environmentId === right.environmentId && left.threadId === right.threadId && left.runId === right.runId;
}

function allowsSnapshot(whitelist: Whitelist, registration: Registration): boolean {
  const environmentAndThread = allows({ ...whitelist, runIds: [] }, registration, registration.runId);
  if (!environmentAndThread) return false;
  if (registration.runId === null) return true;
  return allows(whitelist, registration, registration.runId);
}

function subscriptionArguments(config: CfConfig, registrations: readonly Registration[]): PollArguments {
  const threadIds = [...new Set(registrations.map((registration) => registration.threadId))];
  const everyProject = registrations.length > 0 && registrations.every((registration) => registration.projectId !== null);
  const projectIds = everyProject
    ? [
        ...new Set(
          registrations
            .map((registration) => registration.projectId)
            .filter((projectId): projectId is string => projectId !== null),
        ),
      ]
    : undefined;
  return {
    threadIds,
    ...(projectIds && projectIds.length > 0 ? { projectIds } : {}),
    workflowRunIds: config.workflowRunIds,
    includeSubagentChildren: config.includeSubagentChildren ? true : undefined,
  };
}

function watchFromWebhook(selection: WebhookSelection): PollSelection["watch"] {
  if (selection.watch === "webhook") return "polling";
  if (selection.watch === "not_webhook") return "not_pollable";
  return "absent";
}

function subscriptionLive(row: SubscriptionRow, nowMs: number): boolean {
  if (!row.expiresAt) return true;
  const expires = Date.parse(row.expiresAt);
  if (Number.isNaN(expires)) return true;
  return expires > nowMs;
}

function targetLabel(name: string | null): string {
  return name && name.length > 0 ? name : "default";
}

function hostOf(url: string): string {
  if (url.trim().length === 0) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function isThreadWake(body: Wake["body"] | DaemonPingBody | ReauthAlertBody): body is Wake["body"] {
  return body.eventType !== "daemon.ping" && body.eventType !== "daemon.reauth_required" && body.threadId.length > 0;
}

function wakeTitleBlank(body: Wake["body"]): boolean {
  const title = body.title;
  return typeof title !== "string" || title.trim().length === 0;
}

function httpsOnly(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("https://")) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
    return value;
  } catch {
    return null;
  }
}

function safeRecentEvent(row: RecentOutboxRow) {
  let record: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(row.bodyJson) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      record = parsed as Record<string, unknown>;
    }
  } catch {
    record = undefined;
  }
  const titleValue = record?.title;
  const title = typeof titleValue === "string" && titleValue.trim().length > 0 ? titleValue.trim() : null;
  const notice = record && typeof record.notice === "object" && record.notice !== null ? (record.notice as Record<string, unknown>) : undefined;
  const noticeClass = notice && typeof notice.class === "string" && notice.class.length > 0 ? notice.class : null;
  const outcome = record && typeof record.outcome === "string" && record.outcome.length > 0 ? record.outcome : null;
  const eventType =
    record && typeof record.eventType === "string" && record.eventType.length > 0 ? record.eventType : row.eventType;
  return {
    id: row.id,
    eventType,
    status: row.status,
    attempts: row.attempts,
    target: targetLabel(row.webhookTarget),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    title,
    link: record ? httpsOnly(record.link) : null,
    noticeClass,
    outcome,
  };
}

function publicRegistration(row: Registration) {
  return {
    environmentId: row.environmentId,
    threadId: row.threadId,
    runId: row.runId,
    projectId: row.projectId,
    title: row.title,
    link: row.link,
    chatId: row.chatId,
    conversationId: row.conversationId,
    sessionId: row.sessionId,
    replyTo: row.replyTo,
    webhookTarget: row.webhookTarget,
    registeredAt: row.registeredAt,
    lastEventType: row.lastEventType,
    lastKnownStatus: row.lastKnownStatus,
    lastOutcome: row.lastOutcome,
    lastNoticeClass: row.lastNoticeClass,
  };
}

export class WakeBridgeRuntime {
  readonly store: SqlStore;
  readonly config: CfConfig;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;
  private readonly sessionFactory: SessionFactory;
  private readonly finishAuth: FinishAuth | undefined;
  private readonly scheduleAlarm: RuntimeOptions["scheduleAlarm"];
  private readonly sink: Logger;
  private readonly redactions: string[];
  private notedListSkip = false;
  private lastAutoEnrollAt: number | undefined;
  private lastPruneAt: number | undefined;

  constructor(options: RuntimeOptions) {
    if (!options.config && !options.env) throw new Error("WakeBridgeRuntime requires config or env");
    this.config = options.config ?? parseCfConfig(options.env as CfEnv);
    this.store = new SqlStore(options.sql);
    this.fetchImpl = options.fetchImpl;
    this.clock = options.clock;
    this.sessionFactory = options.sessionFactory;
    this.finishAuth = options.finishAuth;
    this.scheduleAlarm = options.scheduleAlarm;
    this.sink = options.log ?? { log: () => undefined };
    this.redactions = cfRedactionSecrets(this.config);
  }

  private logLine(line: string): void {
    const signing = this.store.getSigningSecret();
    const saved = this.store.getSetupOverrides();
    const secrets = [...this.redactions];
    for (const value of [saved.webhookUrl, saved.webhookSecret, saved.webhookChatId, saved.mcpProxySecret]) {
      if (value && value.length >= 4) secrets.push(value);
    }
    if (signing) secrets.push(signing);
    const sessionKey = this.store.getSetupSessionKey();
    if (sessionKey && sessionKey.length >= 4) secrets.push(sessionKey);
    const passwordHash = this.store.getSetupPasswordHash();
    if (passwordHash && passwordHash.length >= 4) secrets.push(passwordHash);
    for (const channel of this.store.getExtraChannels()) {
      for (const value of [channel.url, channel.secret, channel.chatId]) {
        if (value && value.length >= 4) secrets.push(value);
      }
    }
    this.sink.log(redact(line, secrets));
  }

  private sessionSigningSecret(): string {
    const key = this.store.getSetupSessionKey();
    if (this.hasBootstrapPassword() && key && key.length > 0) return key;
    if (this.live().adminSecret.length > 0) return this.live().adminSecret;
    return key ?? "";
  }

  private setupCsrfSecret(): string {
    return this.sessionSigningSecret();
  }

  private async setupSessionKeyMaterial(): Promise<string> {
    return derivePurposeKey(this.sessionSigningSecret(), SETUP_SESSION_PURPOSE);
  }

  private reauthSigningSecret(): string {
    const session = this.sessionSigningSecret();
    if (session.length > 0) return session;
    const signing = this.store.getSigningSecret();
    return signing && signing.length > 0 ? signing : "";
  }

  private async reauthKeyMaterial(): Promise<string> {
    return derivePurposeKey(this.reauthSigningSecret(), REAUTH_LINK_PURPOSE);
  }

  private async issueSetupCookie(epoch: number): Promise<string | undefined> {
    const secret = await this.setupSessionKeyMaterial();
    if (secret.length === 0) return undefined;
    const token = await signSetupSession({
      secret,
      expSec: Math.floor(this.clock.now() / 1000) + SETUP_SESSION_TTL_SEC,
      epoch,
    });
    return setupCookie(token, SETUP_SESSION_TTL_SEC);
  }

  private async verifySetupPasswordForOAuth(password: string, url: URL): Promise<SetupPasswordResult> {
    const nowMs = this.clock.now();
    const admin = this.live().adminSecret;
    if (admin.length > 0 && (await secretEqual(password, admin))) return this.finishCredentialSession(url);
    const reservation = this.store.reserveLoginAttempt(nowMs);
    if (reservation.status === "locked") return { ok: false, lockedRetryAfterSec: reservation.retryAfterSec };
    const hash = this.store.getSetupPasswordHash();
    const accepted = Boolean(hash && hash.length > 0 && password.length > 0 && (await verifyPassword(password, hash)));
    if (!accepted) {
      if (reservation.retryAfterSec > 0) return { ok: false, lockedRetryAfterSec: reservation.retryAfterSec };
      return { ok: false };
    }
    return this.finishCredentialSession(url);
  }

  private async finishCredentialSession(url: URL): Promise<SetupPasswordResult> {
    const cookie = await this.issueSetupCookie(this.store.getSessionEpoch());
    if (!cookie) return { ok: false };
    this.store.clearLoginLock();
    this.notePublicBase(url);
    return { ok: true, setCookie: cookie };
  }

  hasBootstrapPassword(): boolean {
    return (this.store.getSetupPasswordHash()?.length ?? 0) > 0;
  }

  private isSetupInitialized(): boolean {
    return this.live().adminSecret.length > 0 || this.hasBootstrapPassword();
  }

  private logger(): Logger {
    return { log: (line: string) => this.logLine(line) };
  }

  private targetFor(registration: Registration, projectId: string | null, title: string | null = null): string | null {
    const explicit = registration.webhookTarget?.trim() ?? "";
    if (explicit.length > 0) return explicit;
    const matched = matchExtraChannelTarget(this.store.getExtraChannels(), {
      projectId: projectId ?? registration.projectId,
      title: title ?? registration.title,
    });
    if (matched !== undefined) return matched;
    return selectWebhookTargetName({
      registrationTarget: registration.webhookTarget,
      projectId: projectId ?? registration.projectId,
      environmentId: registration.environmentId,
      byProject: this.live().webhookTargetByProject,
      byEnvironment: this.live().webhookTargetByEnvironment,
    });
  }

  private retireIfDone(registration: Registration, watch: PollSelection["watch"], retiredAt: string): void {
    if (!shouldAutoUnregister({ enabled: this.live().autoUnregister, registration, watch })) return;
    this.store.removeRegistration(registration.environmentId, registration.threadId, registration.runId);
    this.store.recordRetiredThread(
      registration.environmentId,
      registration.threadId,
      registration.settledRunId,
      retiredAt,
    );
    this.logLine(`auto-unregister thread=${registration.threadId}`);
  }

  private storedWatch(): PollSelection["watch"] {
    const row = this.store.getSubscription("pr.watch_wake");
    if (!row || !subscriptionLive(row, this.clock.now())) return "absent";
    return "polling";
  }

  private subscriptionAllowed(name: string, header: string): boolean {
    const active = this.store
      .listSubscriptions()
      .filter((row) => row.eventType === name && subscriptionLive(row, this.clock.now()));
    if (active.length === 0) return true;
    return active.some((row) => row.subscriptionId.length > 0 && row.subscriptionId === header);
  }

  async fetch(request: Request, waitUntil?: (promise: Promise<unknown>) => void): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/") {
        return new Response(null, { status: 302, headers: { location: "/setup" } });
      }
      if (request.method === "GET" && url.pathname === "/setup") return await this.setupPage(request, url);
      if (url.pathname === "/setup/api" || url.pathname.startsWith("/setup/api/")) {
        return await this.setupApi(request, url);
      }
      if (request.method === "POST" && url.pathname === "/webhook") return await this.webhook(request);
      if (request.method === "GET" && url.pathname === "/admin/status") return await this.adminStatus(request);
      if (request.method === "POST" && url.pathname === "/admin/register") return await this.adminRegister(request);
      if (request.method === "POST" && url.pathname === "/admin/unregister") return await this.adminUnregister(request);
      if (request.method === "POST" && url.pathname === "/admin/replay") return await this.adminReplay(request);
      if (request.method === "POST" && url.pathname === "/admin/sync") return await this.adminSync(request);
      if (request.method === "POST" && url.pathname === "/admin/ping") return await this.adminPing(request);
      if (request.method === "GET" && url.pathname === "/oauth/start") return await this.oauthStart(request, url);
      if (request.method === "GET" && url.pathname === "/oauth/callback") return await this.oauthCallback(url);
      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
        if (!this.live().enableMcpProxy) return json({ error: "not found" }, 404);
        return await this.mcpProxy(request, url, waitUntil);
      }
      if (isMcpOAuthPath(url.pathname)) {
        return await handleMcpOAuthRequest({
          request,
          url,
          publicBaseUrl: this.live().publicBaseUrl,
          proxyEnabled: this.live().enableMcpProxy,
          store: this.store,
          nowMs: this.clock.now(),
          isSetupInitialized: this.isSetupInitialized(),
          isSetupAuthorized: () => this.isSetupAuthorized(request),
          verifySetupPassword: (password) => this.verifySetupPasswordForOAuth(password, url),
          csrfSecret: () => this.setupCsrfSecret(),
          denyTools: this.live().mcpProxyDenyTools,
          extraTargets: this.store.getExtraChannels().map((channel) => channel.name),
          consentWake: {
            bound: (clientId) => this.store.getExtraChannels().some((channel) => channel.ownerClientId === clientId),
            save: (clientId, clientName, draft) => this.saveConsentWake(clientId, clientName, draft),
            test: (name) => this.deliverPing(name),
          },
          log: (line) => this.logLine(line),
        });
      }
      return json({ error: "not found" }, 404);
    } catch (error) {
      if (error instanceof ReauthRequiredError) {
        await this.noteReauth(error.status);
        return json({ ok: true, auth: "reauth_required" });
      }
      this.logLine("request failed");
      return json({ error: "internal error" }, 500);
    }
  }

  effectiveConfig(): CfConfig {
    const base = this.config;
    const saved = this.store.getSetupOverrides();
    const t3McpUrl = present(saved.t3McpUrl) ?? stripPlaceholderUrl(base.t3McpUrl);
    const publicBaseUrl = present(saved.publicBaseUrl) ?? stripPlaceholderUrl(base.publicBaseUrl);
    const environmentId = present(saved.environmentId) ?? stripPlaceholderUuid(base.environmentId);
    const webhookUrl = present(saved.webhookUrl) ?? stripPlaceholderUrl(base.webhookUrl);
    const webhookSecret = present(saved.webhookSecret) ?? base.webhookSecret;
    const enableMcpProxy = saved.enableMcpProxy ?? base.enableMcpProxy;
    const mcpProxySecret = present(saved.mcpProxySecret) ?? base.mcpProxySecret;
    const mcpProxyDenyTools = saved.mcpProxyDenyTools ?? base.mcpProxyDenyTools;
    const environmentIds = [...base.enrollment.environmentIds];
    const savedEnvironment = present(saved.environmentId);
    const savedEnvironmentValid = savedEnvironment !== undefined && !isPlaceholderUuid(savedEnvironment);
    const shouldEnroll = saved.autoEnrollAll !== "false" && (savedEnvironmentValid || saved.autoEnrollAll === "true");
    const candidate = savedEnvironmentValid && savedEnvironment ? savedEnvironment : environmentId;
    if (shouldEnroll && candidate.length > 0 && !isPlaceholderUuid(candidate) && !environmentIds.includes(candidate)) {
      environmentIds.push(candidate);
    }
    return {
      ...base,
      t3McpUrl,
      publicBaseUrl,
      environmentId,
      webhookUrl,
      webhookSecret,
      enableMcpProxy,
      mcpProxySecret,
      mcpProxyDenyTools,
      enrollment: {
        projectIds: base.enrollment.projectIds,
        titlePrefixes: base.enrollment.titlePrefixes,
        environmentIds,
      },
    };
  }

  private live(): CfConfig {
    return this.effectiveConfig();
  }

  private defaultChannel(): ChannelConfig {
    const saved = this.store.getSetupOverrides();
    const config = this.live();
    const kind = saved.webhookKind ?? "bearer";
    if (kind === "bearer") {
      return { kind, url: config.webhookUrl, secret: config.webhookSecret };
    }
    const rawUrl = saved.webhookUrl ?? "";
    const url = kind === "ntfy" ? (normalizeNtfyUrl(rawUrl) ?? rawUrl) : rawUrl;
    const channel: ChannelConfig = { kind, url, secret: saved.webhookSecret ?? "" };
    if (saved.webhookChatId && saved.webhookChatId.length > 0) channel.chatId = saved.webhookChatId;
    return channel;
  }

  private channelOf(extra: ExtraChannel): ChannelConfig {
    return {
      kind: extra.kind,
      url: extra.url,
      secret: extra.secret,
      ...(extra.chatId ? { chatId: extra.chatId } : {}),
    };
  }

  private extraByName(name: string): ExtraChannel | undefined {
    return this.store.getExtraChannels().find((channel) => channel.name === name);
  }

  private humanReady(channel: ChannelConfig): boolean {
    return HUMAN_KINDS.has(channel.kind) && isChannelConfigured(channel);
  }

  private humanDestination(target: string | null): boolean {
    if (target === null) {
      if (this.humanReady(this.defaultChannel())) return true;
      return this.store.getExtraChannels().some((extra) => extra.fanOut && this.humanReady(this.channelOf(extra)));
    }
    const extra = this.extraByName(target);
    if (extra) return this.humanReady(this.channelOf(extra));
    return false;
  }

  private namedTargetReady(target: string): boolean {
    const extra = this.extraByName(target);
    if (extra) return isChannelConfigured(this.channelOf(extra));
    return resolveCfWebhook(this.live(), target) !== undefined;
  }

  private storedThreadTitle(environmentId: string, threadId: string): string | undefined {
    for (const row of this.store.listRegistrations()) {
      if (row.environmentId !== environmentId || row.threadId !== threadId) continue;
      const title = row.title?.trim() ?? "";
      if (title.length > 0) return title;
    }
    return undefined;
  }

  private cacheThreadTitle(environmentId: string, threadId: string, title: string): void {
    for (const row of this.store.listRegistrations()) {
      if (row.environmentId !== environmentId || row.threadId !== threadId) continue;
      if ((row.title ?? "").trim().length > 0) continue;
      this.store.upsertRegistration({ ...row, title });
    }
  }

  private async fetchThreadTitle(environmentId: string, threadId: string): Promise<string | undefined> {
    let session: BridgeSession | undefined;
    try {
      session = await this.sessionFactory(this.provider(() => undefined), this.live());
      const read = await session.readThread({ environmentId, threadId });
      if (!read.available) return undefined;
      const title = read.view.title?.trim() ?? "";
      if (title.length === 0) return undefined;
      try {
        this.cacheThreadTitle(environmentId, threadId, title);
      } catch {
        // Title caching is best-effort. Delivery still uses the fetched title.
      }
      return title;
    } catch {
      return undefined;
    } finally {
      await session?.close().catch(() => undefined);
    }
  }

  private async enrichWakeBody(
    body: Wake["body"] | DaemonPingBody | ReauthAlertBody,
    target: string | null,
  ): Promise<Wake["body"] | DaemonPingBody | ReauthAlertBody> {
    if (!isThreadWake(body) || !wakeTitleBlank(body) || !this.humanDestination(target)) return body;
    const environmentId = body.environmentId.length > 0 ? body.environmentId : this.live().environmentId;
    const stored = this.storedThreadTitle(environmentId, body.threadId);
    if (stored) return { ...body, title: stored };
    if (this.store.authView().status !== "ok") return body;
    const fetched = await this.fetchThreadTitle(environmentId, body.threadId);
    if (!fetched) return body;
    return { ...body, title: fetched };
  }

  private async postConfigured(
    channel: ChannelConfig,
    body: Wake["body"] | DaemonPingBody | ReauthAlertBody,
    dedupKey: string,
    timeoutMs: number,
  ): Promise<DeliveryResult> {
    return postChannelWake({
      channel,
      body,
      dedupKey,
      fetchImpl: this.fetchImpl,
      clock: this.clock,
      log: this.logger(),
      timeoutMs,
    });
  }

  private async fanOutExtras(
    body: Wake["body"] | DaemonPingBody | ReauthAlertBody,
    dedupKey: string,
    timeoutMs: number,
  ): Promise<void> {
    const extras = this.store.getExtraChannels().filter((channel) => channel.fanOut);
    await Promise.all(
      extras.map(async (extra) => {
        const label = `extra channel name=${extra.name}`;
        try {
          const channel = this.channelOf(extra);
          if (!isChannelConfigured(channel)) {
            if (isThreadWake(body)) this.store.noteWakeInbox({ dedupKey, body }, extra.name, "unresolved");
            this.logLine(`${label} outcome=unresolved`);
            return;
          }
          const result = await this.postConfigured(channel, body, dedupKey, timeoutMs);
          if (isThreadWake(body)) {
            this.store.noteWakeInbox({ dedupKey, body }, extra.name, result.outcome === "accepted" ? "accepted" : "failed");
          }
          this.logLine(`${label} outcome=${result.outcome}`);
        } catch {
          if (isThreadWake(body)) this.store.noteWakeInbox({ dedupKey, body }, extra.name, "failed");
          this.logLine(`${label} outcome=failed`);
        }
      }),
    );
  }

  private async deliverWake(
    target: string | null,
    rawBody: Wake["body"] | DaemonPingBody | ReauthAlertBody,
    dedupKey: string,
  ): Promise<DeliveryResult | { outcome: "unresolved" }> {
    const annotated = annotateThreadWake(rawBody, target ? this.extraByName(target) : undefined);
    const body = await this.enrichWakeBody(annotated, target);
    const timeoutMs = this.live().webhookTimeoutMs;
    if (target === null) {
      const channel = this.defaultChannel();
      if (!isChannelConfigured(channel)) return { outcome: "unresolved" };
      const primary = await this.postConfigured(channel, body, dedupKey, timeoutMs);
      try {
        await this.fanOutExtras(body, dedupKey, timeoutMs);
      } catch {
        this.logLine("extra channel fan-out failed");
      }
      return primary;
    }
    const extra = this.extraByName(target);
    if (extra) {
      const channel = this.channelOf(extra);
      if (!isChannelConfigured(channel)) return { outcome: "unresolved" };
      return this.postConfigured(channel, body, dedupKey, timeoutMs);
    }
    const delivery = resolveCfWebhook(this.live(), target);
    if (!delivery) return { outcome: "unresolved" };
    return postWake({
      url: delivery.url,
      secret: delivery.secret,
      body,
      dedupKey,
      fetchImpl: this.fetchImpl,
      clock: this.clock,
      log: this.logger(),
      timeoutMs,
    });
  }

  private notePublicBase(url: URL): void {
    if (url.protocol !== "https:") return;
    const host = url.hostname;
    if (host.endsWith(".internal") || host.endsWith(".example.invalid")) return;
    const current = this.live().publicBaseUrl;
    if (current.length > 0 && !isPlaceholderUrl(current)) return;
    this.store.setSetupOverrides({ publicBaseUrl: url.origin });
  }

  private async guardAdmin(request: Request): Promise<Response | undefined> {
    const auth = await this.adminAccess(request);
    if (auth === "ok") {
      this.notePublicBase(new URL(request.url));
      return undefined;
    }
    if (typeof auth === "object") {
      return json({ error: "unauthorized" }, 429, { "retry-after": String(auth.retryAfterSec) });
    }
    return json({ error: "unauthorized" }, 401);
  }

  private async adminAccess(request: Request): Promise<"ok" | "unauthorized" | { retryAfterSec: number }> {
    if (this.live().adminSecret.length === 0) return "unauthorized";
    const token = bearerToken(request);
    if (!token) return "unauthorized";
    if (await secretEqual(token, this.live().adminSecret)) {
      this.store.clearLoginLock();
      return "ok";
    }
    const reservation = this.store.reserveLoginAttempt(this.clock.now());
    if (reservation.status === "locked" || reservation.retryAfterSec > 0) {
      return { retryAfterSec: reservation.retryAfterSec };
    }
    return "unauthorized";
  }

  private async webhook(request: Request): Promise<Response> {
    const raw = await request.text();
    if (raw.length > MAX_WEBHOOK_BYTES) return json({ error: "payload too large" }, 413);
    const secret = this.store.getSigningSecret();
    if (!secret) return json({ error: "unauthorized" }, 401);
    const verified = await verifyStandardWebhook({
      secret,
      headers: request.headers,
      rawBody: raw,
      nowSec: Math.floor(this.clock.now() / 1000),
    });
    if (!verified) return json({ error: "unauthorized" }, 401);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return json({ error: "invalid json" }, 400);
    }
    const delivery = parseWebhookDelivery(parsed);
    if (delivery.kind === "verification") {
      const body = JSON.stringify({ challenge: delivery.challenge });
      if (body.length > MAX_CHALLENGE_BYTES) return json({ error: "challenge too large" }, 400);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (delivery.kind !== "event") return json({ ok: true });
    if (!isPollEventType(delivery.name)) {
      this.logLine(`unknown event type=${delivery.name} not forwarded`);
      return json({ ok: true });
    }
    const subscriptionId = request.headers.get("x-mcp-subscription-id") ?? "";
    if (!this.subscriptionAllowed(delivery.name, subscriptionId)) return json({ error: "unauthorized" }, 401);
    await this.ingestDelivery(delivery.name, delivery.event);
    return json({ ok: true });
  }

  private async ingestDelivery(name: PollEventType, event: PollEvent): Promise<void> {
    await this.ingestClaimed(name, event, this.storedWatch());
  }

  private async ingestClaimed(
    name: Parameters<typeof ingestEvent>[0]["claimedType"],
    event: PollEvent,
    watch: PollSelection["watch"],
  ): Promise<void> {
    this.maybeEnrollFromEvent(event);
    const ingress = ingestEvent({
      claimedType: name,
      event,
      registrations: this.store.listRegistrations(),
      whitelist: this.live().whitelist,
      includeSubagentChildren: this.live().includeSubagentChildren,
    });
    if (ingress.disposition === "unknown") {
      this.logLine(`unknown event type=${ingress.eventType} thread=${ingress.threadId} not forwarded`);
      return;
    }
    if (ingress.disposition !== "wake") return;
    const now = iso(this.clock);
    this.store.transaction(() => {
      const registration =
        this.store.listRegistrations().find((row) => sameRegistration(row, ingress.registration)) ??
        ingress.registration;
      const routed = this.routedWake(ingress.wake, registration);
      if (!this.store.acceptWake(routed.wake, now, routed.target)) return;
      const next = nextRegistration(registration, ingress.wake);
      this.store.upsertRegistration(next);
      this.retireIfDone(next, watch, now);
    });
    await this.drain();
  }

  private maybeEnrollFromEvent(event: PollEvent): void {
    const config = this.live();
    if (!enrollmentConfigured(config.enrollment)) return;
    const data = asRecord(event.data);
    if (!data) return;
    if (data.isSubagentChild === true && !config.includeSubagentChildren) return;
    const threadId = asString(data.threadId);
    const environmentId = asString(data.environmentId) ?? config.environmentId;
    if (!threadId || !environmentId) return;
    const already = this.store
      .listRegistrations()
      .some((row) => row.environmentId === environmentId && row.threadId === threadId);
    if (already) return;
    const runId = asString(data.runId) ?? null;
    const candidate = {
      environmentId,
      threadId,
      projectId: asString(data.projectId) ?? null,
      title: asString(data.title) ?? null,
      link: asString(data.link) ?? null,
      latestRunId: runId,
    };
    if (!enrollmentMatches(config.enrollment, candidate) || !enrollmentVisible(config.whitelist, candidate)) return;
    const retired = this.store.getRetiredThread(environmentId, threadId);
    if (retired) {
      if (runId && runId !== retired.retiredRunId) {
        this.store.clearRetiredThread(environmentId, threadId);
      } else {
        return;
      }
    }
    this.store.upsertRegistration(
      emptyRegistration({
        environmentId,
        threadId,
        runId: null,
        projectId: candidate.projectId,
        title: candidate.title,
        link: candidate.link,
        registeredAt: iso(this.clock),
      }),
    );
    this.logLine("auto-enroll realtime=1");
  }

  private async adminStatus(request: Request): Promise<Response> {
    const denied = await this.guardAdmin(request);
    if (denied) return denied;
    const now = this.clock.now();
    return json({
      schemaVersion: 1,
      ingressMode: this.live().ingressMode,
      activeIngress: this.store.getMeta("active_ingress") ?? "idle",
      cursors: this.store.cursorViews().map((view) => ({
        eventType: view.eventType,
        present: view.cursor !== null && view.cursor.length > 0,
        ageMs:
          view.updatedAt && !Number.isNaN(Date.parse(view.updatedAt))
            ? Math.max(0, now - Date.parse(view.updatedAt))
            : null,
      })),
      outbox: this.store.counts(),
      registrations: this.store.listRegistrations().map(publicRegistration),
      auth: this.store.authView(),
      subscriptions: this.store.listSubscriptions().map((row) => ({
        eventType: row.eventType,
        id: row.subscriptionId,
        expiresAt: row.expiresAt,
        updatedAt: row.updatedAt,
      })),
      mcpProxyEnabled: this.live().enableMcpProxy,
      muted: this.store.isMuted(),
      ...this.store.lastSyncView(),
    });
  }

  private async adminRegister(request: Request): Promise<Response> {
    const denied = await this.guardAdmin(request);
    if (denied) return denied;
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const threadId = stringField(body, "threadId");
    const environmentId = stringField(body, "environmentId") ?? this.live().environmentId;
    if (!threadId || !environmentId) return json({ error: "threadId and environmentId are required" }, 400);
    const runId = nullableString(body, "runId") ?? null;
    const now = iso(this.clock);
    const existing = this.store
      .listRegistrations()
      .find((row) => row.environmentId === environmentId && row.threadId === threadId && (row.runId ?? null) === runId);
    const base =
      existing ??
      emptyRegistration({
        environmentId,
        threadId,
        runId,
        projectId: nullableString(body, "projectId") ?? null,
        title: nullableString(body, "title") ?? null,
        link: nullableString(body, "link") ?? null,
        registeredAt: now,
      });
    const overlay = (key: "projectId" | "title" | "link" | "chatId" | "conversationId" | "sessionId" | "replyTo" | "webhookTarget") =>
      nullableString(body, key) === undefined ? base[key] : nullableString(body, key) ?? null;
    const next: Registration = {
      ...base,
      projectId: overlay("projectId"),
      title: overlay("title"),
      link: overlay("link"),
      chatId: overlay("chatId"),
      conversationId: overlay("conversationId"),
      sessionId: overlay("sessionId"),
      replyTo: overlay("replyTo"),
      webhookTarget: overlay("webhookTarget"),
    };
    this.store.transaction(() => {
      this.store.upsertRegistration(next);
      this.store.clearRetiredThread(environmentId, threadId);
    });
    return json({ ok: true });
  }

  private async mcpProxy(
    request: Request,
    url: URL,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<Response> {
    const accessToken = this.provider(() => undefined).tokens()?.access_token;
    return handleMcpProxy({
      request,
      url,
      config: this.live(),
      fetchImpl: this.fetchImpl,
      upstreamAccessToken: typeof accessToken === "string" && accessToken.length > 0 ? accessToken : undefined,
      onUpstreamReauth: (status) => this.noteReauth(status),
      onAutoRegister: (registration) => this.autoRegisterFromProxy(registration),
      onSyntheticTool: (name, args, caller) => this.syntheticMcpTool(name, args, caller),
      extraTargets: this.store.getExtraChannels().map((channel) => channel.name),
      verifyOAuthToken: async (token) => {
        const check = await verifyMcpOAuthAccessToken(token, this.store, this.clock.now());
        if (!check.valid) return { valid: false };
        return { valid: true, clientId: check.clientId, resource: check.resource };
      },
      wwwAuthenticate: buildMcpWwwAuthenticate(this.live().publicBaseUrl || url.origin, url.pathname),
      ...(waitUntil ? { waitUntil } : {}),
      log: (line) => this.logLine(line),
    });
  }

  private routedWake(wake: Wake, registration: Registration): { wake: Wake; target: string | null } {
    const routed = withRouting(wake, registration);
    const target = this.targetFor(registration, routed.body.projectId, routed.body.title ?? registration.title);
    const body = annotateThreadWake(routed.body, target ? this.extraByName(target) : undefined);
    return { wake: { ...routed, body }, target };
  }

  // Thread-scoped (runId null) so later t3_thread_send rounds and pr.watch_wake still match.
  // A near-term alarm refreshes events/subscribe only for a new thread or a changed target
  // while a webhook subscription is live. adminRegister must not arm that alarm.
  private async autoRegisterFromProxy(
    input: McpProxyRegistration & {
      binding?: boolean;
      context?: Partial<Record<"chatId" | "conversationId" | "sessionId" | "replyTo", string>>;
    },
  ): Promise<void> {
    const rows = this.store
      .listRegistrations()
      .filter((row) => row.environmentId === input.environmentId && row.threadId === input.threadId);
    const existing = rows.find((row) => row.runId === null);
    const isNewThread = rows.length === 0;
    const now = iso(this.clock);
    const base =
      existing ??
      emptyRegistration({
        environmentId: input.environmentId,
        threadId: input.threadId,
        runId: null,
        projectId: input.projectId,
        title: input.title,
        link: input.link,
        registeredAt: now,
      });
    const channels = this.store.getExtraChannels();
    const webhookTarget = input.binding
      ? (input.webhookTarget ?? base.webhookTarget)
      : resolveAutoWebhookTarget({
          caller: input.caller,
          explicit: input.webhookTarget,
          existing: base.webhookTarget,
          channels,
        });
    const extra = webhookTarget ? channels.find((channel) => channel.name === webhookTarget) : undefined;
    const contextValue = (key: "chatId" | "conversationId" | "sessionId" | "replyTo"): string | null => {
      const explicit = input.context?.[key];
      if (explicit && explicit.length > 0) return explicit;
      const current = base[key];
      if (current && current.length > 0) return current;
      const fromChannel = extra?.[key];
      if (fromChannel && fromChannel.length > 0) return fromChannel;
      return current ?? null;
    };
    const next: Registration = {
      ...base,
      runId: null,
      projectId: input.projectId ?? base.projectId,
      title: input.title ?? base.title,
      link: input.link ?? base.link,
      chatId: contextValue("chatId"),
      conversationId: contextValue("conversationId"),
      sessionId: contextValue("sessionId"),
      replyTo: contextValue("replyTo"),
      webhookTarget,
    };
    const targetChanged = existing !== undefined && (existing.webhookTarget ?? null) !== (next.webhookTarget ?? null);
    this.store.transaction(() => {
      this.store.upsertRegistration(next);
      this.store.clearRetiredThread(input.environmentId, input.threadId);
    });
    if (!this.scheduleAlarm || (!isNewThread && !targetChanged)) return;
    const live = this.store.listSubscriptions().some((row) => subscriptionLive(row, this.clock.now()));
    const activePoll = isNewThread && this.store.getMeta("active_ingress") === "poll";
    if (!live && !activePoll) return;
    try {
      await this.scheduleAlarm(this.clock.now() + 500);
    } catch {
      this.logLine("mcp proxy refresh alarm failed");
    }
  }

  private async syntheticMcpTool(
    name: string,
    args: Record<string, unknown>,
    caller: McpProxyCaller,
  ): Promise<SyntheticToolOutcome> {
    if (name === WAKE_REGISTER_CHANNEL_TOOL) return this.registerChannelFromProxy(args, caller);
    if (name === WAKE_BIND_THREAD_TOOL) return this.bindThreadFromProxy(args, caller);
    if (name === WAKE_INBOX_TOOL) return this.wakeInboxFromProxy(args, caller);
    if (name === WAKE_ACK_TOOL) return this.wakeAckFromProxy(args, caller);
    if (name === WAKE_STATUS_TOOL) return this.wakeStatusFromProxy(args, caller);
    return { isError: true, payload: { ok: false, error: "unknown tool" } };
  }

  private async registerChannelFromProxy(
    args: Record<string, unknown>,
    caller: McpProxyCaller,
  ): Promise<SyntheticToolOutcome> {
    if (Object.prototype.hasOwnProperty.call(args, "fanOut") && typeof args.fanOut !== "boolean") {
      return { isError: true, payload: { ok: false, error: "fanOut must be a boolean" } };
    }
    if (Object.prototype.hasOwnProperty.call(args, "test") && typeof args.test !== "boolean") {
      return { isError: true, payload: { ok: false, error: "test must be a boolean" } };
    }
    const body: Record<string, unknown> = {
      name: args.name,
      kind: args.kind === undefined ? "bearer" : args.kind,
      fanOut: typeof args.fanOut === "boolean" ? args.fanOut : false,
    };
    if (Object.prototype.hasOwnProperty.call(args, "webhookUrl")) body.webhookUrl = args.webhookUrl;
    if (Object.prototype.hasOwnProperty.call(args, "webhookSecret")) body.webhookSecret = args.webhookSecret;
    const context = contextFromArgs(args);
    if (!context.ok) return { isError: true, payload: { ok: false, error: context.error } };
    if (context.values.chatId) body.chatId = context.values.chatId;
    else if (Object.prototype.hasOwnProperty.call(args, "chatId")) body.chatId = args.chatId;
    if (context.values.conversationId) body.conversationId = context.values.conversationId;
    if (context.values.sessionId) body.sessionId = context.values.sessionId;
    if (context.values.replyTo) body.replyTo = context.values.replyTo;
    if (Object.prototype.hasOwnProperty.call(args, "projectIds")) body.projectIds = args.projectIds;
    if (Object.prototype.hasOwnProperty.call(args, "titlePrefixes")) body.titlePrefixes = args.titlePrefixes;
    const prepared = prepareExtraChannel(body, this.store.getExtraChannels(), randomHex(16), {
      allowPendingSecret: true,
      restrictOwner: caller.kind === "oauth",
      ownerClientId: caller.kind === "oauth" ? caller.clientId : null,
    });
    if (!prepared.ok) return { isError: true, payload: { ok: false, error: prepared.error } };
    this.store.setExtraChannels(prepared.channels);
    const channel = extraChannelView(prepared.channel);
    const needsSecret = !channel.configured;
    const payload: Record<string, unknown> = { ok: true, channel, needsSecret };
    const base = this.live().publicBaseUrl.replace(/\/+$/, "");
    const setupUrl = base.startsWith("https://") ? `${base}/setup` : undefined;
    if (base.startsWith("https://")) {
      payload.mcpUrl = `${base}${channel.mcpPath}`;
      if (needsSecret && setupUrl) payload.setupUrl = setupUrl;
    }
    const routing = prepared.channel.ownerClientId ? "automatic" : "manual";
    payload.environmentId = this.live().environmentId;
    payload.projectIds = channel.projectIds;
    payload.routing = routing;
    payload.nextSteps = registerNextSteps({
      needsSecret,
      routing,
      setupUrl,
      mcpPath: channel.mcpPath,
      name: channel.name,
    });
    const test = args.test === false ? false : true;
    if (needsSecret) {
      if (test) payload.ping = { outcome: "skipped", reason: "secret_required" };
      return { isError: false, payload };
    }
    if (!test) return { isError: false, payload };
    const result = await this.deliverPing(prepared.channel.name);
    const ping: { outcome: "accepted" | "failed" | "unresolved"; status?: number } = { outcome: result.outcome };
    if (result.outcome === "failed" && result.status !== undefined) ping.status = result.status;
    payload.ping = ping;
    return { isError: false, payload };
  }

  private async bindThreadFromProxy(
    args: Record<string, unknown>,
    caller: McpProxyCaller,
  ): Promise<SyntheticToolOutcome> {
    if (typeof args.threadId !== "string" || args.threadId.trim().length === 0) {
      return { isError: true, payload: { ok: false, error: "threadId is required" } };
    }
    if (typeof args.target !== "string" || args.target.trim().length === 0) {
      return { isError: true, payload: { ok: false, error: "target is required" } };
    }
    const threadId = args.threadId.trim();
    const target = args.target.trim();
    if (!this.knownProxyWakeTarget(target)) return { isError: true, payload: { ok: false, error: "unknown target" } };
    if (caller.kind === "oauth" && !Object.hasOwn(this.live().webhookTargets, target)) {
      const extra = this.extraByName(target);
      if (extra && (extra.ownerClientId ?? null) !== caller.clientId) {
        return { isError: true, payload: { ok: false, error: "channel owned by another client" } };
      }
    }
    let environmentId = this.live().environmentId;
    if (Object.prototype.hasOwnProperty.call(args, "environmentId")) {
      if (typeof args.environmentId !== "string") {
        return { isError: true, payload: { ok: false, error: "environmentId must be a string" } };
      }
      const trimmed = args.environmentId.trim();
      if (trimmed.length > 0) environmentId = trimmed;
    }
    if (environmentId.trim().length === 0) {
      return { isError: true, payload: { ok: false, error: "environmentId is required" } };
    }
    const title = readOptionalText(args, "title");
    if (!title.ok) return { isError: true, payload: { ok: false, error: title.error } };
    const link = readOptionalText(args, "link");
    if (!link.ok) return { isError: true, payload: { ok: false, error: link.error } };
    const context = contextFromArgs(args);
    if (!context.ok) return { isError: true, payload: { ok: false, error: context.error } };
    await this.autoRegisterFromProxy({
      environmentId,
      threadId,
      projectId: null,
      title: title.value,
      link: link.value,
      webhookTarget: target,
      binding: true,
      context: context.values,
    });
    return { isError: false, payload: { ok: true, threadId, environmentId, target } };
  }

  private knownProxyWakeTarget(target: string): boolean {
    if (Object.hasOwn(this.live().webhookTargets, target)) return true;
    return this.extraByName(target) !== undefined;
  }

  private async adminUnregister(request: Request): Promise<Response> {
    const denied = await this.guardAdmin(request);
    if (denied) return denied;
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const threadId = stringField(body, "threadId");
    const environmentId = stringField(body, "environmentId") ?? this.live().environmentId;
    if (!threadId || !environmentId) return json({ error: "threadId and environmentId are required" }, 400);
    const runId = nullableString(body, "runId") ?? null;
    const removed = this.store.removeRegistration(environmentId, threadId, runId);
    if (!removed) return json({ error: "registration not found" }, 404);
    return json({ ok: true });
  }

  private async adminReplay(request: Request): Promise<Response> {
    const denied = await this.guardAdmin(request);
    if (denied) return denied;
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const limit = body.limit === undefined ? 20 : body.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return json({ error: "limit must be an integer from 1 to 100" }, 400);
    }
    const id = body.id === undefined ? undefined : body.id;
    if (id !== undefined && (typeof id !== "number" || !Number.isInteger(id) || id < 1)) {
      return json({ error: "id must be a positive integer" }, 400);
    }
    const dryRun = body.dryRun === true;
    const rows = this.store.failedOutbox(limit, id);
    const items: ReplayItem[] = [];
    let stoppedForRateLimit = false;
    for (const row of rows) {
      const target = targetLabel(row.webhookTarget);
      if (dryRun) {
        items.push({ id: row.id, target, action: "dry-run" });
        continue;
      }
      const nowMs = this.clock.now();
      if (!this.store.canSend(target, this.live().maxSendsPerHour, nowMs, SEND_WINDOW_MS)) {
        this.logLine("rate limit reached, replay left failed");
        stoppedForRateLimit = true;
        continue;
      }
      if (!this.store.canFail(target, FAILURE_SENDS_PER_HOUR, nowMs, SEND_WINDOW_MS)) {
        this.logLine("failure budget reached, replay left failed");
        stoppedForRateLimit = true;
        continue;
      }
      if (row.webhookTarget === null) {
        if (!isChannelConfigured(this.defaultChannel())) {
          this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${target}`);
          this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
          items.push({ id: row.id, target, action: "unresolved" });
          continue;
        }
      } else if (!this.namedTargetReady(row.webhookTarget)) {
        this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${target}`);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
        items.push({ id: row.id, target, action: "unresolved" });
        continue;
      }
      let wakeBody: Wake["body"];
      try {
        wakeBody = JSON.parse(row.bodyJson) as Wake["body"];
      } catch {
        this.store.markOutbox(row.id, "failed", iso(this.clock), "bad outbox json");
        items.push({ id: row.id, target, action: "failed" });
        continue;
      }
      const result = await this.deliverWake(row.webhookTarget, wakeBody, row.dedupKey);
      if (result.outcome === "unresolved") {
        this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${target}`);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
        items.push({ id: row.id, target, action: "unresolved" });
        continue;
      }
      const now = iso(this.clock);
      this.store.transaction(() => {
        if (result.outcome === "accepted") this.store.recordSend(target, this.clock.now());
        else this.store.recordFailure(target, this.clock.now());
        this.store.markOutbox(row.id, result.outcome === "accepted" ? "accepted" : "failed", now, result.outcome === "accepted" ? null : "delivery failed");
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, result.outcome === "accepted" ? "accepted" : "failed");
      });
      items.push({ id: row.id, target, action: result.outcome === "accepted" ? "accepted" : "failed" });
    }
    return json({ items, stoppedForRateLimit });
  }

  private async adminSync(request: Request): Promise<Response> {
    const denied = await this.guardAdmin(request);
    if (denied) return denied;
    const result = await this.syncTick();
    return json({ ok: true, ingress: result.ingress, auth: result.auth });
  }

  private async adminPing(request: Request): Promise<Response> {
    const denied = await this.guardAdmin(request);
    if (denied) return denied;
    const target = await readPingTarget(request);
    if (target instanceof Response) return target;
    const label = targetLabel(target);
    const ping = await this.deliverPing(target);
    if (ping.outcome === "unresolved") return json({ error: "webhook target unresolved", target: label }, 400);
    if (ping.outcome === "accepted") return json({ ok: true, target: label, outcome: "accepted" });
    return json({ ok: false, target: label, outcome: "failed" }, 502);
  }

  private async deliverPing(
    target: string | null,
  ): Promise<{ outcome: "accepted" | "failed" | "unresolved"; status?: number }> {
    const config = this.live();
    if (target === null) {
      if (!isChannelConfigured(this.defaultChannel())) return { outcome: "unresolved" };
    } else if (!this.namedTargetReady(target)) {
      return { outcome: "unresolved" };
    }
    const body: DaemonPingBody = {
      schemaVersion: 1,
      source: "daemon",
      eventType: "daemon.ping",
      occurredAt: iso(this.clock),
      environmentId: config.environmentId,
      untrusted: true,
    };
    this.logLine(`daemon.ping target=${targetLabel(target)}`);
    try {
      const result = await this.deliverWake(target, body, `ping:${this.clock.now()}`);
      if (result.outcome === "unresolved") return { outcome: "unresolved" };
      if (result.outcome === "accepted") return { outcome: "accepted" };
      const match = /^http (\d{3})$/.exec(result.error);
      const status = match ? Number(match[1]) : undefined;
      return status !== undefined ? { outcome: "failed", status } : { outcome: "failed" };
    } catch {
      return { outcome: "failed" };
    }
  }

  private oauthMetadata(): OAuthClientMetadata {
    const base = this.live().publicBaseUrl.startsWith("https://")
      ? this.live().publicBaseUrl
      : "https://wake-bridge.invalid";
    return {
      client_name: "t3-mcp-events-wake",
      redirect_uris: [`${base}/oauth/callback`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  private provider(onRedirect: (url: URL) => void): SqlOAuthClientProvider {
    return new SqlOAuthClientProvider(this.store, this.oauthMetadata(), onRedirect);
  }

  private async authorizedStart(request: Request, url: URL): Promise<boolean> {
    if (await this.isSetupAuthorized(request)) return true;
    const signing = await this.reauthKeyMaterial();
    if (signing.length === 0) return false;
    const link = url.searchParams.get("token");
    if (!link) return false;
    return verifySignedLinkToken({
      secret: signing,
      token: link,
      purpose: REAUTH_LINK_PURPOSE,
      nowSec: Math.floor(this.clock.now() / 1000),
    });
  }

  private async oauthStart(request: Request, url: URL): Promise<Response> {
    if (!(await this.authorizedStart(request, url))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    if (!this.live().publicBaseUrl.startsWith("https://")) return json({ error: "PUBLIC_BASE_URL must be https" }, 400);
    let captured: URL | undefined;
    const provider = this.provider((target) => {
      captured = target;
    });
    try {
      const session = await this.sessionFactory(provider, this.live());
      await session.close().catch(() => undefined);
    } catch (error) {
      if (!captured) {
        if (error instanceof ReauthRequiredError || UnauthorizedError.isInstance(error)) {
          return json({ error: "unauthorized" }, 401);
        }
        throw error;
      }
    }
    if (!captured) {
      await this.syncTick();
      return new Response(
        '<!doctype html><title>Sign-in</title><p>Already signed in. You can close this tab.</p><meta http-equiv="refresh" content="1;url=/setup?oauth=ok"><a href="/setup?oauth=ok">Return to Setup</a>',
        { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
      );
    }
    const wantsJson = request.headers.get("accept")?.includes("application/json") === true;
    if (wantsJson) return json({ authorizationUrl: captured.toString() });
    return new Response(null, { status: 302, headers: { location: captured.toString() } });
  }

  private async oauthCallback(url: URL): Promise<Response> {
    const provider = this.provider(() => undefined);
    try {
      assertCallbackState(url.searchParams, provider.currentState());
    } catch {
      return html("The sign-in request was rejected.", 400);
    }
    if (!this.finishAuth) return json({ error: "oauth unavailable" }, 501);
    try {
      await this.finishAuth(provider, url.searchParams, this.live());
    } catch {
      return html("The sign-in request was rejected.", 400);
    }
    provider.clearOAuthState();
    this.store.clearAuthStatus();
    await this.syncTick();
    return new Response(
      '<!doctype html><title>Sign-in</title><p>Signed in. You can close this tab.</p><meta http-equiv="refresh" content="1;url=/setup?oauth=ok"><a href="/setup?oauth=ok">Return to Setup</a>',
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }

  async syncTick(): Promise<SyncResult> {
    let session: BridgeSession | undefined;
    let syncError = "";
    try {
      this.pruneIfDue();
      await this.drain();
      session = await this.sessionFactory(this.provider(() => undefined), this.live());
      await this.discoverEnvironment(session);
      await this.autoEnroll(session);
      const listed = await session.listEvents();
      if (this.webhookReady(listed)) {
        await this.subscribeAll(session, listed);
        this.store.setMeta("active_ingress", "webhook");
        return { ingress: "webhook", auth: "ok" };
      }
      await this.pollPass(session, listed);
      this.store.setMeta("active_ingress", "poll");
      if (this.store.listRegistrations().length > 0) await this.armPoll();
      return { ingress: "poll", auth: "ok" };
    } catch (error) {
      if (error instanceof ReauthRequiredError) {
        syncError = "reauth_required";
        await this.noteReauth(error.status);
        return { ingress: "skipped", auth: "reauth_required" };
      }
      if (UnauthorizedError.isInstance(error)) {
        syncError = "reauth_required";
        await this.noteReauth(401);
        return { ingress: "skipped", auth: "reauth_required" };
      }
      syncError = "sync_failed";
      throw error;
    } finally {
      try {
        this.store.recordLastSync(iso(this.clock), syncError);
      } finally {
        await session?.close().catch(() => undefined);
      }
    }
  }

  private webhookReady(listed: readonly ListedEventType[]): boolean {
    if (this.live().ingressMode === "poll") return false;
    if (!this.live().publicBaseUrl.startsWith("https://")) return false;
    return selectWebhookTypes(listed).requiredReady;
  }

  private ensureSigningSecret(): string {
    const existing = this.store.getSigningSecret();
    if (existing && existing.startsWith("whsec_")) return existing;
    const next = generateWebhookSecret();
    this.store.setSigningSecret(next);
    return next;
  }

  private async subscribeAll(session: BridgeSession, listed: readonly ListedEventType[]): Promise<void> {
    const selection = selectWebhookTypes(listed);
    const secret = this.ensureSigningSecret();
    const args = subscriptionArguments(this.live(), this.store.listRegistrations());
    const now = iso(this.clock);
    let truncated = false;
    for (const name of selection.webhookTypes) {
      const result = parseSubscribeResult(
        await session.subscribe(
          subscribeParams({
            name,
            url: `${this.live().publicBaseUrl}/webhook`,
            secret,
            cursor: this.store.getCursor(name),
            ttlMs: this.live().subscriptionTtlMs,
            arguments: args,
          }),
        ),
      );
      this.store.saveSubscription({
        eventType: name,
        subscriptionId: result.id,
        secret,
        expiresAt: result.expiresAt,
        updatedAt: now,
      });
      this.store.saveCursor(name, result.cursor, now);
      if (result.truncated) truncated = true;
      this.logLine(`subscribe type=${name} truncated=${result.truncated}`);
    }
    if (truncated) {
      await this.compensate(session, watchFromWebhook(selection));
    } else if (this.store.listRegistrations().some((registration) => !registration.snapshotted)) {
      await this.compensate(session, watchFromWebhook(selection), true);
    }
  }

  private async pollPass(session: BridgeSession, listed: readonly ListedEventType[]): Promise<void> {
    let selection: PollSelection;
    try {
      selection = selectPollTypes(listed);
    } catch {
      this.logLine("poll skipped, required event types are not pollable");
      return;
    }
    if (this.store.listRegistrations().length === 0) return;
    const args = subscriptionArguments(this.live(), this.store.listRegistrations());
    for (const name of selection.pollTypes) {
      let cursor = this.store.getCursor(name);
      let page: PollPage;
      try {
        page = await session.poll({
          name,
          arguments: args,
          cursor,
          maxEvents: this.live().pollMaxEvents,
        });
      } catch (error) {
        if (!(error instanceof StaleCursorError)) throw error;
        this.logLine(`stale cursor type=${name}`);
        cursor = null;
        page = await session.poll({
          name,
          arguments: args,
          cursor,
          maxEvents: this.live().pollMaxEvents,
        });
      }
      if (page.truncated) {
        this.logLine(`truncated type=${name}`);
        await this.compensate(session, selection.watch);
      }
      const accepted = this.acceptPage(name, page, selection.watch);
      this.logLine(`poll type=${name} events=${page.events.length} accepted=${accepted} truncated=${page.truncated}`);
      await this.drain();
    }
  }

  private acceptPage(name: PollSelection["pollTypes"][number], page: PollPage, watch: PollSelection["watch"]): number {
    const now = iso(this.clock);
    const current = this.store.listRegistrations();
    const found: Array<{ wake: Wake; registration: Registration }> = [];
    for (const event of page.events) {
      const ingress = ingestEvent({
        claimedType: name,
        event,
        registrations: current,
        whitelist: this.live().whitelist,
        includeSubagentChildren: this.live().includeSubagentChildren,
      });
      if (ingress.disposition === "unknown") {
        this.logLine(`unknown event type=${ingress.eventType} thread=${ingress.threadId} not forwarded`);
        continue;
      }
      if (ingress.disposition === "wake") found.push({ wake: ingress.wake, registration: ingress.registration });
    }
    return this.store.transaction(() => {
      const rows = this.store.listRegistrations();
      let count = 0;
      for (const item of found) {
        const index = rows.findIndex((row) => sameRegistration(row, item.registration));
        const registration = index >= 0 ? rows[index] : item.registration;
        if (!registration) continue;
        const routed = this.routedWake(item.wake, registration);
        if (!this.store.acceptWake(routed.wake, now, routed.target)) continue;
        const next = nextRegistration(registration, item.wake);
        this.store.upsertRegistration(next);
        this.retireIfDone(next, watch, now);
        if (index >= 0) rows[index] = next;
        count += 1;
      }
      this.store.saveCursor(name, page.cursor, now);
      return count;
    });
  }

  private async compensate(
    session: BridgeSession,
    watch: PollSelection["watch"],
    onlyUnsnapshotted = false,
  ): Promise<void> {
    const now = iso(this.clock);
    const queued: Array<{ wake: Wake; target: string | null }> = [];
    const updates: Registration[] = [];
    for (const registration of this.store.listRegistrations()) {
      if (onlyUnsnapshotted && registration.snapshotted) continue;
      if (!allowsSnapshot(this.live().whitelist, registration)) continue;
      const read = await session.readThread({
        environmentId: registration.environmentId,
        threadId: registration.threadId,
      });
      if (!read.available) {
        this.logLine("thread snapshot skipped, t3_thread_read is unavailable");
        continue;
      }
      const found = wakesFromSnapshot(registration, read.view, now);
      const visible = found.filter((wake) => allows(this.live().whitelist, registration, wake.body.runId));
      if (visible.length === 0) {
        if (found.length === 0) updates.push(runningRegistration(registration, read.view));
        continue;
      }
      let next = registration;
      for (const wake of visible) {
        queued.push(this.routedWake(wake, registration));
        next = nextRegistration(next, wake, read.view);
      }
      updates.push(next);
    }
    this.store.transaction(() => {
      for (const item of queued) this.store.acceptWake(item.wake, now, item.target);
      for (const registration of updates) {
        this.store.upsertRegistration(registration);
        this.retireIfDone(registration, watch, now);
      }
    });
    await this.drain();
  }

  private async armPoll(): Promise<void> {
    if (!this.scheduleAlarm) return;
    const delay = this.live().pollIntervalMs > 0 ? this.live().pollIntervalMs : 1000;
    await this.scheduleAlarm(this.clock.now() + delay);
  }

  private pruneIfDue(): void {
    const now = this.clock.now();
    if (this.lastPruneAt !== undefined && now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    const before = new Date(now - this.live().retentionDays * 86_400_000).toISOString();
    this.store.pruneHistory(before);
  }

  private async autoEnroll(session: BridgeSession): Promise<void> {
    const rules = this.live().enrollment;
    if (!enrollmentConfigured(rules)) return;
    const nowMs = this.clock.now();
    if (this.lastAutoEnrollAt !== undefined && nowMs - this.lastAutoEnrollAt < AUTO_ENROLL_INTERVAL_MS) return;
    this.lastAutoEnrollAt = nowMs;
    try {
      const listed = await session.listThreads({
        environmentId: this.live().environmentId,
        projectIds: rules.projectIds,
      });
      if (!listed.available) {
        this.noteListSkip();
        return;
      }
      const existing = this.store.listRegistrations();
      const now = iso(this.clock);
      let added = 0;
      this.store.transaction(() => {
        for (const thread of listed.threads) {
          const environmentId = thread.environmentId || this.live().environmentId;
          const candidate = { ...thread, environmentId };
          if (!environmentId || !candidate.threadId) continue;
          if (!enrollmentMatches(rules, candidate) || !enrollmentVisible(this.live().whitelist, candidate)) continue;
          const already = existing.some(
            (row) => row.environmentId === environmentId && row.threadId === candidate.threadId,
          );
          if (already) continue;
          const retired = this.store.getRetiredThread(environmentId, candidate.threadId);
          if (retired) {
            if (candidate.latestRunId && candidate.latestRunId !== retired.retiredRunId) {
              this.store.clearRetiredThread(environmentId, candidate.threadId);
            } else {
              continue;
            }
          }
          this.store.upsertRegistration(
            emptyRegistration({
              environmentId,
              threadId: candidate.threadId,
              runId: null,
              projectId: candidate.projectId,
              title: candidate.title,
              link: candidate.link,
              registeredAt: now,
            }),
          );
          added += 1;
        }
      });
      if (added > 0) this.logLine(`auto-enroll added=${added}`);
    } catch (error) {
      if (error instanceof ReauthRequiredError || UnauthorizedError.isInstance(error)) throw error;
      this.noteListSkip();
    }
  }

  private noteListSkip(): void {
    if (this.notedListSkip) return;
    this.notedListSkip = true;
    this.logLine("auto-enroll skipped, t3_thread_list is unavailable");
  }

  private async noteReauth(status: 401 | 403): Promise<void> {
    const at = iso(this.clock);
    this.store.setAuthFailure(status, at);
    this.logLine(`auth_status=reauth_required auth_error_status=${status}`);
    if (!this.live().reauthAlertEnabled) return;
    const previous = this.store.reauthAlertSentAt();
    if (previous !== null) {
      const then = Date.parse(previous);
      if (!Number.isNaN(then) && Date.parse(at) - then < REAUTH_ALERT_WINDOW_MS) {
        this.logLine("reauth alert suppressed");
        return;
      }
    }
    if (!isChannelConfigured(this.defaultChannel())) return;
    let reauthUrl: string | undefined;
    const signing = await this.reauthKeyMaterial();
    if (this.live().publicBaseUrl.startsWith("https://") && signing.length > 0) {
      const token = await signedLinkToken({
        secret: signing,
        purpose: REAUTH_LINK_PURPOSE,
        expSec: Math.floor(this.clock.now() / 1000) + REAUTH_LINK_TTL_SEC,
      });
      const url = new URL(`${this.live().publicBaseUrl}/oauth/start`);
      url.searchParams.set("token", token);
      reauthUrl = url.toString();
    }
    const body: ReauthAlertBody = {
      schemaVersion: 1,
      source: "daemon",
      eventType: "daemon.reauth_required",
      occurredAt: at,
      environmentId: this.live().environmentId,
      httpStatus: status,
      hint: reauthUrl ? WORKER_REAUTH_HINT : WORKER_REAUTH_FALLBACK,
      untrusted: true,
      ...(reauthUrl ? { reauthUrl } : {}),
    };
    try {
      const result = await this.deliverWake(null, body, `reauth:${this.live().environmentId}`);
      if (result.outcome === "accepted") this.store.markReauthAlertSent(at);
      else this.logLine("reauth alert failed");
    } catch {
      this.logLine("reauth alert failed");
    }
  }

  private async drain(): Promise<void> {
    const claimed = this.store.claimPendingOutbox(100, iso(this.clock), OUTBOX_LEASE_MS);
    if (this.store.isMuted()) {
      const now = iso(this.clock);
      for (const row of claimed) {
        this.store.muteOutbox(row.id, now);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "muted");
      }
      if (claimed.length > 0) this.logLine("notifications muted");
      return;
    }
    let earliestRetryAt: number | undefined;
    const blocked = new Set<string>();
    const logged = new Set<string>();
    for (let index = 0; index < claimed.length; index += 1) {
      const row = claimed[index];
      if (!row) continue;
      const label = targetLabel(row.webhookTarget);
      if (blocked.has(label)) {
        this.store.releaseOutbox(row.id);
        continue;
      }
      const nowMs = this.clock.now();
      if (!this.store.canSend(label, this.live().maxSendsPerHour, nowMs, SEND_WINDOW_MS)) {
        blocked.add(label);
        if (!logged.has(`send:${label}`)) {
          this.logLine("rate limit reached, outbox left pending");
          logged.add(`send:${label}`);
        }
        this.store.releaseOutbox(row.id);
        continue;
      }
      if (!this.store.canFail(label, FAILURE_SENDS_PER_HOUR, nowMs, SEND_WINDOW_MS)) {
        blocked.add(label);
        if (!logged.has(`fail:${label}`)) {
          this.logLine("failure budget reached, outbox left pending");
          logged.add(`fail:${label}`);
        }
        this.store.releaseOutbox(row.id);
        continue;
      }
      let body: Wake["body"];
      try {
        body = JSON.parse(row.bodyJson) as Wake["body"];
      } catch {
        this.store.markOutbox(row.id, "failed", iso(this.clock), "bad outbox json");
        continue;
      }
      let result;
      try {
        result = await this.deliverWake(row.webhookTarget, body, row.dedupKey);
      } catch (error) {
        for (const pending of claimed.slice(index)) this.store.releaseOutbox(pending.id);
        throw error;
      }
      if (result.outcome === "unresolved") {
        this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${label}`);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
        continue;
      }
      const now = iso(this.clock);
      const retrying =
        result.outcome === "failed" && result.retryable && row.attempts + 1 < this.live().outboxMaxAttempts;
      this.store.transaction(() => {
        if (result.outcome === "accepted") {
          this.store.recordSend(label, this.clock.now());
          this.store.markOutbox(row.id, "accepted", now, null);
          this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "accepted");
          return;
        }
        this.store.recordFailure(label, this.clock.now());
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "failed");
        if (retrying) {
          const delay = outboxDelayMs(row.attempts, result.retryAfterMs);
          const nextAtMs = this.clock.now() + delay;
          if (earliestRetryAt === undefined || nextAtMs < earliestRetryAt) earliestRetryAt = nextAtMs;
          this.store.rescheduleOutbox(row.id, now, new Date(nextAtMs).toISOString(), result.error);
          return;
        }
        this.store.markOutbox(row.id, "failed", now, result.error);
      });
    }
    if (earliestRetryAt !== undefined && this.scheduleAlarm) {
      await this.scheduleAlarm(earliestRetryAt);
    }
  }

  private async discoverEnvironment(session: BridgeSession): Promise<void> {
    if (!isPlaceholderUuid(this.live().environmentId)) return;
    if (!session.readEnvironment) return;
    const found = await session.readEnvironment();
    if (!found.available) return;
    const environmentId = found.environmentId?.trim() ?? "";
    if (environmentId.length === 0 || isPlaceholderUuid(environmentId)) return;
    const patch: SetupOverrides = { environmentId };
    const label = found.label?.trim();
    if (label) patch.environmentLabel = label;
    this.store.setSetupOverrides(patch);
  }

  private async isSetupAuthorized(request: Request): Promise<boolean> {
    const admin = this.live().adminSecret;
    const token = bearerToken(request);
    if (admin.length > 0 && token && (await secretEqual(token, admin))) return true;
    return (await this.sessionEpochFromCookie(request)) !== undefined;
  }

  private async sessionEpochFromCookie(request: Request): Promise<number | undefined> {
    const cookie = parseCookie(request.headers.get("cookie"), SETUP_COOKIE_NAME);
    if (!cookie) return undefined;
    const secret = await this.setupSessionKeyMaterial();
    if (secret.length === 0) return undefined;
    const verified = await verifySetupSession({
      secret,
      token: cookie,
      nowSec: Math.floor(this.clock.now() / 1000),
    });
    if (!verified.ok || verified.epoch !== this.store.getSessionEpoch()) return undefined;
    return verified.epoch;
  }

  private rejectCsrf(request: Request, url: URL): Response | undefined {
    const type = request.headers.get("content-type") ?? "";
    if (!type.trim().toLowerCase().startsWith("application/json")) return json({ error: "content type" }, 415);
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== url.origin) return json({ error: "origin mismatch" }, 403);
    return undefined;
  }

  private async setupPage(request: Request, url: URL): Promise<Response> {
    if (await this.isSetupAuthorized(request)) this.notePublicBase(url);
    return new Response(
      renderSetupHtml({
        initialized: this.isSetupInitialized(),
        adminSecretConfigured: this.live().adminSecret.length > 0,
        claimCodeRequired: (this.config.setupClaimCode ?? "").length > 0,
        passwordCreatedAt: this.store.getPasswordCreatedAt() ?? "",
      }),
      {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      },
    );
  }

  private async setupApi(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const post =
      request.method === "POST" &&
      (path === "/setup/api/login" ||
        path === "/setup/api/logout" ||
        path === "/setup/api/bootstrap" ||
        path === "/setup/api/t3" ||
        path === "/setup/api/webhook" ||
        path === "/setup/api/proxy" ||
        path === "/setup/api/channels" ||
        path === "/setup/api/channels/delete" ||
        path === "/setup/api/prefs" ||
        path === "/setup/api/password" ||
        path === "/setup/api/events/retry" ||
        path === "/setup/api/sync" ||
        path === "/setup/api/oauth/revoke" ||
        path === "/setup/api/bots/delete");
    if (post) {
      const blocked = this.rejectCsrf(request, url);
      if (blocked) return blocked;
    }
    let response: Response;
    if (request.method === "POST" && path === "/setup/api/bootstrap") response = await this.setupBootstrap(request, url);
    else if (request.method === "POST" && path === "/setup/api/login") response = await this.setupLogin(request, url);
    else if (request.method === "POST" && path === "/setup/api/logout") response = await this.setupLogout(request);
    else if (request.method === "GET" && path === "/setup/api/state") response = await this.setupState(request, url);
    else if (request.method === "POST" && path === "/setup/api/t3") response = await this.setupT3(request, url);
    else if (request.method === "POST" && path === "/setup/api/webhook") response = await this.setupWebhook(request, url);
    else if (request.method === "POST" && path === "/setup/api/proxy") response = await this.setupProxy(request, url);
    else if (request.method === "POST" && path === "/setup/api/channels") response = await this.setupChannels(request, url);
    else if (request.method === "POST" && path === "/setup/api/channels/delete") {
      response = await this.setupChannelsDelete(request, url);
    } else if (request.method === "POST" && path === "/setup/api/prefs") response = await this.setupPrefs(request, url);
    else if (request.method === "POST" && path === "/setup/api/password") response = await this.setupPassword(request, url);
    else if (request.method === "POST" && path === "/setup/api/events/retry") response = await this.setupRetry(request, url);
    else if (request.method === "POST" && path === "/setup/api/sync") response = await this.setupSync(request, url);
    else if (request.method === "POST" && path === "/setup/api/oauth/revoke") {
      response = await this.setupOAuthRevoke(request, url);
    } else if (request.method === "POST" && path === "/setup/api/bots/delete") {
      response = await this.setupDeleteBot(request, url);
    } else response = json({ error: "not found" }, 404);
    const headers = new Headers(response.headers);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  }

  private async setupBootstrap(request: Request, url: URL): Promise<Response> {
    if (this.isSetupInitialized()) return json({ error: "already initialized" }, 409);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const password = body.password;
    if (
      typeof password !== "string" ||
      password.length < 8 ||
      password.length > 256 ||
      password.trim().length === 0
    ) {
      return json({ error: "password must be at least 8 characters" }, 400);
    }
    const claimCode = this.config.setupClaimCode ?? "";
    if (claimCode.length > 0) {
      const presented = typeof body.claimCode === "string" ? body.claimCode : "";
      if (!(await secretEqual(presented, claimCode))) return json({ error: "invalid claim code" }, 401);
    }
    const hash = await hashPassword(password);
    const sessionKey = randomHex(32);
    const createdAt = new Date(this.clock.now()).toISOString();
    if (!this.store.claimSetupPassword(hash, sessionKey, createdAt)) return json({ error: "already initialized" }, 409);
    this.notePublicBase(url);
    const cookie = await this.issueSetupCookie(this.store.getSessionEpoch());
    if (!cookie) return json({ error: "unauthorized" }, 401);
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  private loginLockedResponse(retryAfterSec: number): Response {
    const seconds = Math.max(1, Math.trunc(retryAfterSec));
    return json(
      { error: "too many failed attempts", retryAfterSec: seconds },
      429,
      { "retry-after": String(seconds), "cache-control": "no-store" },
    );
  }

  private async setupLogin(request: Request, url: URL): Promise<Response> {
    if (!this.isSetupInitialized()) return json({ error: "unauthorized" }, 401);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const presented = typeof body.secret === "string" ? body.secret : "";
    const nowMs = this.clock.now();
    const admin = this.live().adminSecret;
    if (admin.length > 0 && (await secretEqual(presented, admin))) return this.finishLogin(url);
    const reservation = this.store.reserveLoginAttempt(nowMs);
    if (reservation.status === "locked") return this.loginLockedResponse(reservation.retryAfterSec);
    const hash = this.store.getSetupPasswordHash();
    const accepted = Boolean(hash && hash.length > 0 && presented.length > 0 && (await verifyPassword(presented, hash)));
    if (!accepted) {
      if (reservation.retryAfterSec > 0) return this.loginLockedResponse(reservation.retryAfterSec);
      return json({ error: "unauthorized" }, 401);
    }
    return this.finishLogin(url);
  }

  private async finishLogin(url: URL): Promise<Response> {
    const cookie = await this.issueSetupCookie(this.store.getSessionEpoch());
    if (!cookie) return json({ error: "unauthorized" }, 401);
    this.store.clearLoginLock();
    this.notePublicBase(url);
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  private async setupLogout(request: Request): Promise<Response> {
    if ((await this.sessionEpochFromCookie(request)) !== undefined) this.store.bumpSessionEpoch();
    return json({ ok: true }, 200, { "set-cookie": clearSetupCookie() });
  }

  private botState(): Array<{
    name: string;
    ownerClientId: string | null;
    configured: boolean;
    needsSecret: boolean;
    host: string;
    pendingWakes: number;
    lastWakeAt: string | null;
    lastDeliveryStatus: string | null;
  }> {
    return this.store.getExtraChannels().map((channel) => {
      const view = extraChannelView(channel);
      const summary = this.store.wakeInboxSummary(channel.name);
      return {
        name: channel.name,
        ownerClientId: channel.ownerClientId,
        configured: view.configured,
        needsSecret: !view.configured,
        host: view.webhookHost,
        pendingWakes: summary.pending,
        lastWakeAt: summary.lastAt,
        lastDeliveryStatus: summary.lastStatus,
      };
    });
  }

  private knownWakeTargets(): string[] {
    return [
      ...Object.keys(this.live().webhookTargets),
      ...this.store.getExtraChannels().map((channel) => channel.name),
      "default",
    ];
  }

  private httpsSetupUrl(): string | undefined {
    const base = this.live().publicBaseUrl.replace(/\/+$/, "");
    return base.startsWith("https://") ? `${base}/setup` : undefined;
  }

  private describeWakeTarget(name: string): { name: string; configured: boolean; host: string } | undefined {
    if (name === "default") {
      const channel = this.defaultChannel();
      return { name: "default", configured: isChannelConfigured(channel), host: hostOf(channel.url) };
    }
    const extra = this.extraByName(name);
    if (extra) {
      const view = extraChannelView(extra);
      return { name: extra.name, configured: view.configured, host: view.webhookHost };
    }
    if (!Object.hasOwn(this.live().webhookTargets, name)) return undefined;
    const delivery = resolveCfWebhook(this.live(), name);
    return { name, configured: delivery !== undefined, host: delivery ? hostOf(delivery.url) : "" };
  }

  private wakeInboxFromProxy(args: Record<string, unknown>, caller: McpProxyCaller): SyntheticToolOutcome {
    return inboxToolResult({
      args,
      caller,
      channels: this.store.getExtraChannels(),
      knownTargets: this.knownWakeTargets(),
      list: (query) => this.store.listWakeInbox(query),
    });
  }

  private wakeAckFromProxy(args: Record<string, unknown>, caller: McpProxyCaller): SyntheticToolOutcome {
    return ackToolResult({
      args,
      caller,
      channels: this.store.getExtraChannels(),
      knownTargets: this.knownWakeTargets(),
      ack: (ids, targets) => this.store.ackWakeInbox(ids, targets, iso(this.clock)),
    });
  }

  private wakeStatusFromProxy(args: Record<string, unknown>, caller: McpProxyCaller): SyntheticToolOutcome {
    return statusToolResult({
      args,
      caller,
      channels: this.store.getExtraChannels(),
      knownTargets: this.knownWakeTargets(),
      describe: (name) => this.describeWakeTarget(name),
      summary: (target) => this.store.wakeInboxSummary(target),
      setupUrl: this.httpsSetupUrl(),
    });
  }

  private async saveConsentWake(clientId: string, clientName: string, draft: ConsentWakeDraft): Promise<ConsentWakeSave> {
    if (!isReceiverKind(draft.kind)) return { ok: false, error: "invalid kind" };
    const existing = this.store.getExtraChannels();
    const name = uniqueChannelName(clientName, existing);
    const body: Record<string, unknown> = {
      name,
      kind: draft.kind,
      fanOut: false,
      url: draft.url,
      webhookUrl: draft.url,
      secret: draft.secret,
      webhookSecret: draft.secret,
    };
    if (draft.chatId.trim().length > 0) body.chatId = draft.chatId;
    const prepared = prepareExtraChannel(body, existing, randomHex(16), {
      allowPendingSecret: false,
      restrictOwner: true,
      ownerClientId: clientId,
    });
    if (!prepared.ok) return prepared;
    this.store.setExtraChannels(prepared.channels);
    return { ok: true, name: prepared.channel.name, test: draft.test };
  }

  private async setupOAuthRevoke(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const clientId = body.clientId;
    if (typeof clientId !== "string" || clientId.length === 0) return json({ error: "clientId is required" }, 400);
    if (!this.store.getMcpOAuthClient(clientId)) return json({ error: "client not found" }, 404);
    const revokedTokens = this.store.transaction(() => {
      const count = this.store.revokeMcpOAuthTokensByClient(clientId);
      this.store.revokeMcpOAuthRefreshesByClient(clientId);
      return count;
    });
    return json({ ok: true, revokedTokens });
  }

  private async setupDeleteBot(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const clientId = body.clientId;
    if (typeof clientId !== "string" || clientId.length === 0) return json({ error: "clientId is required" }, 400);
    if (!this.store.getMcpOAuthClient(clientId)) return json({ error: "client not found" }, 404);
    const removed = this.store.transaction(() => {
      const revokedTokens = this.store.revokeMcpOAuthTokensByClient(clientId);
      this.store.revokeMcpOAuthRefreshesByClient(clientId);
      this.store.deleteMcpOAuthClient(clientId);
      const channels = this.store.getExtraChannels();
      const kept = channels.filter((channel) => channel.ownerClientId !== clientId);
      this.store.setExtraChannels(kept);
      return { revokedTokens, deletedChannels: channels.length - kept.length };
    });
    return json({ ok: true, revokedTokens: removed.revokedTokens, deletedChannels: removed.deletedChannels });
  }

  private oauthClientState(nowMs: number): Array<{
    clientId: string;
    clientName: string;
    tokenCount: number;
    createdAt: string;
    lastUsedAt: string;
  }> {
    this.store.pruneExpiredMcpOAuth(nowMs);
    const activeTokenCounts = new Map<string, number>();
    const latestTokenUse = new Map<string, number>();
    for (const token of this.store.listMcpOAuthTokens()) {
      if (token.expiresAt <= nowMs) continue;
      activeTokenCounts.set(token.clientId, (activeTokenCounts.get(token.clientId) ?? 0) + 1);
      const prev = latestTokenUse.get(token.clientId) ?? 0;
      if (token.lastUsedAt > prev) latestTokenUse.set(token.clientId, token.lastUsedAt);
    }
    return this.store.listMcpOAuthClients().map((client) => ({
      clientId: client.clientId,
      clientName: client.clientName,
      tokenCount: activeTokenCounts.get(client.clientId) ?? 0,
      createdAt: new Date(client.createdAt).toISOString(),
      lastUsedAt: new Date(Math.max(client.lastUsedAt, latestTokenUse.get(client.clientId) ?? 0)).toISOString(),
    }));
  }

  private async setupState(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const config = this.live();
    const saved = this.store.getSetupOverrides();
    const channel = this.defaultChannel();
    const oauthClients = this.oauthClientState(this.clock.now());
    return json({
      authenticated: true,
      t3McpUrl: config.t3McpUrl,
      publicBaseUrl: config.publicBaseUrl,
      environmentId: config.environmentId,
      environmentLabel: saved.environmentLabel ?? "",
      autoEnrollAll: saved.autoEnrollAll !== "false",
      webhookConfigured: isChannelConfigured(channel),
      webhookKind: channel.kind,
      webhookChatIdSet: (saved.webhookChatId ?? "").trim().length > 0,
      webhookSecretSet: channel.secret.length > 0,
      mcpProxyEnabled: config.enableMcpProxy,
      mcpProxySecretSet: config.mcpProxySecret.length > 0,
      mcpProxyDenyTools: config.mcpProxyDenyTools,
      activeIngress: this.store.getMeta("active_ingress") ?? "idle",
      auth: this.store.authView(),
      subscriptions: this.store.listSubscriptions().map((row) => ({
        eventType: row.eventType,
        id: row.subscriptionId,
        expiresAt: row.expiresAt,
        updatedAt: row.updatedAt,
      })),
      outbox: this.store.counts(),
      registrationCount: this.store.listRegistrations().length,
      recentEvents: this.store.recentOutbox(10).map((row) => safeRecentEvent(row)),
      muted: this.store.isMuted(),
      extraChannels: this.store.getExtraChannels().map((channel) => extraChannelView(channel)),
      oauthClients,
      bots: this.botState(),
      ...this.store.lastSyncView(),
    });
  }

  private async setupT3(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const rawT3 = typeof body.t3McpUrl === "string" ? body.t3McpUrl : "";
    const t3McpUrl = normalizeT3McpUrl(rawT3);
    if (!t3McpUrl) return json({ error: "t3McpUrl must be https" }, 400);
    if (Object.prototype.hasOwnProperty.call(body, "autoEnrollAll") && typeof body.autoEnrollAll !== "boolean") {
      return json({ error: "autoEnrollAll must be a boolean" }, 400);
    }
    let environmentId: string | undefined;
    if (body.environmentId !== undefined && body.environmentId !== null && body.environmentId !== "") {
      if (typeof body.environmentId !== "string" || !UUID.test(body.environmentId)) {
        return json({ error: "environmentId must be a UUID" }, 400);
      }
      environmentId = body.environmentId;
    }
    const patch: SetupOverrides = { t3McpUrl };
    if (typeof body.autoEnrollAll === "boolean") patch.autoEnrollAll = body.autoEnrollAll ? "true" : "false";
    if (environmentId) patch.environmentId = environmentId;
    this.store.setSetupOverrides(patch);
    const response: { ok: true; oauthStartUrl: "/oauth/start"; t3McpUrl?: string } = {
      ok: true,
      oauthStartUrl: "/oauth/start",
    };
    if (t3McpUrl !== rawT3.trim()) response.t3McpUrl = t3McpUrl;
    return json(response);
  }

  private async setupWebhook(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    if (body.kind !== undefined && !isReceiverKind(body.kind)) return json({ error: "invalid kind" }, 400);
    if (body.chatId !== undefined && typeof body.chatId !== "string") return json({ error: "chatId must be a string" }, 400);
    const saved = this.store.getSetupOverrides();
    const kind: ReceiverKind = body.kind === undefined ? (saved.webhookKind ?? "bearer") : body.kind;
    if (kind === "bearer") return this.saveBearerWebhook(body);
    return this.savePresetWebhook(body, kind, saved);
  }

  private async saveBearerWebhook(body: Record<string, unknown>): Promise<Response> {
    const current = this.live();
    const already = current.webhookUrl.length > 0 && current.webhookSecret.length > 0;
    const urlField = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : undefined;
    const secretField = typeof body.webhookSecret === "string" ? normalizeWebhookSecret(body.webhookSecret) : undefined;
    if (urlField !== undefined && urlField.length > 0 && !isHttpsNoUserinfo(urlField)) {
      return json({ error: "webhookUrl must be https" }, 400);
    }
    if (secretField !== undefined && secretField.length === 0) {
      return json({ error: "webhookSecret must be a non-empty string" }, 400);
    }
    const nextUrl = urlField && urlField.length > 0 ? urlField : undefined;
    const nextSecret = secretField && secretField.length > 0 ? secretField : undefined;
    if (!nextUrl && !current.webhookUrl) return json({ error: "webhookUrl must be https" }, 400);
    if (!nextSecret && current.webhookSecret.length === 0) {
      return json({ error: "webhookSecret must be a non-empty string" }, 400);
    }
    if (!already && (!nextUrl || !nextSecret)) {
      return json({ error: "webhookUrl and webhookSecret are required" }, 400);
    }
    const patch: SetupOverrides = { webhookKind: "bearer" };
    if (nextUrl) patch.webhookUrl = nextUrl;
    if (nextSecret) patch.webhookSecret = nextSecret;
    this.store.setSetupOverrides(patch);
    return this.finishWebhookSave(body.test === true);
  }

  private async savePresetWebhook(
    body: Record<string, unknown>,
    kind: Exclude<ReceiverKind, "bearer">,
    saved: SetupOverrides,
  ): Promise<Response> {
    const current = this.live();
    const rawUrl = typeof body.webhookUrl === "string" ? body.webhookUrl : undefined;
    const rawSecret = typeof body.webhookSecret === "string" ? body.webhookSecret : undefined;
    const rawChat = typeof body.chatId === "string" ? body.chatId : undefined;
    let nextUrl: string | undefined;
    if (rawUrl !== undefined && rawUrl.trim().length > 0 && kind !== "telegram") {
      if (kind === "ntfy") {
        const normalized = normalizeNtfyUrl(rawUrl);
        if (!normalized) return json({ error: "webhookUrl must be https" }, 400);
        nextUrl = normalized;
      } else {
        const trimmed = rawUrl.trim();
        if (!isHttpsNoUserinfo(trimmed)) return json({ error: "webhookUrl must be https" }, 400);
        nextUrl = trimmed;
      }
    }
    let nextSecret: string | undefined;
    if (rawSecret !== undefined) {
      const normalized = normalizeWebhookSecret(rawSecret);
      if (normalized.length === 0) {
        if (kind === "telegram") return json({ error: "webhookSecret must be a non-empty string" }, 400);
      } else {
        nextSecret = normalized;
      }
    }
    let nextChat: string | undefined;
    if (rawChat !== undefined) {
      const trimmed = rawChat.trim();
      if (trimmed.length === 0) {
        if (kind === "telegram") return json({ error: "chatId is required" }, 400);
      } else {
        nextChat = trimmed;
      }
    }
    const kindChanged = (saved.webhookKind ?? "bearer") !== kind;
    const existingUrl = kindChanged ? "" : (saved.webhookUrl ?? "");
    const existingSecret = kindChanged ? "" : (saved.webhookSecret ?? "");
    const existingChat = kindChanged ? "" : (saved.webhookChatId ?? "");
    const secret = nextSecret ?? existingSecret;
    const chatId = nextChat ?? existingChat;
    const channelUrl = nextUrl ?? (kind === "ntfy" ? (normalizeNtfyUrl(existingUrl) ?? existingUrl) : existingUrl);
    const channel: ChannelConfig = {
      kind,
      url: channelUrl,
      secret,
      ...(chatId.length > 0 ? { chatId } : {}),
    };
    if (!isChannelConfigured(channel)) {
      if (kind === "telegram") {
        if (channel.secret.trim().length === 0) return json({ error: "webhookSecret must be a non-empty string" }, 400);
        return json({ error: "chatId is required" }, 400);
      }
      return json({ error: "webhookUrl must be https" }, 400);
    }
    const patch: SetupOverrides = { webhookKind: kind };
    if (nextUrl) patch.webhookUrl = nextUrl;
    else if (kindChanged) patch.webhookUrl = "";
    if (kind === "telegram") {
      if (nextSecret) patch.webhookSecret = nextSecret;
      if (nextChat) patch.webhookChatId = nextChat;
    } else if (nextSecret) {
      patch.webhookSecret = nextSecret;
    } else if (kindChanged) {
      patch.webhookSecret = "";
    }
    if (kindChanged && kind !== "telegram") patch.webhookChatId = "";
    this.store.setSetupOverrides(patch);
    return this.finishWebhookSave(body.test === true);
  }

  private async finishWebhookSave(test: boolean): Promise<Response> {
    if (!test) return json({ ok: true });
    const result = await this.deliverPing(null);
    const ping: { outcome: "accepted" | "failed"; status?: number } = {
      outcome: result.outcome === "accepted" ? "accepted" : "failed",
    };
    if (result.outcome === "failed" && result.status !== undefined) ping.status = result.status;
    return json({ ok: true, ping });
  }

  private async setupProxy(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    if (typeof body.enableMcpProxy !== "boolean") return json({ error: "enableMcpProxy must be a boolean" }, 400);
    if (body.denyTools !== undefined) {
      if (!Array.isArray(body.denyTools) || body.denyTools.some((item) => typeof item !== "string")) {
        return json({ error: "denyTools must be an array of strings" }, 400);
      }
    }
    if (body.rotateSecret !== undefined && typeof body.rotateSecret !== "boolean") {
      return json({ error: "rotateSecret must be a boolean" }, 400);
    }
    const denyTools = Array.isArray(body.denyTools)
      ? [...new Set(body.denyTools.map((item) => item.trim()).filter((item) => item.length > 0))]
      : undefined;
    const saved = this.store.getSetupOverrides();
    const envSecret = this.config.mcpProxySecret;
    const envIsAdminFallback =
      envSecret.length > 0 && envSecret === this.config.adminSecret && this.config.enableMcpProxy === false;
    const existingDedicated = (saved.mcpProxySecret?.length ?? 0) > 0 || (envSecret.length > 0 && !envIsAdminFallback);
    const patch: SetupOverrides = { enableMcpProxy: body.enableMcpProxy };
    if (denyTools) patch.mcpProxyDenyTools = denyTools;
    let generated: string | undefined;
    if ((body.enableMcpProxy && !existingDedicated) || body.rotateSecret === true) {
      generated = randomHex(32);
      patch.mcpProxySecret = generated;
    }
    this.store.setSetupOverrides(patch);
    if (!generated) return json({ ok: true });
    const base = this.live().publicBaseUrl.replace(/\/+$/, "");
    return json({ ok: true, generatedSecret: generated, mcpUrl: `${base}/mcp` });
  }

  private async setupChannels(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const prepared = prepareExtraChannel(body, this.store.getExtraChannels(), randomHex(16));
    if (!prepared.ok) return json({ error: prepared.error }, 400);
    this.store.setExtraChannels(prepared.channels);
    const channel = extraChannelView(prepared.channel);
    if (body.test !== true) return json({ ok: true, channel });
    const result = await this.deliverPing(prepared.channel.name);
    const ping: { outcome: "accepted" | "failed" | "unresolved"; status?: number } = { outcome: result.outcome };
    if (result.outcome === "failed" && result.status !== undefined) ping.status = result.status;
    return json({ ok: true, channel, ping });
  }

  private async setupChannelsDelete(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const removed = removeExtraChannel(this.store.getExtraChannels(), body);
    if (!removed.ok) return json({ error: removed.error }, removed.status);
    this.store.setExtraChannels(removed.channels);
    return json({ ok: true });
  }

  private async setupPrefs(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    if (typeof body.muted !== "boolean") return json({ error: "muted must be a boolean" }, 400);
    this.store.setMuted(body.muted);
    return json({ ok: true, muted: this.store.isMuted() });
  }

  private async setupPassword(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const currentSecret = typeof body.currentSecret === "string" ? body.currentSecret : "";
    const nowMs = this.clock.now();
    const admin = this.live().adminSecret;
    const adminHit = admin.length > 0 && (await secretEqual(currentSecret, admin));
    let reserved = false;
    if (!adminHit) {
      const reservation = this.store.reserveLoginAttempt(nowMs);
      if (reservation.status === "locked") return this.loginLockedResponse(reservation.retryAfterSec);
      reserved = true;
      const hash = this.store.getSetupPasswordHash();
      const accepted = Boolean(
        hash && hash.length > 0 && currentSecret.length > 0 && (await verifyPassword(currentSecret, hash)),
      );
      if (!accepted) {
        if (reservation.retryAfterSec > 0) return this.loginLockedResponse(reservation.retryAfterSec);
        return json({ error: "unauthorized" }, 401);
      }
    }
    const newPassword = body.newPassword;
    if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 256) {
      if (reserved) this.store.refundLoginAttempt();
      return json({ error: "password must be 8 to 256 characters" }, 400);
    }
    const rotatedSecret = this.rotateProxySecretForPasswordChange();
    this.store.revokeAllMcpOAuthGrants();
    const passwordHash = await hashPassword(newPassword);
    const sessionKey = randomHex(32);
    const createdAt = new Date(this.clock.now()).toISOString();
    this.store.replaceSetupPassword(passwordHash, sessionKey, createdAt);
    this.store.clearLoginLock();
    const epoch = this.store.bumpSessionEpoch();
    const cookie = await this.issueSetupCookie(epoch);
    const payload: { ok: true; generatedSecret?: string } = { ok: true };
    if (rotatedSecret) payload.generatedSecret = rotatedSecret;
    return json(payload, 200, cookie ? { "set-cookie": cookie } : undefined);
  }

  private rotateProxySecretForPasswordChange(): string | undefined {
    const saved = this.store.getSetupOverrides();
    const envSecret = this.config.mcpProxySecret;
    if ((saved.mcpProxySecret?.length ?? 0) === 0 && envSecret.length === 0) return undefined;
    const generated = randomHex(32);
    this.store.setSetupOverrides({ mcpProxySecret: generated });
    return generated;
  }

  private async setupRetry(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const id = body.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
      return json({ error: "id must be a positive integer" }, 400);
    }
    if (!this.store.retryFailedOutbox(id, iso(this.clock))) return json({ error: "not found" }, 404);
    await this.drain();
    const row = this.store.getRecentOutbox(id);
    if (!row) return json({ error: "not found" }, 404);
    return json({ ok: true, event: safeRecentEvent(row) });
  }

  private async setupSync(request: Request, url: URL): Promise<Response> {
    if (!(await this.isSetupAuthorized(request))) return json({ error: "unauthorized" }, 401);
    this.notePublicBase(url);
    let ingress = "skipped";
    let auth: string = this.store.authView().status;
    try {
      const result = await this.syncTick();
      ingress = result.ingress;
      auth = result.auth;
    } catch {
      ingress = "skipped";
      auth = this.store.authView().status;
    }
    return json({
      ok: true,
      ingress,
      auth,
      ...this.store.lastSyncView(),
      registrationCount: this.store.listRegistrations().length,
    });
  }
}
