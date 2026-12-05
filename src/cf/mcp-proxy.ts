import { constantTimeEqual } from "../standard-webhooks.ts";
import type { FetchLike } from "../webhook.ts";
import type { CfConfig } from "./config.ts";

const TARGET_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const WATCHED_TOOLS = new Set(["t3_thread_launch", "t3_thread_send"]);
export const WAKE_REGISTER_CHANNEL_TOOL = "t3_wake_register_channel";
export const WAKE_BIND_THREAD_TOOL = "t3_wake_bind_thread";
export const WAKE_INBOX_TOOL = "t3_wake_inbox";
export const WAKE_ACK_TOOL = "t3_wake_ack";
export const WAKE_STATUS_TOOL = "t3_wake_status";
const SYNTHETIC_TOOL_NAMES = new Set<string>([
  WAKE_REGISTER_CHANNEL_TOOL,
  WAKE_BIND_THREAD_TOOL,
  WAKE_INBOX_TOOL,
  WAKE_ACK_TOOL,
  WAKE_STATUS_TOOL,
]);

export type SyntheticToolOutcome = {
  isError: boolean;
  payload: Record<string, unknown>;
};
const REQUEST_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "authorization",
  "cookie",
]);

export type McpProxyRegistration = {
  environmentId: string;
  threadId: string;
  projectId: string | null;
  title: string | null;
  link: string | null;
  webhookTarget: string | null;
  caller?: McpProxyCaller;
};

export type McpOAuthTokenCheck =
  | { valid: true; clientId: string; resource: string | null }
  | { valid: false };

export type McpProxyCaller =
  | { kind: "static" }
  | { kind: "oauth"; clientId: string; resource: string | null };

export type McpProxyHandlerOptions = {
  request: Request;
  url: URL;
  config: CfConfig;
  fetchImpl: FetchLike;
  upstreamAccessToken: string | undefined;
  onUpstreamReauth: (status: 401 | 403) => void | Promise<void>;
  onAutoRegister: (registration: McpProxyRegistration) => void | Promise<void>;
  onSyntheticTool?: (name: string, args: Record<string, unknown>, caller: McpProxyCaller) => Promise<SyntheticToolOutcome>;
  extraTargets?: readonly string[];
  verifyOAuthToken?: (token: string) => Promise<McpOAuthTokenCheck>;
  wwwAuthenticate?: string;
  waitUntil?: (promise: Promise<unknown>) => void;
  log?: (line: string) => void;
};

type RpcCall = {
  id: string | number | null;
  method?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
};

export function parseMcpProxyPath(pathname: string): { target: string | null } | undefined {
  if (pathname === "/mcp") return { target: null };
  if (!pathname.startsWith("/mcp/")) return undefined;
  const rest = pathname.slice("/mcp/".length);
  if (!TARGET_NAME.test(rest)) return undefined;
  return { target: rest };
}

function stripSlashPath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
  return pathname;
}

export function oauthResourceMatches(resource: string | null, requestUrl: URL): boolean {
  const requestPath = stripSlashPath(requestUrl.pathname);
  if (resource === null || resource.trim().length === 0) return requestPath === "/mcp";
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    return false;
  }
  return stripSlashPath(parsed.pathname) === requestPath && parsed.origin === requestUrl.origin;
}

