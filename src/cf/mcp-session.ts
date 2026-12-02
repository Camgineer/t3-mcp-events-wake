import {
  Client,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type FetchLike,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";

import type { CfConfig } from "./config.ts";
import { EVENTS_EXTENSION, PROTOCOL_REVISION, parseThreadList, parseThreadRead } from "../domain.ts";
import {
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  THREAD_LIST_TOOL,
  THREAD_READ_TOOL,
  extensionAdvertised,
  parseEventList,
  parsePollPage,
  pollParams,
  threadListArguments,
  type ListedEventType,
  type PollRequest,
} from "../protocol.ts";
import { ReauthRequiredError, StaleCursorError, isStaleCursorMessage } from "../session.ts";
import { EVENTS_SUBSCRIBE_METHOD, EVENTS_UNSUBSCRIBE_METHOD } from "../subscribe.ts";
import type { BridgeSession } from "./worker-core.ts";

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

function asRpcClient(client: Client): RpcClient {
  return client as unknown as RpcClient;
}

const NAMED_METHODS = new Set<string>([
  EVENTS_POLL_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  "events/stream",
]);

export function withEventNameHeader(base: FetchLike): FetchLike {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    if (rawBody && !headers.has("mcp-name") && !headers.has("Mcp-Name")) {
      try {
        const message = JSON.parse(rawBody) as { method?: unknown; params?: { name?: unknown } };
        if (typeof message.method === "string" && NAMED_METHODS.has(message.method) && typeof message.params?.name === "string") {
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
  return client.getDiscoverResult?.()?.capabilities?.extensions ?? client.getServerCapabilities?.()?.extensions;
}

function httpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object" || !("status" in error)) return undefined;
  return typeof error.status === "number" ? error.status : undefined;
}

function mapError(error: unknown): Error {
  if (error instanceof ReauthRequiredError) return error;
  const status = httpStatus(error);
  if (status === 401 || status === 403) return new ReauthRequiredError(status);
  if (UnauthorizedError.isInstance(error)) return new ReauthRequiredError(401);
  if (error instanceof Error && isStaleCursorMessage(error.message)) return new StaleCursorError();
  if (SdkHttpError.isInstance(error) && (error.status >= 500 || error.status === 408 || error.status === 429)) {
    return new Error("mcp http transient failure");
  }
  return error instanceof Error ? error : new Error("mcp request failed");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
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

class SdkBridgeSession implements BridgeSession {
  private toolsCache: { tools?: Array<{ name?: string; inputSchema?: unknown }> } | undefined;
  private readonly client: RpcClient;

  constructor(client: RpcClient) {
    this.client = client;
  }

  private async tools() {
    if (!this.toolsCache) this.toolsCache = await this.client.listTools();
    return this.toolsCache;
  }

  async listEvents(): Promise<ListedEventType[]> {
    const era = this.client.getProtocolEra?.();
    if (era !== undefined && era !== "modern") {
      throw new Error(`Server protocol revision is older than ${PROTOCOL_REVISION}. Events requires that revision.`);
    }
    if (!extensionAdvertised(extensionsOf(this.client))) {
      throw new Error(`Server does not advertise ${EVENTS_EXTENSION}. The server is too old or the extension is missing.`);
    }
    const listed: ListedEventType[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.client.request(
        { method: EVENTS_LIST_METHOD, params: cursor ? { cursor } : {} },
        looseResult,
      );
      const parsed = parseEventList(result);
      listed.push(...parsed.events);
      if (!parsed.nextCursor) break;
      cursor = parsed.nextCursor;
    }
    return listed;
  }

  async subscribe(params: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.client.request({ method: EVENTS_SUBSCRIBE_METHOD, params }, looseResult);
    } catch (error) {
      throw mapError(error);
    }
  }

  async poll(request: PollRequest) {
    try {
      const result = await this.client.request(
        { method: EVENTS_POLL_METHOD, params: pollParams(request) },
        looseResult,
      );
      return parsePollPage(result);
    } catch (error) {
      throw mapError(error);
    }
  }

  async readThread(input: { environmentId: string; threadId: string }) {
    try {
      const listed = await this.tools();
      if (listed.tools?.some((tool) => tool.name === THREAD_READ_TOOL) !== true) return { available: false as const };
      const result = await this.client.callTool({
        name: THREAD_READ_TOOL,
        arguments: { environmentId: input.environmentId, threadId: input.threadId },
      });
      const view = parseThreadRead(toolPayload(result));
      if (!view) return { available: false as const };
      return { available: true as const, view };
    } catch (error) {
      const mapped = mapError(error);
      if (mapped instanceof ReauthRequiredError) throw mapped;
      return { available: false as const };
    }
  }

  async readEnvironment(): Promise<{
    available: boolean;
    environmentId?: string;
    label?: string;
    serverVersion?: string;
  }> {
    try {
      const listed = await this.tools();
      if (listed.tools?.some((tool) => tool.name === "t3_environment_read") !== true) {
        return { available: false };
      }
      const result = await this.client.callTool({ name: "t3_environment_read", arguments: {} });
      const payload = asRecord(toolPayload(result));
      const environmentId = optionalString(payload?.environmentId);
      if (!environmentId) return { available: false };
      const label = optionalString(payload?.label);
      const serverVersion = optionalString(payload?.serverVersion);
      return {
        available: true,
        environmentId,
        ...(label ? { label } : {}),
        ...(serverVersion ? { serverVersion } : {}),
      };
    } catch (error) {
      if (error instanceof ReauthRequiredError || UnauthorizedError.isInstance(error)) throw error;
      const mapped = mapError(error);
      if (mapped instanceof ReauthRequiredError || UnauthorizedError.isInstance(mapped)) throw mapped;
      return { available: false };
    }
  }

  async listThreads(input: { environmentId: string; projectIds: readonly string[] }) {
    try {
      const listed = await this.tools();
      const tool = listed.tools?.find((item) => item.name === THREAD_LIST_TOOL);
      if (!tool) return { available: false as const };
      const result = await this.client.callTool({
        name: THREAD_LIST_TOOL,
        arguments: threadListArguments(tool.inputSchema, input),
      });
      return { available: true as const, threads: parseThreadList(toolPayload(result), input.environmentId) };
    } catch (error) {
      const mapped = mapError(error);
      if (mapped instanceof ReauthRequiredError) throw mapped;
      return { available: false as const };
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

function clientOptions() {
  return { versionNegotiation: { mode: { pin: PROTOCOL_REVISION } } } as const;
}

function transportFor(
  config: CfConfig,
  provider: OAuthClientProvider,
  fetchImpl: FetchLike,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(config.t3McpUrl), {
    authProvider: provider,
    fetch: withEventNameHeader(fetchImpl),
    onInsufficientScope: "throw",
  });
}

export async function openSdkSession(
  config: CfConfig,
  provider: OAuthClientProvider,
  fetchImpl: FetchLike,
): Promise<BridgeSession> {
  const client = new Client({ name: "t3-mcp-events-wake", version: "0.3.0" }, clientOptions());
  const transport = transportFor(config, provider, fetchImpl);
  try {
    await client.connect(transport);
    return new SdkBridgeSession(asRpcClient(client));
  } catch (error) {
    await transport.close().catch(() => undefined);
    await client.close().catch(() => undefined);
    throw mapError(error);
  }
}

export async function finishSdkAuth(
  config: CfConfig,
  provider: OAuthClientProvider,
  params: URLSearchParams,
  fetchImpl: FetchLike,
): Promise<void> {
  const transport = transportFor(config, provider, fetchImpl);
  try {
    await transport.finishAuth(params);
  } catch (error) {
    throw mapError(error);
  } finally {
    await transport.close().catch(() => undefined);
  }
}
