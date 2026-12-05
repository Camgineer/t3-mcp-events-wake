import { createServer } from "node:http";

import {
  Client,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type FetchLike,
} from "@modelcontextprotocol/client";

import type { Config } from "./config.ts";
import { EVENTS_EXTENSION, PROTOCOL_REVISION, parseThreadList, parseThreadRead } from "./domain.ts";
import { assertCallbackState, FileOAuthClientProvider } from "./oauth-file.ts";
import {
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  THREAD_LIST_TOOL,
  THREAD_READ_TOOL,
  extensionAdvertised,
  parseEventList,
  parsePollPage,
  pollParams,
  selectPollTypes,
  threadListArguments,
  type ListedEventType,
  type PollRequest,
  type PollSelection,
} from "./protocol.ts";
import type { Logger } from "./redact.ts";
import { mergeSignals, openRequestSignal } from "./request-signal.ts";
import {
  ReauthRequiredError,
  StaleCursorError,
  TransientError,
  isStaleCursorMessage,
  type EventsSession,
  type ThreadListResult,
  type ThreadReadResult,
} from "./session.ts";

function asRpcClient(client: Client): RpcClient {
  return client as unknown as RpcClient;
}

const looseResult = {
  "~standard": {
    version: 1 as const,
    vendor: "t3-mcp-events-wake",
    validate: (value: unknown) => ({ value }),
  },
};

type RpcClient = {
  request(
    request: { method: string; params?: Record<string, unknown> },
    schema: typeof looseResult,
  ): Promise<unknown>;
  listTools(): Promise<{ tools?: Array<{ name?: string; inputSchema?: unknown }> }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{ structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> }>;
  getProtocolEra?(): string | undefined;
  getDiscoverResult?(): { capabilities?: { extensions?: unknown } } | undefined;
  getServerCapabilities?(): { extensions?: unknown } | undefined;
  close(): Promise<void>;
};

function isTimeoutOrAbort(error: unknown, depth = 0): boolean {
  if (depth > 2 || error === null || typeof error !== "object") return false;
  if ("name" in error && (error.name === "TimeoutError" || error.name === "AbortError")) return true;
  if ("cause" in error) return isTimeoutOrAbort(error.cause, depth + 1);
  return false;
}

export function withRequestTimeout(base: FetchLike, timeoutMs: number, stop?: AbortSignal): FetchLike {
  return async (input, init) => {
    const opened = openRequestSignal(timeoutMs, mergeSignals(init?.signal, stop));
    try {
      return await base(input, { ...init, signal: opened.signal });
    } finally {
      opened.close();
    }
  };
}

export function withEventNameHeader(base: FetchLike): FetchLike {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    if (rawBody && !headers.has("mcp-name") && !headers.has("Mcp-Name")) {
      try {
        const message = JSON.parse(rawBody) as { method?: unknown; params?: { name?: unknown } };
        if (
          (message.method === EVENTS_POLL_METHOD || message.method === "events/stream") &&
          typeof message.params?.name === "string"
        ) {
          headers.set("Mcp-Name", message.params.name);
        }
      } catch {
        return base(input, init);
      }
    }
    return base(input, { ...init, headers });
  };
}

function extensionsOf(client: RpcClient): unknown {
  return (
    client.getDiscoverResult?.()?.capabilities?.extensions ??
    client.getServerCapabilities?.()?.extensions
  );
}

export type ReadinessReport = {
  listed: ListedEventType[];
  selection: PollSelection;
};

async function collectListedEvents(client: RpcClient): Promise<ListedEventType[]> {
  const listed: ListedEventType[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const result = await client.request(
      {
        method: EVENTS_LIST_METHOD,
        params: cursor ? { cursor } : {},
      },
      looseResult,
    );
    const parsed = parseEventList(result);
    listed.push(...parsed.events);
    if (!parsed.nextCursor) break;
    cursor = parsed.nextCursor;
  }
  return listed;
}

export async function loadReadiness(client: RpcClient): Promise<ReadinessReport> {
  const era = client.getProtocolEra?.();
  if (era !== undefined && era !== "modern") {
    throw new Error(
      `Server protocol revision is older than ${PROTOCOL_REVISION}. Events requires that revision.`,
    );
  }
  if (!extensionAdvertised(extensionsOf(client))) {
    throw new Error(
      `Server does not advertise ${EVENTS_EXTENSION}. The server is too old or the extension is missing.`,
    );
  }
  const listed = await collectListedEvents(client);
  return { listed, selection: selectPollTypes(listed) };
}

export async function assertEventsReady(client: RpcClient): Promise<PollSelection> {
  return (await loadReadiness(client)).selection;
}