export async function handleMcpProxy(options: McpProxyHandlerOptions): Promise<Response> {
  const route = parseMcpProxyPath(options.url.pathname);
  if (!route) return json({ error: "not found" }, 404);
  const presented = bearerToken(options.request);
  const [adminHit, staticHit] = await Promise.all([
    bearerMatches(presented, options.config.adminSecret),
    bearerMatches(presented, options.config.mcpProxySecret),
  ]);
  const challenge = { "www-authenticate": options.wwwAuthenticate ?? "Bearer" };
  if (adminHit) return json({ error: "unauthorized" }, 401, challenge);
  let caller: McpProxyCaller | undefined;
  if (staticHit) {
    caller = { kind: "static" };
  } else if (presented !== undefined && options.verifyOAuthToken) {
    const check = await options.verifyOAuthToken(presented);
    if (check.valid) {
      if (!oauthResourceMatches(check.resource, options.url)) return json({ error: "unauthorized" }, 401, challenge);
      caller = { kind: "oauth", clientId: check.clientId, resource: check.resource };
    }
  }
  if (!caller) return json({ error: "unauthorized" }, 401, challenge);
  if (route.target !== null && !knownProxyTarget(route.target, options.config, options.extraTargets)) {
    return json({ error: "not found" }, 404);
  }
  const method = options.request.method.toUpperCase();
  if (method !== "POST" && method !== "GET" && method !== "DELETE") {
    return json({ error: "method not allowed" }, 405, { allow: "GET, POST, DELETE" });
  }
  if (!options.upstreamAccessToken) {
    return json({ error: "upstream_unauthorized", hint: "complete /oauth/start first" }, 503);
  }

  let bodyText: string | undefined;
  let rpc: RpcCall | undefined;
  let rewriteList = false;
  let mergeUpstream: ((text: string) => string) | undefined;
  if (method === "POST") {
    bodyText = await options.request.text();
    const denied = deniedPolicyResponse(bodyText, options.config.mcpProxyDenyTools);
    if (denied) return denied;
    rewriteList = bodyListsTools(bodyText);
    const synthetic = await dispatchSynthetic(bodyText, options, caller);
    if (synthetic?.kind === "done") return synthetic.response;
    if (synthetic?.kind === "forward") {
      bodyText = synthetic.body;
      mergeUpstream = synthetic.merge;
    }
    rpc = parseRpc(bodyText);
  }

  let upstream: Response;
  try {
    const init: RequestInit = {
      method,
      headers: upstreamHeaders(options.request.headers, options.upstreamAccessToken),
      redirect: "manual",
    };
    if (method === "POST") init.body = bodyText ?? "";
    upstream = await options.fetchImpl(upstreamUrl(options.config.t3McpUrl, options.url.search), init);
  } catch {
    options.log?.("mcp proxy upstream failed");
    return json({ error: "upstream_unavailable" }, 502);
  }

  if (upstream.status === 401 || upstream.status === 403) {
    await upstream.body?.cancel().catch(() => undefined);
    await options.onUpstreamReauth(upstream.status);
    return json({ error: "upstream_reauth_required" }, 502);
  }

  const watched =
    rpc?.method === "tools/call" && rpc.toolName !== undefined && WATCHED_TOOLS.has(rpc.toolName);
  const type = mediaType(upstream.headers.get("content-type"));
  if (rewriteList && type === "text/event-stream") {
    const text = await upstream.text();
    const output = rewriteToolsListSse(text, options.config.mcpProxyDenyTools);
    return new Response(output, {
      status: upstream.status,
      headers: safeResponseHeaders(upstream.headers, { decoded: true, rewritten: output !== text }),
    });
  }
  if (watched && type === "text/event-stream" && upstream.body) {
    return streamRegistration(upstream, rpc, route.target, options, caller);
  }

  if (type === "application/json") {
    const text = await upstream.text();
    let output = text;
    if (mergeUpstream) output = mergeUpstream(output);
    if (rewriteList) output = rewriteToolsListMessage(output, options.config.mcpProxyDenyTools) ?? output;
    if (watched && rpc) await registerJson(output, rpc, route.target, options, caller);
    return new Response(output, {
      status: upstream.status,
      headers: safeResponseHeaders(upstream.headers, { decoded: true, rewritten: output !== text }),
    });
  }

  return new Response(upstream.body, { status: upstream.status, headers: safeResponseHeaders(upstream.headers) });
}

function streamRegistration(
  upstream: Response,
  rpc: RpcCall | undefined,
  target: string | null,
  options: McpProxyHandlerOptions,
  caller: McpProxyCaller,
): Response {
  const body = upstream.body;
  if (!body || !rpc) {
    return new Response(body, { status: upstream.status, headers: safeResponseHeaders(upstream.headers) });
  }
  const [toClient, toInspect] = body.tee();
  const task = consumeSse(toInspect, async (data) => {
    return registerJson(data, rpc, target, options, caller);
  }).catch(() => {
    options.log?.("mcp proxy auto-register skipped");
  });
  try {
    options.waitUntil?.(task);
  } catch {
    options.log?.("mcp proxy auto-register skipped");
  }
  return new Response(toClient, { status: upstream.status, headers: safeResponseHeaders(upstream.headers) });
}

