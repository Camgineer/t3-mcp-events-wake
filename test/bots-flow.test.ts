import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import { derivePurposeKey } from "../src/cf/auth-crypto.ts";
import type { CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import type { CfConfig } from "../src/cf/config.ts";
import type { ExtraChannel } from "../src/cf/extra-channels.ts";
import { pkceS256Challenge } from "../src/cf/mcp-oauth-server.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { setupCopy } from "../src/cf/setup-i18n.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import { FAILURE_SENDS_PER_HOUR } from "../src/cf/sql-store.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { PollPage } from "../src/domain.ts";
import { ReauthRequiredError } from "../src/session.ts";
import { generateWebhookSecret, REAUTH_LINK_PURPOSE, signStandardWebhook, verifySignedLinkToken } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

// postWake retries a retryable failure once inline, so one failed wake is two HTTP hits.
const POST_ATTEMPTS_PER_WAKE = 2;

const ENV = "11111111-1111-4111-8111-111111111111";
const PUBLIC = "https://wake.example";
const T3 = "https://alpha.example/hook/upstream";
const REDIRECT = "https://alpha.example/hook/callback";
const HOOK = "https://alpha.example/hook";
const WHEN = "2026-12-04T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-alpha";
const PROXY = "proxy-alpha";
const UPSTREAM = "upstream-alpha";
const RESOURCE = `${PUBLIC}/mcp`;
const A_URL = "https://a.example/hooks/wake";
const B_URL = "https://b.example/hooks/wake";
const SECRET_A = "secret-bot-a";
const SECRET_B = "secret-bot-b";
const CHAT_A = "chat-a";
const ALPHA_VERIFIER = "verifier-alpha-verifier-alpha-verifier-alpha-verifier";
const BETA_VERIFIER = "verifier-beta-verifier-beta-verifier-beta-verifier-beta";

const OAUTH_METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

class NodeSqlStorage implements CfSqlStorage {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  exec(query: string, ...bindings: SqlValue[]): CfSqlCursor {
    const sql = query.trim();
    const stmt = this.db.prepare(sql);
    const args = bindings.map((value): SQLInputValue => {
      if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
      if (value instanceof Uint8Array) return value;
      return new Uint8Array(value);
    });
    if (/^(select|pragma|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = stmt.all(...args) as Array<Record<string, unknown>>;
      return { toArray: () => rows, changes: 0, rowsWritten: rows.length, lastInsertRowid: 0 };
    }
    const result = stmt.run(...args);
    const changes = Number(result.changes ?? 0);
    return { toArray: () => [], changes, rowsWritten: changes, lastInsertRowid: Number(result.lastInsertRowid ?? 0) };
  }
}

type Hit = { url: string; method: string; headers: Record<string, string>; body: string };

type ToolBody = {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: Array<{ name?: string }>;
  };
};

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function recordingFetch(hits: Hit[], respond: (hit: Hit) => Response): FetchLike {
  return async (url, init) => {
    const hit: Hit = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    hits.push(hit);
    return respond(hit);
  };
}

const emptyPage: PollPage = { events: [], cursor: "cursor-1", hasMore: false, truncated: false, nextPollMs: null };

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: ENV,
    webhookUrl: HOOK,
    webhookSecret: "secret-default",
    webhookTargets: {},
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    whitelist: { environmentIds: [], threadIds: [], runIds: [] },
    workflowRunIds: [],
    includeSubagentChildren: false,
    pollIntervalMs: 5000,
    pollMaxEvents: 50,
    maxSendsPerHour: 60,
    webhookTimeoutMs: 15_000,
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    ingressMode: "auto",
    subscriptionTtlMs: 3_600_000,
    outboxMaxAttempts: 5,
    settleCoalesceMs: 0,
    reauthAlertEnabled: false,
    retentionDays: 30,
    enableMcpProxy: true,
    mcpProxySecret: PROXY,
    mcpProxyDenyTools: [],
    ...overrides,
  };
}

function quietSession(): BridgeSession {
  return {
    listEvents: () => Promise.resolve([]),
    subscribe: () => Promise.resolve({ id: "sub", cursor: null, truncated: false }),
    poll: () => Promise.resolve(emptyPage),
    readThread: () => Promise.resolve({ available: false as const }),
    listThreads: () => Promise.resolve({ available: false as const }),
    close: () => Promise.resolve(),
  };
}

