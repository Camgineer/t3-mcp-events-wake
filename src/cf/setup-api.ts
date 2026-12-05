import { iso, type Clock } from "../clock.ts";
import { clearSetupCookie, hashPassword, randomHex, secretEqual, verifyPassword } from "./auth-crypto.ts";
import { isChannelConfigured, type ChannelConfig } from "./channels.ts";
import type { CfConfig } from "./config.ts";
import { extraChannelView } from "./extra-channels.ts";
import type { PingResult } from "./delivery.ts";
import { botState, oauthClientState, setupAdoptDefault, setupDeleteBot, setupOAuthRevoke } from "./setup-oauth-admin.ts";
import { setupChannels, setupChannelsDelete, setupProxy, setupT3, setupWebhook } from "./setup-config.ts";
import { renderSetupHtml } from "./setup-ui.ts";
import type { RecentOutboxRow, SqlStore } from "./sql-store.ts";
import type { SyncResult } from "./worker-types.ts";
import { json, readJson, targetLabel } from "./worker-util.ts";

export type SetupApiHost = {
  readonly store: SqlStore;
  readonly config: CfConfig;
  readonly clock: Clock;
  live(): CfConfig;
  isSetupInitialized(): boolean;
  isSetupAuthorized(request: Request): Promise<boolean>;
  sessionEpochFromCookie(request: Request): Promise<number | undefined>;
  issueSetupCookie(epoch: number): Promise<string | undefined>;
  notePublicBase(url: URL): void;
  defaultChannel(): ChannelConfig;
  deliverPing(target: string | null): Promise<PingResult>;
  drain(): Promise<void>;
  syncTick(): Promise<SyncResult>;
};

type SetupHandler = (host: SetupApiHost, request: Request, url: URL) => Promise<Response>;

// requiresAuth: 401 and public-base noting run before the handler.
// mutating: content-type and origin checks run before anything else, ahead of auth.
type SetupRoute = {
  method: "GET" | "POST";
  path: string;
  handler: SetupHandler;
  requiresAuth: boolean;
  mutating: boolean;
};

const SETUP_ROUTES: readonly SetupRoute[] = [
  { method: "POST", path: "/setup/api/bootstrap", handler: setupBootstrap, requiresAuth: false, mutating: true },
  { method: "POST", path: "/setup/api/login", handler: setupLogin, requiresAuth: false, mutating: true },
  { method: "POST", path: "/setup/api/logout", handler: setupLogout, requiresAuth: false, mutating: true },
  { method: "GET", path: "/setup/api/state", handler: setupState, requiresAuth: true, mutating: false },
  { method: "POST", path: "/setup/api/t3", handler: setupT3, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/webhook", handler: setupWebhook, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/proxy", handler: setupProxy, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/channels", handler: setupChannels, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/channels/delete", handler: setupChannelsDelete, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/prefs", handler: setupPrefs, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/password", handler: setupPassword, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/events/retry", handler: setupRetry, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/sync", handler: setupSync, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/oauth/revoke", handler: setupOAuthRevoke, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/bots/delete", handler: setupDeleteBot, requiresAuth: true, mutating: true },
  { method: "POST", path: "/setup/api/bots/adopt-default", handler: setupAdoptDefault, requiresAuth: true, mutating: true },
];

const SETUP_ROUTE_INDEX = new Map(SETUP_ROUTES.map((route) => [`${route.method} ${route.path}`, route]));