async function registerJson(
  text: string,
  rpc: RpcCall,
  target: string | null,
  options: McpProxyHandlerOptions,
  caller: McpProxyCaller,
): Promise<boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    options.log?.("mcp proxy auto-register skipped");
    return false;
  }
  try {
    const record = asRecord(parsed);
    if (!record || record.result === undefined) return false;
    if (asRecord(record.result)?.isError === true) return false;
    const extracted = extractRegistration(record.result, rpc.arguments, options.config);
    if (!extracted) {
      options.log?.("mcp proxy auto-register skipped");
      return false;
    }
    await options.onAutoRegister({ ...extracted, webhookTarget: target, caller });
    return true;
  } catch {
    options.log?.("mcp proxy auto-register skipped");
    return false;
  }
}

function extractRegistration(
  result: unknown,
  args: Record<string, unknown> | undefined,
  config: CfConfig,
): Omit<McpProxyRegistration, "webhookTarget"> | undefined {
  const payload = payloadOf(result);
  const thread = payload ? asRecord(payload.thread) : undefined;
  const threadId = firstString(payload?.threadId, thread?.threadId, thread?.id, args?.threadId);
  const environmentId = firstString(
    payload?.environmentId,
    thread?.environmentId,
    args?.environmentId,
    config.environmentId,
  );
  if (!threadId || !environmentId) return undefined;
  return {
    threadId,
    environmentId,
    projectId: firstString(payload?.projectId, thread?.projectId, args?.projectId) ?? null,
    title: firstString(payload?.title, thread?.title, args?.title) ?? null,
    link: firstString(payload?.link, thread?.link) ?? null,
  };
}

function identifiedPayload(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  return firstString(record.threadId) !== undefined || asRecord(record.thread) !== undefined;
}

function contentPayloads(content: unknown): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [];
  const found: Record<string, unknown>[] = [];
  for (const item of content) {
    const text = asRecord(item)?.text;
    if (typeof text !== "string") continue;
    try {
      const parsed = asRecord(JSON.parse(text) as unknown);
      if (parsed) found.push(parsed);
    } catch {
      continue;
    }
  }
  return found;
}

function payloadOf(result: unknown): Record<string, unknown> | undefined {
  const record = asRecord(result);
  if (!record) return undefined;
  const structured = asRecord(record.structuredContent);
  if (identifiedPayload(structured)) return structured;
  const texts = contentPayloads(record.content);
  return texts.find((item) => identifiedPayload(item)) ?? texts[0] ?? structured;
}

type ToolSchema = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