function harness(options: {
  config?: Partial<CfConfig>;
  hits?: Hit[];
  respond?: (hit: Hit) => Response;
  sessionFactory?: WakeBridgeRuntime["sessionFactory"] extends never ? never : ConstructorParameters<typeof WakeBridgeRuntime>[0]["sessionFactory"];
} = {}): { runtime: WakeBridgeRuntime; hits: Hit[] } {
  const hits = options.hits ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond ?? (() => new Response("ok", { status: 200 }))),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory: options.sessionFactory ?? (async () => quietSession()),
  });
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
  return { runtime, hits };
}

function hiddenFields(html: string): URLSearchParams {
  const params = new URLSearchParams();
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    params.set(match[1] ?? "", match[2] ?? "");
  }
  return params;
}

function authorizeUrl(clientId: string, verifierChallenge: string, state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: verifierChallenge,
    code_challenge_method: "S256",
    state,
    scope: "mcp",
    resource: RESOURCE,
  });
  return `${PUBLIC}/mcp-oauth/authorize?${params.toString()}`;
}

async function registerClient(runtime: WakeBridgeRuntime, clientName: string): Promise<string> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }),
    }),
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as { client_id?: string };
  assert.equal(typeof body.client_id, "string");
  return body.client_id ?? "";
}

function sessionCookie(response: Response): string {
  const pair = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.match(pair, /^t3_wake_session=/);
  return pair;
}

async function postConsent(
  runtime: WakeBridgeRuntime,
  html: string,
  input: { password?: string; cookie?: string; wake?: { kind: string; url: string; secret: string; chatId?: string; test?: boolean } },
): Promise<Response> {
  const params = hiddenFields(html);
  params.set("decision", "approve");
  if (input.password !== undefined) params.set("password", input.password);
  if (input.wake) {
    params.set("wake_kind", input.wake.kind);
    params.set("wake_url", input.wake.url);
    params.set("wake_secret", input.wake.secret);
    if (input.wake.chatId !== undefined) params.set("wake_chat", input.wake.chatId);
    if (input.wake.test !== false) params.set("wake_test", "1");
  }
  return runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: PUBLIC,
        ...(input.cookie ? { cookie: input.cookie } : {}),
      },
      body: params.toString(),
    }),
  );
}

async function approvalCode(response: Response, secret: string): Promise<string> {
  const html = response.status === 200 ? await response.text() : "";
  if (secret.length > 0) assert.equal(html.includes(secret), false, "secret echoed after approval");
  const raw = (response.headers.get("location") ?? html).replaceAll("&amp;", "&").replaceAll("&quot;", '"');
  const urlText = raw.match(/https:\/\/[^"<\s]+/)?.[0];
  assert.ok(urlText);
  const code = new URL(urlText).searchParams.get("code");
  assert.equal(typeof code, "string");
  assert.ok(code && code.length > 0);
  return code ?? "";
}

async function exchangeCode(runtime: WakeBridgeRuntime, clientId: string, code: string, verifier: string): Promise<string> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        resource: RESOURCE,
      }).toString(),
    }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { access_token?: string };
  assert.equal(typeof body.access_token, "string");
  return body.access_token ?? "";
}

function mcp(body: unknown, token: string): Request {
  return new Request(`${PUBLIC}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function toolCall(
  runtime: WakeBridgeRuntime,
  token: string,
  name: string,
  args: Record<string, unknown>,
  id = 1,
): Promise<ToolBody> {
  const response = await runtime.fetch(
    mcp({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, token),
  );
  assert.equal(response.status, 200);
  return (await response.json()) as ToolBody;
}

function channel(name: string, url: string, secret: string): ExtraChannel {
  return { id: `id-${name}`, name, kind: "bearer", url, secret, fanOut: false, ownerClientId: null };
}

async function postSettled(
  runtime: WakeBridgeRuntime,
  secret: string,
  threadId: string,
  runId: string,
  name = "thread.run_settled",
  data: Record<string, unknown> = {},
): Promise<Response> {
  const event = {
    eventId: `evt-${runId}`,
    name,
    timestamp: WHEN,
    data: { threadId, runId, outcome: "completed", occurredAt: WHEN, environmentId: ENV, ...data },
  };
  const raw = JSON.stringify(event);
  const timestampSec = Math.floor(NOW / 1000);
  const signature = await signStandardWebhook({ secret, webhookId: `msg-${runId}`, timestampSec, rawBody: raw });
  return runtime.fetch(
    new Request(`${PUBLIC}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": `msg-${runId}`,
        "webhook-timestamp": String(timestampSec),
        "webhook-signature": signature,
      },
      body: raw,
    }),
  );
}