export async function handleSetupApi(host: SetupApiHost, request: Request, url: URL): Promise<Response> {
  const route = SETUP_ROUTE_INDEX.get(`${request.method} ${url.pathname}`);
  if (route?.mutating) {
    const blocked = rejectCsrf(request, url);
    if (blocked) return blocked;
  }
  let response: Response;
  if (!route) {
    response = json({ error: "not found" }, 404);
  } else if (route.requiresAuth && !(await host.isSetupAuthorized(request))) {
    response = json({ error: "unauthorized" }, 401);
  } else {
    if (route.requiresAuth) host.notePublicBase(url);
    response = await route.handler(host, request, url);
  }
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

function rejectCsrf(request: Request, url: URL): Response | undefined {
  const type = request.headers.get("content-type") ?? "";
  if (!type.trim().toLowerCase().startsWith("application/json")) return json({ error: "content type" }, 415);
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return json({ error: "origin mismatch" }, 403);
  return undefined;
}

export async function renderSetupPage(host: SetupApiHost, request: Request, url: URL): Promise<Response> {
  if (await host.isSetupAuthorized(request)) host.notePublicBase(url);
  return new Response(
    renderSetupHtml({
      initialized: host.isSetupInitialized(),
      adminSecretConfigured: host.live().adminSecret.length > 0,
      claimCodeRequired: (host.config.setupClaimCode ?? "").length > 0,
      passwordCreatedAt: host.store.getPasswordCreatedAt() ?? "",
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

function isSetupPassword(password: unknown): password is string {
  return (
    typeof password === "string" &&
    password.length >= 8 &&
    password.length <= 256 &&
    password.trim().length > 0
  );
}

async function setupBootstrap(host: SetupApiHost, request: Request, url: URL): Promise<Response> {
  if (host.isSetupInitialized()) return json({ error: "already initialized" }, 409);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const password = body.password;
  if (!isSetupPassword(password)) {
    return json({ error: "password must be at least 8 characters" }, 400);
  }
  const claimCode = host.config.setupClaimCode ?? "";
  if (claimCode.length > 0) {
    const presented = typeof body.claimCode === "string" ? body.claimCode : "";
    if (!(await secretEqual(presented, claimCode))) return json({ error: "invalid claim code" }, 401);
  }
  const hash = await hashPassword(password);
  const sessionKey = randomHex(32);
  const createdAt = new Date(host.clock.now()).toISOString();
  if (!host.store.claimSetupPassword(hash, sessionKey, createdAt)) return json({ error: "already initialized" }, 409);
  host.notePublicBase(url);
  const cookie = await host.issueSetupCookie(host.store.getSessionEpoch());
  if (!cookie) return json({ error: "unauthorized" }, 401);
  return json({ ok: true }, 200, { "set-cookie": cookie });
}

function loginLockedResponse(retryAfterSec: number): Response {
  const seconds = Math.max(1, Math.trunc(retryAfterSec));
  return json(
    { error: "too many failed attempts", retryAfterSec: seconds },
    429,
    { "retry-after": String(seconds), "cache-control": "no-store" },
  );
}

async function setupLogin(host: SetupApiHost, request: Request, url: URL): Promise<Response> {
  if (!host.isSetupInitialized()) return json({ error: "unauthorized" }, 401);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const presented = typeof body.secret === "string" ? body.secret : "";
  const nowMs = host.clock.now();
  const admin = host.live().adminSecret;
  if (admin.length > 0 && (await secretEqual(presented, admin))) return finishLogin(host, url);
  const reservation = host.store.reserveLoginAttempt(nowMs);
  if (reservation.status === "locked") return loginLockedResponse(reservation.retryAfterSec);
  const hash = host.store.getSetupPasswordHash();
  const accepted = Boolean(hash && hash.length > 0 && presented.length > 0 && (await verifyPassword(presented, hash)));
  if (!accepted) {
    if (reservation.retryAfterSec > 0) return loginLockedResponse(reservation.retryAfterSec);
    return json({ error: "unauthorized" }, 401);
  }
  return finishLogin(host, url);
}

async function finishLogin(host: SetupApiHost, url: URL): Promise<Response> {
  const cookie = await host.issueSetupCookie(host.store.getSessionEpoch());
  if (!cookie) return json({ error: "unauthorized" }, 401);
  host.store.clearLoginLock();
  host.notePublicBase(url);
  return json({ ok: true }, 200, { "set-cookie": cookie });
}

async function setupLogout(host: SetupApiHost, request: Request): Promise<Response> {
  if ((await host.sessionEpochFromCookie(request)) !== undefined) host.store.bumpSessionEpoch();
  return json({ ok: true }, 200, { "set-cookie": clearSetupCookie() });
}

async function setupState(host: SetupApiHost): Promise<Response> {
  const config = host.live();
  const saved = host.store.getSetupOverrides();
  const channel = host.defaultChannel();
  const oauthClients = oauthClientState(host, host.clock.now());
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
    activeIngress: host.store.getMeta("active_ingress") ?? "idle",
    auth: host.store.authView(),
    subscriptions: host.store.listSubscriptions().map((row) => ({
      eventType: row.eventType,
      id: row.subscriptionId,
      expiresAt: row.expiresAt,
      updatedAt: row.updatedAt,
    })),
    outbox: host.store.counts(),
    registrationCount: host.store.listRegistrations().length,
    recentEvents: host.store.recentOutbox(10).map((row) => safeRecentEvent(row)),
    muted: host.store.isMuted(),
    extraChannels: host.store.getExtraChannels().map((channel) => extraChannelView(channel)),
    oauthClients,
    bots: botState(host),
    ...host.store.lastSyncView(),
  });
}

async function setupPrefs(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  if (typeof body.muted !== "boolean") return json({ error: "muted must be a boolean" }, 400);
  host.store.setMuted(body.muted);
  return json({ ok: true, muted: host.store.isMuted() });
}

async function setupPassword(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const currentSecret = typeof body.currentSecret === "string" ? body.currentSecret : "";
  const nowMs = host.clock.now();
  const admin = host.live().adminSecret;
  const adminHit = admin.length > 0 && (await secretEqual(currentSecret, admin));
  let reserved = false;
  if (!adminHit) {
    const reservation = host.store.reserveLoginAttempt(nowMs);
    if (reservation.status === "locked") return loginLockedResponse(reservation.retryAfterSec);
    reserved = true;
    const hash = host.store.getSetupPasswordHash();
    const accepted = Boolean(
      hash && hash.length > 0 && currentSecret.length > 0 && (await verifyPassword(currentSecret, hash)),
    );
    if (!accepted) {
      if (reservation.retryAfterSec > 0) return loginLockedResponse(reservation.retryAfterSec);
      return json({ error: "unauthorized" }, 401);
    }
  }
  const newPassword = body.newPassword;
  if (!isSetupPassword(newPassword)) {
    if (reserved) host.store.refundLoginAttempt();
    return json({ error: "password must be 8 to 256 characters" }, 400);
  }
  const rotatedSecret = rotateProxySecretForPasswordChange(host);
  host.store.revokeAllMcpOAuthGrants();
  const passwordHash = await hashPassword(newPassword);
  const sessionKey = randomHex(32);
  const createdAt = new Date(host.clock.now()).toISOString();
  host.store.replaceSetupPassword(passwordHash, sessionKey, createdAt);
  host.store.clearLoginLock();
  const epoch = host.store.bumpSessionEpoch();
  const cookie = await host.issueSetupCookie(epoch);
  const payload: { ok: true; generatedSecret?: string } = { ok: true };
  if (rotatedSecret) payload.generatedSecret = rotatedSecret;
  return json(payload, 200, cookie ? { "set-cookie": cookie } : undefined);
}

function rotateProxySecretForPasswordChange(host: SetupApiHost): string | undefined {
  const saved = host.store.getSetupOverrides();
  const envSecret = host.config.mcpProxySecret;
  if ((saved.mcpProxySecret?.length ?? 0) === 0 && envSecret.length === 0) return undefined;
  const generated = randomHex(32);
  host.store.setSetupOverrides({ mcpProxySecret: generated });
  return generated;
}

async function setupRetry(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const id = body.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
    return json({ error: "id must be a positive integer" }, 400);
  }
  if (!host.store.retryFailedOutbox(id, iso(host.clock))) return json({ error: "not found" }, 404);
  await host.drain();
  const row = host.store.getRecentOutbox(id);
  if (!row) return json({ error: "not found" }, 404);
  return json({ ok: true, event: safeRecentEvent(row) });
}

async function setupSync(host: SetupApiHost): Promise<Response> {
  let ingress = "skipped";
  let auth: string = host.store.authView().status;
  try {
    const result = await host.syncTick();
    ingress = result.ingress;
    auth = result.auth;
  } catch {
    ingress = "skipped";
    auth = host.store.authView().status;
  }
  return json({
    ok: true,
    ingress,
    auth,
    ...host.store.lastSyncView(),
    registrationCount: host.store.listRegistrations().length,
  });
}