function toolPayload(result: {
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
}): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find((block) => block.type === "text")?.text;
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function httpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object" || !("status" in error)) return undefined;
  return typeof error.status === "number" ? error.status : undefined;
}

function jsonRpcCode(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as { code?: unknown; error?: { code?: unknown } };
  if (typeof record.code === "number") return record.code;
  if (record.error && typeof record.error.code === "number") return record.error.code;
  return undefined;
}

function hasSessionTransportLanguage(message: string): boolean {
  return /session(?:\s+id)?\s+(?:has\s+)?(?:expired|not found|invalid|missing|terminated|unknown)|mcp-session|session id|transport\s+(?:closed|error|failed)/i.test(
    message,
  );
}

export function isMcpSessionTransportError(error: unknown): boolean {
  const status = httpStatus(error);
  // Streamable HTTP uses 404 when the MCP session has expired or is unknown.
  if (status === 404) return true;
  const message = error instanceof Error ? error.message : "";
  if (status === 400 && hasSessionTransportLanguage(message)) return true;
  const code = jsonRpcCode(error);
  if (code !== undefined && code <= -32000 && code >= -32099 && /session|transport/i.test(message)) return true;
  return false;
}

export function mapSdkError(error: unknown): Error {
  if (error instanceof ReauthRequiredError) return error;
  if (error instanceof TransientError) return error;
  if (error instanceof StaleCursorError) return error;
  const status = httpStatus(error);
  if (status === 401 || status === 403) return new ReauthRequiredError(status);
  if (UnauthorizedError.isInstance(error)) return new ReauthRequiredError(401);
  if (isMcpSessionTransportError(error)) return new TransientError("mcp session transport failure");
  if (SdkHttpError.isInstance(error)) {
    if (error.status >= 500 || error.status === 408 || error.status === 429) {
      return new TransientError("mcp http transient failure");
    }
  }
  if (error instanceof Error && isStaleCursorMessage(error.message)) return new StaleCursorError();
  if (isTimeoutOrAbort(error)) return new TransientError("mcp request timed out");
  if (error instanceof Error && /timeout|ECONNRESET|EAI_AGAIN|fetch failed/i.test(error.message)) {
    return new TransientError("mcp network failure");
  }
  return error instanceof Error ? error : new Error("mcp request failed");
}

export class SdkEventsSession implements EventsSession {
  private readonly client: RpcClient;
  private toolsCache: { tools?: Array<{ name?: string; inputSchema?: unknown }> } | undefined;

  constructor(client: RpcClient) {
    this.client = client;
  }

  private async tools(): Promise<{ tools?: Array<{ name?: string; inputSchema?: unknown }> }> {
    if (!this.toolsCache) this.toolsCache = await this.client.listTools();
    return this.toolsCache;
  }

  async readinessReport(): Promise<ReadinessReport> {
    try {
      return await loadReadiness(this.client);
    } catch (error) {
      throw mapSdkError(error);
    }
  }

  async assertReady(): Promise<PollSelection> {
    return (await this.readinessReport()).selection;
  }

  async poll(request: PollRequest) {
    try {
      const result = await this.client.request(
        { method: EVENTS_POLL_METHOD, params: pollParams(request) },
        looseResult,
      );
      return parsePollPage(result);
    } catch (error) {
      throw mapSdkError(error);
    }
  }

  async readThread(input: { environmentId: string; threadId: string }): Promise<ThreadReadResult> {
    try {
      const listed = await this.tools();
      const present = listed.tools?.some((tool) => tool.name === THREAD_READ_TOOL) === true;
      if (!present) return { available: false };
      const result = await this.client.callTool({
        name: THREAD_READ_TOOL,
        arguments: {
          environmentId: input.environmentId,
          threadId: input.threadId,
        },
      });
      const view = parseThreadRead(toolPayload(result));
      if (!view) return { available: false };
      return { available: true, view };
    } catch (error) {
      const mapped = mapSdkError(error);
      if (
        mapped instanceof ReauthRequiredError ||
        mapped instanceof TransientError ||
        mapped instanceof StaleCursorError
      ) {
        throw mapped;
      }
      return { available: false };
    }
  }