async function adminRegister(runtime: WakeBridgeRuntime, threadId: string, webhookTarget: string): Promise<void> {
  const response = await runtime.fetch(
    new Request(`${PUBLIC}/admin/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ threadId, webhookTarget, title: threadId }),
    }),
  );
  assert.equal(response.status, 200);
}

test("two bots approve a wake method, route, inbox, and ack only their own wakes", async () => {
  const hits: Hit[] = [];
  let failA = false;
  let nextThread = "thread-a";
  const { runtime } = harness({
    hits,
    respond: (hit) => {
      if (hit.url === A_URL && failA) return new Response("no", { status: 500 });
      if (!hit.url.startsWith(T3)) return new Response("ok", { status: 200 });
      const rpc = JSON.parse(hit.body) as {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: { threadId?: string } };
      };
      if (rpc.method === "tools/list" || rpc.params?.name === undefined) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: { tools: [{ name: "t3_thread_read", description: "read" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const threadId = rpc.params.arguments?.threadId ?? nextThread;
      const title = threadId === "thread-noisy" ? `Hello\u0001${"x".repeat(250)}` : "Alpha notes";
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: { structuredContent: { threadId, environmentId: ENV, title } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const signing = generateWebhookSecret();
  runtime.store.setSigningSecret(signing);

  const alphaId = await registerClient(runtime, "Bot A");
  const alphaChallenge = await pkceS256Challenge(ALPHA_VERIFIER);
  const alphaHtml = await (await runtime.fetch(new Request(authorizeUrl(alphaId, alphaChallenge, "state-a")))).text();
  assert.match(alphaHtml, /Where should this bot&#39;s wakes go\?/);
  assert.match(alphaHtml, /name="wake_secret" type="password"/);
  const alphaApproved = await postConsent(runtime, alphaHtml, {
    password: ADMIN,
    wake: { kind: "bearer", url: A_URL, secret: SECRET_A, chatId: CHAT_A },
  });
  assert.equal(alphaApproved.status, 200);
  const alphaHtmlDone = await alphaApproved.clone().text();
  assert.match(alphaHtmlDone, /Test wake accepted/);
  assert.equal(alphaHtmlDone.includes(SECRET_A), false);
  assert.equal(alphaHtmlDone.includes(A_URL), false);
  const alphaCode = await approvalCode(alphaApproved, "");
  const cookie = sessionCookie(alphaApproved);
  const tokenA = await exchangeCode(runtime, alphaId, alphaCode, ALPHA_VERIFIER);

  const betaId = await registerClient(runtime, "Bot B");
  const betaChallenge = await pkceS256Challenge(BETA_VERIFIER);
  const betaPage = await runtime.fetch(new Request(authorizeUrl(betaId, betaChallenge, "state-b"), { headers: { cookie } }));
  const betaHtml = await betaPage.text();
  assert.match(betaHtml, /Where should this bot&#39;s wakes go\?/);
  const betaApproved = await postConsent(runtime, betaHtml, {
    cookie,
    wake: { kind: "bearer", url: B_URL, secret: SECRET_B, chatId: "chat-b" },
  });
  assert.equal(betaApproved.status, 200);
  const tokenB = await exchangeCode(runtime, betaId, await approvalCode(betaApproved, SECRET_B), BETA_VERIFIER);

  const saved = runtime.store.getExtraChannels();
  assert.deepEqual(saved.map((item) => item.name), ["Bot-A", "Bot-B"]);
  assert.equal(saved[0]?.ownerClientId, alphaId);
  assert.equal(saved[0]?.fanOut, false);
  assert.equal(saved[0]?.chatId, CHAT_A);
  assert.equal(hits.filter((hit) => hit.url === A_URL).length, 1);
  assert.equal(hits.filter((hit) => hit.url === B_URL).length, 1);
  hits.length = 0;

  const emptyInbox = await toolCall(runtime, tokenA, "t3_wake_inbox", {});
  assert.deepEqual(emptyInbox.result?.structuredContent?.items, []);

  nextThread = "thread-a";
  await toolCall(runtime, tokenA, "t3_thread_launch", {});
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-a")?.webhookTarget, "Bot-A");

  hits.length = 0;
  const delivered = await postSettled(runtime, signing, "thread-a", "run-a");
  assert.equal(delivered.status, 200);
  assert.deepEqual(hits.map((hit) => hit.url), [A_URL]);
  const wake = JSON.parse(hits[0]?.body ?? "{}") as { launchedBy?: string; chatId?: string; schemaVersion?: number; threadId?: string };
  assert.equal(wake.schemaVersion, 1);
  assert.equal(wake.threadId, "thread-a");
  assert.equal(wake.launchedBy, "Bot-A");
  assert.equal(wake.chatId, CHAT_A);
  assert.equal(hits[0]?.body.includes(SECRET_A), false);
  assert.equal(hits[0]?.body.includes(A_URL), false);

  const inboxA = await toolCall(runtime, tokenA, "t3_wake_inbox", { threadId: "thread-a" });
  const itemsA = inboxA.result?.structuredContent?.items as Array<Record<string, unknown>>;
  assert.equal(inboxA.result?.structuredContent?.untrusted, true);
  assert.equal(inboxA.result?.structuredContent?.instruction, "Verify with t3_thread_read before acting");
  assert.equal(itemsA.length, 1);
  assert.equal(itemsA[0]?.eventType, "thread.run_settled");
  assert.equal(itemsA[0]?.deliveryStatus, "accepted");
  assert.equal(itemsA[0]?.outcome, "completed");
  assert.equal(JSON.stringify(itemsA).includes(SECRET_A), false);
  assert.equal(JSON.stringify(itemsA).includes(A_URL), false);
  const wakeId = itemsA[0]?.id;
  assert.equal(typeof wakeId, "number");

  const inboxB = await toolCall(runtime, tokenB, "t3_wake_inbox", { includeAcked: true, threadId: "thread-a" });
  assert.deepEqual(inboxB.result?.structuredContent?.items, []);
  const stolen = await toolCall(runtime, tokenB, "t3_wake_inbox", { target: "Bot-A" });
  assert.equal(stolen.result?.isError, true);
  assert.equal(stolen.result?.structuredContent?.error, "channel owned by another client");
  const bindB = await toolCall(runtime, tokenB, "t3_wake_bind_thread", { threadId: "thread-a", target: "Bot-A" });
  assert.equal(bindB.result?.isError, true);
  assert.equal(bindB.result?.structuredContent?.error, "channel owned by another client");
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-a")?.webhookTarget, "Bot-A");

  const ackB = await toolCall(runtime, tokenB, "t3_wake_ack", { ids: [wakeId] });
  assert.equal(ackB.result?.structuredContent?.acked, 0);
  assert.equal(ackB.result?.structuredContent?.missing, 1);
  const ackA = await toolCall(runtime, tokenA, "t3_wake_ack", { ids: [wakeId] });
  assert.equal(ackA.result?.structuredContent?.acked, 1);
  assert.equal(ackA.result?.structuredContent?.missing, 0);
  const afterAck = await toolCall(runtime, tokenA, "t3_wake_inbox", {});
  assert.deepEqual(afterAck.result?.structuredContent?.items, []);
  const withAcked = await toolCall(runtime, tokenA, "t3_wake_inbox", { includeAcked: true });
  assert.equal((withAcked.result!.structuredContent!.items as unknown[]).length, 1);

  const statusA = await toolCall(runtime, tokenA, "t3_wake_status", {});
  const botsA = statusA.result?.structuredContent?.bots as Array<Record<string, unknown>>;
  assert.equal(botsA.length, 1);
  assert.equal(botsA[0]?.name, "Bot-A");
  assert.equal(botsA[0]?.configured, true);
  assert.equal(botsA[0]?.needsSecret, false);
  assert.equal(botsA[0]?.host, "a.example");
  assert.equal(botsA[0]?.setupUrl, `${PUBLIC}/setup`);
  assert.equal(JSON.stringify(botsA).includes(SECRET_A), false);
  assert.equal(JSON.stringify(botsA).includes(A_URL), false);

  runtime.store.setMuted(true);
  hits.length = 0;
  assert.equal((await postSettled(runtime, signing, "thread-a", "run-muted")).status, 200);
  assert.equal(hits.some((hit) => hit.url === A_URL || hit.url === B_URL), false);
  const muted = await toolCall(runtime, tokenA, "t3_wake_inbox", {});
  const mutedItems = muted.result?.structuredContent?.items as Array<Record<string, unknown>>;
  assert.equal(mutedItems.length, 1);
  assert.equal(mutedItems[0]?.deliveryStatus, "muted");
  assert.deepEqual((await toolCall(runtime, tokenB, "t3_wake_inbox", { includeAcked: true })).result?.structuredContent?.items, []);

  runtime.store.setMuted(false);
  failA = true;
  hits.length = 0;
  assert.equal((await postSettled(runtime, signing, "thread-a", "run-failed")).status, 200);
  assert.equal(hits.filter((hit) => hit.url === A_URL).length, POST_ATTEMPTS_PER_WAKE);
  assert.equal(hits.some((hit) => hit.url === B_URL), false);
  const failed = await toolCall(runtime, tokenA, "t3_wake_inbox", {});
  const failedItems = failed.result?.structuredContent?.items as Array<Record<string, unknown>>;
  assert.equal(failedItems.some((item) => item.deliveryStatus === "failed"), true);
  failA = false;

  nextThread = "thread-shared";
  await toolCall(runtime, tokenB, "t3_thread_launch", {});
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-shared")?.webhookTarget, "Bot-B");
  await toolCall(runtime, tokenA, "t3_thread_read", { threadId: "thread-shared" });
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-shared")?.webhookTarget, "Bot-B");

  nextThread = "thread-static";
  await toolCall(runtime, PROXY, "t3_thread_launch", {});
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-static")?.webhookTarget ?? null, null);

  nextThread = "thread-noisy";
  await toolCall(runtime, tokenA, "t3_thread_launch", {});
  await postSettled(runtime, signing, "thread-noisy", "run-noisy", "thread.run_settled", {
    summary: `${"secret-summary ".repeat(40)}\u0007`,
  });
  const noisy = await toolCall(runtime, tokenA, "t3_wake_inbox", { threadId: "thread-noisy" });
  const noisyItem = (noisy.result!.structuredContent!.items as Array<Record<string, unknown>>)[0];
  const noisyTitle = String(noisyItem?.title ?? "");
  assert.equal(noisyTitle.includes("\u0001"), false);
  assert.equal(noisyTitle.includes("\u0007"), false);
  assert.equal(noisyTitle.length <= 200, true);
  assert.equal(JSON.stringify(noisyItem).includes("secret-summary"), false);

  const manual = await toolCall(runtime, PROXY, "t3_wake_register_channel", {
    name: "manual-one",
    webhookUrl: "https://manual.example/hook",
    webhookSecret: "manual-secret",
    test: false,
    conversationId: "conv-manual",
  });
  assert.equal(manual.result?.structuredContent?.routing, "manual");
  assert.equal(manual.result?.structuredContent?.environmentId, ENV);
  assert.deepEqual(manual.result?.structuredContent?.projectIds, []);
  assert.deepEqual(manual.result?.structuredContent?.nextSteps, [
    "Launch threads through /mcp/manual-one, or call t3_wake_bind_thread to route an existing thread to manual-one.",
  ]);
  assert.equal(JSON.stringify(manual.result?.structuredContent).includes("manual-secret"), false);
  assert.equal(JSON.stringify(manual.result?.structuredContent).includes("https://manual.example/hook"), false);

  const bound = await toolCall(runtime, PROXY, "t3_wake_bind_thread", {
    threadId: "thread-manual",
    target: "manual-one",
    chatId: "chat-manual",
    replyTo: "reply-manual",
  });
  assert.deepEqual(bound.result?.structuredContent, {
    ok: true,
    threadId: "thread-manual",
    environmentId: ENV,
    target: "manual-one",
  });
  const manualRow = runtime.store.listRegistrations().find((row) => row.threadId === "thread-manual");
  assert.equal(manualRow?.chatId, "chat-manual");
  assert.equal(manualRow?.conversationId, "conv-manual");
  assert.equal(manualRow?.replyTo, "reply-manual");
  hits.length = 0;
  await postSettled(runtime, signing, "thread-manual", "run-manual");
  const manualWake = JSON.parse(hits.find((hit) => hit.url === "https://manual.example/hook")?.body ?? "{}") as {
    launchedBy?: string;
    chatId?: string;
    conversationId?: string;
    replyTo?: string;
  };
  assert.equal(manualWake.launchedBy, "manual-one");
  assert.equal(manualWake.chatId, "chat-manual");
  assert.equal(manualWake.conversationId, "conv-manual");
  assert.equal(manualWake.replyTo, "reply-manual");

  const automatic = await toolCall(runtime, tokenA, "t3_wake_register_channel", {
    name: "bot-a-extra",
    webhookUrl: "https://extra.example/hook",
    webhookSecret: "extra-secret",
    test: false,
  });
  assert.equal(automatic.result?.structuredContent?.routing, "automatic");
  assert.deepEqual(automatic.result?.structuredContent?.nextSteps, [
    "No further steps: threads you launch are routed to this bot automatically.",
  ]);
  nextThread = "thread-third";
  await toolCall(runtime, tokenA, "t3_thread_launch", {});
  assert.equal(runtime.store.listRegistrations().find((row) => row.threadId === "thread-third")?.webhookTarget, "Bot-A");

  const stateResponse = await runtime.fetch(new Request(`${PUBLIC}/setup/api/state`, { headers: { cookie } }));
  assert.equal(stateResponse.status, 200);
  const state = (await stateResponse.json()) as {
    environmentId?: string;
    oauthClients?: Array<Record<string, unknown>>;
    bots?: Array<Record<string, unknown>>;
    extraChannels?: Array<Record<string, unknown>>;
  };
  assert.equal(state.environmentId, ENV);
  assert.deepEqual(Object.keys(state.oauthClients?.[0] ?? {}).sort(), ["clientId", "clientName", "createdAt", "lastUsedAt", "tokenCount"]);
  const botA = state.bots?.find((bot) => bot.name === "Bot-A");
  assert.equal(botA?.host, "a.example");
  assert.equal(botA?.configured, true);
  assert.equal(JSON.stringify(state).includes(SECRET_A), false);
  assert.equal(JSON.stringify(state).includes(A_URL), false);

  const revoked = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/oauth/revoke`, {
      method: "POST",
      headers: { cookie, origin: PUBLIC, "content-type": "application/json" },
      body: JSON.stringify({ clientId: betaId }),
    }),
  );
  assert.equal(revoked.status, 200);
  const revokedBody = (await revoked.json()) as { ok?: boolean; revokedTokens?: number };
  assert.equal(revokedBody.ok, true);
  assert.equal(typeof revokedBody.revokedTokens, "number");
  assert.equal(runtime.store.getMcpOAuthClient(betaId)?.clientId, betaId);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.name === "Bot-B"), true);
  const rejected = await runtime.fetch(mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, tokenB));
  assert.equal(rejected.status, 401);

  const deleted = await runtime.fetch(
    new Request(`${PUBLIC}/setup/api/bots/delete`, {
      method: "POST",
      headers: { cookie, origin: PUBLIC, "content-type": "application/json" },
      body: JSON.stringify({ clientId: betaId }),
    }),
  );
  assert.equal(deleted.status, 200);
  const deletedBody = (await deleted.json()) as { ok?: boolean; deletedChannels?: number };
  assert.equal(deletedBody.ok, true);
  assert.equal(deletedBody.deletedChannels, 1);
  assert.equal(runtime.store.getMcpOAuthClient(betaId), undefined);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.name === "Bot-B"), false);
  assert.equal(runtime.store.getExtraChannels().some((item) => item.name === "Bot-A"), true);
});

