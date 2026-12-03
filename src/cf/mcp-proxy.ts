import { constantTimeEqual } from "../standard-webhooks.ts";
import type { FetchLike } from "../webhook.ts";
import type { CfConfig } from "./config.ts";

const TARGET_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const WATCHED_TOOLS = new Set(["t3_thread_launch", "t3_thread_send"]);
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
};

export type McpProxyHandlerOptions = {
  request: Request;
  url: URL;
  config: CfConfig;
  fetchImpl: FetchLike;
  upstreamAccessToken: string | undefined;
  onUpstreamReauth: (status: 401 | 403) => void | Promise<void>;
  onAutoRegister: (registration: McpProxyRegistration) => void | Promise<void>;
  extraTargets?: readonly string[];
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

export async function handleMcpProxy(options: McpProxyHandlerOptions): Promise<Response> {
  const route = parseMcpProxyPath(options.url.pathname);
  if (!route) return json({ error: "not found" }, 404);
  const presented = bearerToken(options.request);
  if (!(await bearerMatches(presented, options.config.mcpProxySecret))) {
    return json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
  }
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
  if (method === "POST") {
    bodyText = await options.request.text();
    const denied = deniedPolicyResponse(bodyText, options.config.mcpProxyDenyTools);
    if (denied) return denied;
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
  const filterTools = options.config.mcpProxyDenyTools.length > 0 && rpc?.method === "tools/list";
  const type = mediaType(upstream.headers.get("content-type"));
  if (filterTools && type === "text/event-stream") {
    const text = await upstream.text();
    const output = filterDeniedToolsSse(text, options.config.mcpProxyDenyTools);
    return new Response(output, {
      status: upstream.status,
      headers: safeResponseHeaders(upstream.headers, { decoded: true, rewritten: output !== text }),
    });
  }
  if (watched && type === "text/event-stream" && upstream.body) {
    return streamRegistration(upstream, rpc, route.target, options);
  }

  if (type === "application/json") {
    const text = await upstream.text();
    let output = text;
    if (filterTools) {
      output = filterDeniedTools(text, options.config.mcpProxyDenyTools) ?? text;
    }
    if (watched && rpc) await registerJson(output, rpc, route.target, options);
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
): Response {
  const body = upstream.body;
  if (!body || !rpc) {
    return new Response(body, { status: upstream.status, headers: safeResponseHeaders(upstream.headers) });
  }
  const [toClient, toInspect] = body.tee();
  const task = consumeSse(toInspect, async (data) => {
    return registerJson(data, rpc, target, options);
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
    await options.onAutoRegister({ ...extracted, webhookTarget: target });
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

function filterDeniedTools(text: string, deny: readonly string[]): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  const result = record ? asRecord(record.result) : undefined;
  if (!record || !result || !Array.isArray(result.tools)) return undefined;
  const blocked = new Set(deny);
  result.tools = result.tools.filter((tool) => {
    const name = asRecord(tool)?.name;
    return typeof name !== "string" || !blocked.has(name);
  });
  return JSON.stringify(record);
}

function filterDeniedToolsSse(raw: string, deny: readonly string[]): string {
  const parts = raw.split(/(\r?\n\r?\n)/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const block = parts[i] ?? "";
    const sep = parts[i + 1] ?? "";
    const data = sseData(block);
    const filtered = data ? filterDeniedTools(data, deny) : undefined;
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