  async listThreads(input: {
    environmentId: string;
    projectIds: readonly string[];
  }): Promise<ThreadListResult> {
    try {
      const listed = await this.tools();
      const tool = listed.tools?.find((item) => item.name === THREAD_LIST_TOOL);
      if (!tool) return { available: false };
      const result = await this.client.callTool({
        name: THREAD_LIST_TOOL,
        arguments: threadListArguments(tool.inputSchema, input),
      });
      return {
        available: true,
        threads: parseThreadList(toolPayload(result), input.environmentId),
      };
    } catch (error) {
      const mapped = mapSdkError(error);
      if (mapped instanceof ReauthRequiredError) throw mapped;
      return { available: false };
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

function clientOptions() {
  return {
    versionNegotiation: { mode: { pin: PROTOCOL_REVISION } },
  } as const;
}

export function createMcpClient(): Client {
  return new Client({ name: "t3-mcp-events-wake", version: "0.9.2" }, clientOptions());
}

function createProvider(config: Config, onRedirect: (url: URL) => void): FileOAuthClientProvider {
  return new FileOAuthClientProvider(
    config.oauthTokenPath,
    {
      client_name: "t3-mcp-events-wake",
      redirect_uris: [config.oauthRedirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    onRedirect,
  );
}

function transportFor(
  config: Config,
  provider: FileOAuthClientProvider,
  signal?: AbortSignal,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(config.t3McpUrl), {
    authProvider: provider,
    fetch: withRequestTimeout(withEventNameHeader(globalThis.fetch), config.mcpRequestTimeoutMs, signal),
    onInsufficientScope: "throw",
  });
}

export function createTransport(config: Config, onRedirect: (url: URL) => void): StreamableHTTPClientTransport {
  return transportFor(config, createProvider(config, onRedirect));
}

export async function waitForCallback(
  port: number,
  timeoutMs: number,
  expectedState: () => string | undefined,
): Promise<{ done: Promise<URLSearchParams>; close: () => void; port: number }> {
  let resolveDone: (params: URLSearchParams) => void = () => undefined;
  let rejectDone: (error: Error) => void = () => undefined;
  const done = new Promise<URLSearchParams>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    let expected: string | undefined;
    try {
      expected = expectedState();
    } catch {
      expected = undefined;
    }
    try {
      assertCallbackState(url.searchParams, expected);
    } catch {
      response.statusCode = 400;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end("<!doctype html><title>Sign-in</title><p>The sign-in request was rejected.</p>");
      return;
    }
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    response.statusCode = 200;
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end("<!doctype html><title>Signed in</title><p>Signed in. You can close this tab.</p>");
    server.close();
    resolveDone(url.searchParams);
  });
  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    server.close();
    rejectDone(new Error("authorization timed out before the browser callback"));
  }, timeoutMs);
  const close = () => {
    clearTimeout(timer);
    server.closeAllConnections?.();
    server.close();
  };
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const bound = address !== null && typeof address !== "string" ? address.port : port;
  return { done, close, port: bound };
}

async function connectDirect(config: Config, signal?: AbortSignal): Promise<SdkEventsSession> {
  const provider = createProvider(config, () => undefined);
  const client = createMcpClient();
  const transport = transportFor(config, provider, signal);
  try {
    await client.connect(transport);
    return new SdkEventsSession(asRpcClient(client));
  } catch (error) {
    await transport.close().catch(() => undefined);
    await client.close().catch(() => undefined);
    if (UnauthorizedError.isInstance(error)) throw new ReauthRequiredError(401);
    throw mapSdkError(error);
  }
}

export async function connectInteractive(
  config: Config,
  log: Logger,
  onRedirect: (authorizationUrl: URL) => void,
  options?: { interactive?: boolean; signal?: AbortSignal },
): Promise<SdkEventsSession> {
  if (options?.interactive === false) return connectDirect(config, options.signal);
  let active: FileOAuthClientProvider | undefined;
  const callback = await waitForCallback(config.oauthCallbackPort, config.oauthTimeoutMs, () =>
    active?.currentState(),
  );
  let printed = false;
  const open = (redirect: (url: URL) => void) => {
    const provider = createProvider(config, redirect);
    const client = createMcpClient();
    const transport = transportFor(config, provider, options?.signal);
    return { client, transport, provider };
  };
  const first = open((url) => {
    printed = true;
    onRedirect(url);
  });
  active = first.provider;
  try {
    await first.client.connect(first.transport);
    callback.close();
    return new SdkEventsSession(asRpcClient(first.client));
  } catch (error) {
    if (!UnauthorizedError.isInstance(error)) {
      callback.close();
      await first.transport.close().catch(() => undefined);
      await first.client.close().catch(() => undefined);
      throw mapSdkError(error);
    }
    if (!printed) log.log("re-authorization is required");
    try {
      const params = await callback.done;
      assertCallbackState(params, active.currentState());
      await first.transport.finishAuth(params);
      await first.transport.close().catch(() => undefined);
      await first.client.close().catch(() => undefined);
      const second = open(() => undefined);
      await second.client.connect(second.transport);
      return new SdkEventsSession(asRpcClient(second.client));
    } catch (again) {
      callback.close();
      throw mapSdkError(again);
    }
  }
}