test("consent wake validation keeps fields and never echoes a secret before the password check", async () => {
  const { runtime } = harness();
  const clientId = await registerClient(runtime, "Bot Bad");
  const challenge = await pkceS256Challenge(ALPHA_VERIFIER);
  const html = await (await runtime.fetch(new Request(authorizeUrl(clientId, challenge, "state-bad")))).text();
  const wrong = await postConsent(runtime, html, {
    password: "not-the-password",
    wake: { kind: "bearer", url: A_URL, secret: SECRET_A },
  });
  assert.equal(wrong.status, 401);
  const wrongHtml = await wrong.text();
  assert.match(wrongHtml, /Incorrect password/);
  assert.equal(wrongHtml.includes(SECRET_A), false);
  assert.equal(wrongHtml.includes(A_URL), false);

  const invalid = await postConsent(runtime, html, {
    password: ADMIN,
    wake: { kind: "bearer", url: "http://bad.example/hook", secret: SECRET_A, chatId: CHAT_A },
  });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.headers.get("location"), null);
  const invalidHtml = await invalid.text();
  assert.match(invalidHtml, /Use an https URL with no username or password/);
  assert.match(invalidHtml, /<details class="wake" open>/);
  assert.match(invalidHtml, /<option value="bearer" selected>/);
  assert.match(invalidHtml, /value="http:\/\/bad\.example\/hook"/);
  assert.match(invalidHtml, /value="chat-a"/);
  assert.match(invalidHtml, /name="wake_secret" type="password"[^>]*value=""/);
  assert.equal(invalidHtml.includes("secret-bot-a"), false);
  assert.equal(invalidHtml.includes("mcp_code_"), false);
  assert.match(invalid.headers.get("set-cookie") ?? "", /t3_wake_session=/);
  assert.equal(runtime.store.getExtraChannels().length, 0);

  const cookie = sessionCookie(invalid);
  const retryHtml = await (await runtime.fetch(new Request(authorizeUrl(clientId, challenge, "state-bad-2"), { headers: { cookie } }))).text();
  const skipped = await postConsent(runtime, retryHtml, { cookie });
  assert.equal(skipped.status, 302);
  assert.equal(runtime.store.getExtraChannels().length, 0);
});