function syntheticToolSchemas(): ToolSchema[] {
  return [
    {
      name: WAKE_REGISTER_CHANNEL_TOOL,
      description:
        "Register this bot as a named wake channel stored with the /setup extra channels. kind defaults to bearer. fanOut defaults to false so only this bot's threads are delivered here. test defaults to true and sends daemon.ping. webhookUrl is required for bearer, ntfy, discord, slack, and feishu. webhookSecret is optional for bearer and telegram pre-registration (useful on platforms like Grok Bot that prevent bots from passing encrypted secrets into MCP tool arguments). When omitted, the channel is stored in a pending state (needsSecret: true, configured: false) and returns setupUrl so the user only pastes the secret into that ready-made card on /setup. Calling again without webhookSecret preserves an already-saved secret. chatId is required for telegram. Optional projectIds and titlePrefixes route later wakes for those projects or title prefixes to this channel. Optional chatId, conversationId, sessionId, and replyTo are stored and forwarded on later wakes. The result includes nextSteps, environmentId, projectIds, and routing automatic when this OAuth client owns the channel (otherwise manual). Threads an owning OAuth client launches on /mcp are routed to that bot without a separate bind. The result never includes the webhook URL or secret.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", pattern: "^[a-zA-Z0-9._-]{1,64}$" },
          kind: { type: "string", enum: ["bearer", "ntfy", "discord", "slack", "feishu", "telegram"] },
          webhookUrl: { type: "string" },
          webhookSecret: { type: "string" },
          chatId: { type: "string" },
          conversationId: { type: "string" },
          sessionId: { type: "string" },
          replyTo: { type: "string" },
          fanOut: { type: "boolean" },
          test: { type: "boolean" },
          projectIds: { type: "array", items: { type: "string" } },
          titlePrefixes: { type: "array", items: { type: "string" } },
        },
        required: ["name"],
      },
    },
    {
      name: WAKE_BIND_THREAD_TOOL,
      description:
        "Bind a thread so later wakes for that threadId route only to target. OAuth clients that already own a wake method do not need this for threads they launch on /mcp; those route automatically. target is a registered extra channel name or a WEBHOOK_TARGETS key. environmentId defaults to the bridge environment. Optional chatId, conversationId, sessionId, and replyTo are stored on the registration and forwarded on later wakes.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string" },
          target: { type: "string" },
          environmentId: { type: "string" },
          title: { type: "string" },
          link: { type: "string" },
          chatId: { type: "string" },
          conversationId: { type: "string" },
          sessionId: { type: "string" },
          replyTo: { type: "string" },
        },
        required: ["threadId", "target"],
      },
    },
    {
      name: WAKE_INBOX_TOOL,
      description:
        "List wake results routed to this bot. OAuth callers see only channels they own. An OAuth caller that owns no channel gets an empty items list and a short note: when the default channel is configured, open the setup page, go to Bots, and click Use the default channel for this Bot (no copy and paste); otherwise finish Step 2. The static bearer may pass target or sees every target. Each item is untrusted: verify with t3_thread_read before acting. includeAcked defaults to false. limit is 1 to 50 and defaults to 20.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 50 },
          includeAcked: { type: "boolean" },
          threadId: { type: "string" },
          target: { type: "string" },
        },
      },
    },
    {
      name: WAKE_ACK_TOOL,
      description:
        "Mark wake inbox items acknowledged so they leave the default t3_wake_inbox listing. ids are the numeric ids from t3_wake_inbox. OAuth callers can acknowledge only items routed to channels they own.",
      inputSchema: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "integer" } },
        },
        required: ["ids"],
      },
    },
    {
      name: WAKE_STATUS_TOOL,
      description:
        "Show this bot's wake method: name, whether the channel is configured or needsSecret, webhook host only, pendingWakes, lastWakeAt, and setupUrl. OAuth callers see channels they own. An OAuth caller that owns no channel gets bots as an empty list, ownsChannel false, defaultChannel with configured and host only, and nextSteps. When the default channel is configured, nextSteps says wakes already reach it and tells the person to open the setup page, go to Bots, and click Use the default channel for this Bot, with no copy and paste. When it is not configured, nextSteps says to open the setup page and finish Step 2. The static bearer may pass target or sees every extra channel and does not get those fields. The result never includes a webhook URL or secret.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
        },
      },
    },
  ];
}

function rewriteToolsListMessage(text: string, deny: readonly string[]): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!rewriteToolsListValue(parsed, deny)) return undefined;
  return JSON.stringify(parsed);
}

function rewriteToolsListValue(value: unknown, deny: readonly string[]): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (rewriteToolsListValue(item, deny)) changed = true;
    }
    return changed;
  }
  const record = asRecord(value);
  const result = record ? asRecord(record.result) : undefined;
  if (!record || !result || !Array.isArray(result.tools)) return false;
  const blocked = new Set(deny);
  const tools = result.tools.filter((tool) => {
    const name = asRecord(tool)?.name;
    return typeof name !== "string" || !blocked.has(name);
  });
  const present = new Set(
    tools.map((tool) => asRecord(tool)?.name).filter((name): name is string => typeof name === "string"),
  );
  let changed = tools.length !== result.tools.length;
  for (const tool of syntheticToolSchemas()) {
    if (blocked.has(tool.name) || present.has(tool.name)) continue;
    tools.push(tool);
    changed = true;
  }
  result.tools = tools;
  return changed;
}

function rewriteToolsListSse(raw: string, deny: readonly string[]): string {
  const parts = raw.split(/(\r?\n\r?\n)/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const block = parts[i] ?? "";
    const sep = parts[i + 1] ?? "";
    const data = sseData(block);
    const filtered = data ? rewriteToolsListMessage(data, deny) : undefined;
    if (!filtered) {
      out.push(block, sep);
      continue;
    }
    const nonData = block.split(/\r?\n/).filter((line) => !line.startsWith("data:"));
    nonData.push(`data: ${filtered}`);
    out.push(nonData.join("\n"), sep);
  }
  return out.join("");
}

type SyntheticCall = { name: string; args: Record<string, unknown>; invalidArguments: boolean };