test("send budgets are counted per target and failures do not spend the success budget", async () => {
  const hits: Hit[] = [];
  const { runtime } = harness({
    hits,
    config: { maxSendsPerHour: 1, outboxMaxAttempts: 1 },
    respond: (hit) => new Response(hit.url === "https://c.example/hook" ? "no" : "ok", { status: hit.url === "https://c.example/hook" ? 500 : 200 }),
  });
  const signing = generateWebhookSecret();
  runtime.store.setSigningSecret(signing);
  runtime.store.setExtraChannels([
    channel("bot-a", A_URL, "sa"),
    channel("bot-b", B_URL, "sb"),
  ]);
  await adminRegister(runtime, "ta", "bot-a");
  await adminRegister(runtime, "tb", "bot-b");
  assert.equal((await postSettled(runtime, signing, "ta", "run-a1")).status, 200);
  assert.equal((await postSettled(runtime, signing, "tb", "run-b1")).status, 200);
  assert.equal(hits.filter((hit) => hit.url === A_URL).length, 1);
  assert.equal(hits.filter((hit) => hit.url === B_URL).length, 1);
  hits.length = 0;
  await postSettled(runtime, signing, "ta", "run-a2");
  await postSettled(runtime, signing, "tb", "run-b2");
  assert.equal(hits.length, 0);
  assert.equal(runtime.store.countSendsSince("bot-a", 0), 1);
  assert.equal(runtime.store.countSendsSince("bot-b", 0), 1);

  const failedHits: Hit[] = [];
  const failed = harness({
    hits: failedHits,
    config: { maxSendsPerHour: 20, outboxMaxAttempts: 1 },
    respond: (hit) => new Response(hit.url === "https://c.example/hook" ? "no" : "ok", { status: hit.url === "https://c.example/hook" ? 500 : 200 }),
  });
  const failedSigning = generateWebhookSecret();
  failed.runtime.store.setSigningSecret(failedSigning);
  failed.runtime.store.setExtraChannels([
    channel("bot-c", "https://c.example/hook", "sc"),
    channel("bot-d", "https://d.example/hook", "sd"),
  ]);
  await adminRegister(failed.runtime, "tc", "bot-c");
  await adminRegister(failed.runtime, "td", "bot-d");
  for (let index = 0; index < FAILURE_SENDS_PER_HOUR; index += 1) {
    assert.equal((await postSettled(failed.runtime, failedSigning, "tc", `run-c-${index}`)).status, 200);
  }
  assert.equal(
    failedHits.filter((hit) => hit.url === "https://c.example/hook").length,
    FAILURE_SENDS_PER_HOUR * POST_ATTEMPTS_PER_WAKE,
  );
  assert.equal(failed.runtime.store.countSendsSince("bot-c", 0), 0);
  assert.equal(failed.runtime.store.countFailuresSince("bot-c", 0), FAILURE_SENDS_PER_HOUR);
  const before = failedHits.length;
  await postSettled(failed.runtime, failedSigning, "tc", "run-c-blocked");
  assert.equal(failedHits.length, before);
  await postSettled(failed.runtime, failedSigning, "td", "run-d");
  assert.equal(failedHits.filter((hit) => hit.url === "https://d.example/hook").length, 1);
  const inbox = failed.runtime.store.listWakeInbox({ targets: ["bot-c"], limit: 20, includeAcked: true, threadId: null });
  assert.equal(inbox.some((row) => row.deliveryStatus === "failed"), true);
});

test("reauth link is signed without ADMIN_SECRET when a webhook signing secret exists", async () => {
  const hits: Hit[] = [];
  let phase: "sync" | "start" = "sync";
  const signing = generateWebhookSecret();
  const { runtime } = harness({
    hits,
    config: { adminSecret: "", reauthAlertEnabled: true },
    sessionFactory: async (provider) => {
      if (phase === "sync") throw new ReauthRequiredError(401);
      if (!provider.state || !provider.redirectToAuthorization) throw new Error("oauth provider is incomplete");
      provider.redirectToAuthorization(new URL(`https://auth.example/authorize?state=${provider.state()}`));
      return quietSession();
    },
  });
  runtime.store.setSigningSecret(signing);
  const first = await runtime.syncTick();
  assert.deepEqual(first, { ingress: "skipped", auth: "reauth_required" });
  const alert = JSON.parse(hits[0]?.body ?? "{}") as { hint?: string; reauthUrl?: string };
  assert.equal(alert.hint, "Open reauthUrl in a browser to sign in again.");
  const reauthUrl = alert.reauthUrl ?? "";
  assert.equal(reauthUrl.startsWith(`${PUBLIC}/oauth/start?token=`), true);
  assert.equal(JSON.stringify(alert).includes(signing), false);
  const token = new URL(reauthUrl).searchParams.get("token") ?? "";
  assert.equal(
    await verifySignedLinkToken({
      secret: await derivePurposeKey(signing, REAUTH_LINK_PURPOSE),
      token,
      purpose: REAUTH_LINK_PURPOSE,
      nowSec: Math.floor(NOW / 1000),
    }),
    true,
  );
  phase = "start";
  const denied = await runtime.fetch(new Request(`${PUBLIC}/oauth/start`));
  assert.equal(denied.status, 401);
  const started = await runtime.fetch(
    new Request(`${PUBLIC}/oauth/start?token=${encodeURIComponent(token)}`, { headers: { accept: "application/json" } }),
  );
  assert.equal(started.status, 200);
  const startedBody = (await started.json()) as { authorizationUrl?: string };
  assert.match(startedBody.authorizationUrl ?? "", /^https:\/\/auth\.example\/authorize\?state=/);
});

test("setup page speaks in bots and keeps the legacy control snippets", () => {
  const html = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
  assert.equal(script.length > 0, true);
  new Function(script);
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(html), false);
  assert.deepEqual(Object.keys(setupCopy.en), Object.keys(setupCopy.zh));
  assert.match(html, /Bots/);
  assert.match(html, /机器人/);
  assert.match(html, /Add a wake method manually/);
  assert.match(html, /手动添加唤醒方式/);
  assert.match(html, /copyControl\("environment-id"/);
  assert.match(html, /copyControl\("bot-mcp-url"/);
  assert.match(html, /\/setup\/api\/bots\/delete/);
  assert.match(html, /id: "extra-channel-list"/);
  assert.match(html, /state\.oauthClients/);
  assert.match(html, /id: "extra-channel-form"/);
  assert.match(html, /text: t\("sendTest"\)/);
  assert.equal(html.includes(setupCopy.en.botsTitle), true);
  assert.equal(html.includes(setupCopy.zh.botsTitle), true);
});