function syntheticCall(record: Record<string, unknown> | undefined): SyntheticCall | undefined {
  if (!record || record.method !== "tools/call") return undefined;
  const params = asRecord(record.params);
  if (!params || typeof params.name !== "string" || !SYNTHETIC_TOOL_NAMES.has(params.name)) return undefined;
  if (params.arguments === undefined) return { name: params.name, args: {}, invalidArguments: false };
  const args = asRecord(params.arguments);
  if (!args) return { name: params.name, args: {}, invalidArguments: true };
  return { name: params.name, args, invalidArguments: false };
}

function toolEnvelope(id: string | number | null, outcome: SyntheticToolOutcome): Record<string, unknown> {
  const result: Record<string, unknown> = {
    content: [{ type: "text", text: JSON.stringify(outcome.payload) }],
    structuredContent: outcome.payload,
  };
  if (outcome.isError) result.isError = true;
  return { jsonrpc: "2.0", id, result };
}

async function runSynthetic(
  call: SyntheticCall,
  options: McpProxyHandlerOptions,
  caller: McpProxyCaller,
): Promise<SyntheticToolOutcome> {
  if (call.invalidArguments) return { isError: true, payload: { ok: false, error: "arguments must be an object" } };
  if (!options.onSyntheticTool) return { isError: true, payload: { ok: false, error: "tool unavailable" } };
  try {
    return await options.onSyntheticTool(call.name, call.args, caller);
  } catch {
    options.log?.("mcp proxy synthetic tool failed");
    return { isError: true, payload: { ok: false, error: "request failed" } };
  }
}

type SyntheticDispatch =
  | { kind: "done"; response: Response }
  | { kind: "forward"; body: string; merge: (upstreamText: string) => string };

async function dispatchSynthetic(
  raw: string,
  options: McpProxyHandlerOptions,
  caller: McpProxyCaller,
): Promise<SyntheticDispatch | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  const batch = Array.isArray(parsed);
  const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const syntheticAt: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (syntheticCall(asRecord(items[index]))) syntheticAt.push(index);
  }
  if (syntheticAt.length === 0) return undefined;
  const localByIndex = new Map<number, Record<string, unknown>>();
  for (const index of syntheticAt) {
    const record = asRecord(items[index]);
    const call = syntheticCall(record);
    if (!record || !call) continue;
    const id = record.id;
    const rpcId = typeof id === "string" || typeof id === "number" ? id : null;
    localByIndex.set(index, toolEnvelope(rpcId, await runSynthetic(call, options, caller)));
  }
  if (syntheticAt.length === items.length) {
    if (!batch) {
      const only = localByIndex.get(0);
      return {
        kind: "done",
        response: json(only ?? toolEnvelope(null, { isError: true, payload: { ok: false, error: "request failed" } }), 200),
      };
    }
    const results: Record<string, unknown>[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const local = localByIndex.get(index);
      if (local) results.push(local);
    }
    return { kind: "done", response: json(results, 200) };
  }
  const forwardItems = items.filter((_, index) => !localByIndex.has(index));
  return {
    kind: "forward",
    body: JSON.stringify(forwardItems),
    merge: (upstreamText) => mergeSyntheticBatch(items, localByIndex, upstreamText),
  };
}

function mergeSyntheticBatch(
  items: unknown[],
  localByIndex: Map<number, Record<string, unknown>>,
  upstreamText: string,
): string {
  let upstreamParsed: unknown;
  try {
    upstreamParsed = JSON.parse(upstreamText) as unknown;
  } catch {
    return upstreamText;
  }
  const upstreamItems = Array.isArray(upstreamParsed) ? upstreamParsed : [upstreamParsed];
  const forwardedIndexes: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (!localByIndex.has(index)) forwardedIndexes.push(index);
  }
  const byForwardIndex = new Map<number, unknown>();
  if (upstreamItems.length === forwardedIndexes.length) {
    forwardedIndexes.forEach((index, offset) => {
      byForwardIndex.set(index, upstreamItems[offset]);
    });
  } else {
    const used = new Set<number>();
    for (const index of forwardedIndexes) {
      const id = asRecord(items[index])?.id;
      let found = upstreamItems.findIndex((item, itemIndex) => !used.has(itemIndex) && asRecord(item)?.id === id);
      if (found < 0) found = upstreamItems.findIndex((_, itemIndex) => !used.has(itemIndex));
      if (found >= 0) {
        used.add(found);
        byForwardIndex.set(index, upstreamItems[found]);
      }
    }
  }
  const out: unknown[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const local = localByIndex.get(index);
    if (local) {
      out.push(local);
      continue;
    }
    const upstream = byForwardIndex.get(index);
    if (upstream !== undefined) out.push(upstream);
  }
  return JSON.stringify(out);
}

function bodyListsTools(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.some((item) => asRecord(item)?.method === "tools/list");
  } catch {
    return false;
  }
}

function rpcFromRecord(record: Record<string, unknown>): RpcCall {
  const params = asRecord(record.params);
  const id = record.id;
  return {
    id: typeof id === "string" || typeof id === "number" ? id : null,
    method: typeof record.method === "string" ? record.method : undefined,
    toolName: params && typeof params.name === "string" ? params.name : undefined,
    arguments: params ? asRecord(params.arguments) : undefined,
  };
}

function deniedPolicyResponse(raw: string, deny: readonly string[]): Response | undefined {
  if (deny.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  const blocked = new Set(deny);
  const errorFor = (id: string | number | null) => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32003, message: "tool disabled by proxy policy" },
  });
  if (Array.isArray(parsed)) {
    const calls = parsed.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined).map(rpcFromRecord);
    const hasDenied = calls.some(
      (call) => call.method === "tools/call" && call.toolName !== undefined && blocked.has(call.toolName),
    );
    if (!hasDenied) return undefined;
    const errors = calls.filter((call) => call.id !== null).map((call) => errorFor(call.id));
    return json(errors.length > 0 ? errors : [errorFor(null)], 200);
  }
  const record = asRecord(parsed);
  if (!record) return undefined;
  const call = rpcFromRecord(record);
  if (call.method === "tools/call" && call.toolName !== undefined && blocked.has(call.toolName)) {
    return json(errorFor(call.id), 200);
  }
  return undefined;
}

function parseRpc(raw: string): RpcCall | undefined {
  try {
    const record = asRecord(JSON.parse(raw) as unknown);
    if (!record) return undefined;
    return rpcFromRecord(record);
  } catch {
    return undefined;
  }
}

function upstreamUrl(base: string, search: string): string {
  if (search.length === 0) return base;
  const query = search.startsWith("?") ? search.slice(1) : search;
  return `${base}${base.includes("?") ? "&" : "?"}${query}`;
}

function upstreamHeaders(source: Headers, token: string): Headers {
  const headers = new Headers();
  source.forEach((value, key) => {
    if (REQUEST_HOP.has(key.toLowerCase())) return;
    headers.append(key, value);
  });
  headers.set("authorization", `Bearer ${token}`);
  return headers;
}

function safeResponseHeaders(source: Headers, options?: { decoded?: boolean; rewritten?: boolean }): Headers {
  const headers = new Headers();
  source.forEach((value, key) => {
    const name = key.toLowerCase();
    if (REQUEST_HOP.has(name) || name === "set-cookie") return;
    if (options?.decoded && name === "content-encoding") return;
    if (options?.rewritten && name === "etag") return;
    headers.append(key, value);
  });
  return headers;
}

function mediaType(value: string | null): string {
  if (!value) return "";
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

async function bearerMatches(presented: string | undefined, secret: string): Promise<boolean> {
  if (!presented) return false;
  const encoder = new TextEncoder();
  const digest = (value: string) =>
    crypto.subtle.digest("SHA-256", encoder.encode(value)).then((buffer) => new Uint8Array(buffer));
  const [left, right] = await Promise.all([digest(presented), digest(secret)]);
  if (secret.length === 0) return false;
  return constantTimeEqual(left, right);
}

async function consumeSse(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => Promise<boolean>,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const emit = async (event: string): Promise<boolean> => {
    const data = sseData(event);
    if (!data) return false;
    return onData(data);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const pieces = buffer.split(/\r?\n\r?\n/);
      buffer = pieces.pop() ?? "";
      for (const piece of pieces) {
        if (piece.trim().length > 0 && (await emit(piece))) {
          await reader.cancel().catch(() => undefined);
          return;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) await emit(buffer);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function sseData(event: string): string | undefined {
  const data: string[] = [];
  for (const line of event.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.length === 0) return undefined;
  const joined = data.join("\n");
  return joined.length > 0 ? joined : undefined;
}

function knownProxyTarget(target: string, config: CfConfig, extraTargets: readonly string[] | undefined): boolean {
  if (Object.hasOwn(config.webhookTargets, target)) return true;
  return (extraTargets ?? []).includes(target);
}

function json(body: unknown, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}
