import { createServer } from "node:http";

import { parseThreadList, parseThreadRead } from "../src/domain.ts";
import {
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  THREAD_LIST_TOOL,
  THREAD_READ_TOOL,
  parseEventList,
  parsePollPage,
  pollParams,
  selectPollTypes,
  threadListArguments,
  type PollRequest,
  type PollSelection,
} from "../src/protocol.ts";
import {
  ReauthRequiredError,
  StaleCursorError,
  TransientError,
  isStaleCursorMessage,
  type EventsSession,
  type ThreadListResult,
  type ThreadReadResult,
} from "../src/session.ts";

export type RpcCall = {
  method: string;
  params: Record<string, unknown>;
  mcpName: string | null;
};

export type RpcResult = {
  status?: number;
  result?: unknown;
  error?: { code: number; message: string };
};

export async function listenRpc(
  handle: (call: RpcCall) => RpcResult | Promise<RpcResult>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body: { method?: unknown; params?: unknown };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        method?: unknown;
        params?: unknown;
      };
    } catch {
      response.writeHead(400);
      response.end('{"jsonrpc":"2.0","id":1,"error":{"code":-32700,"message":"parse error"}}');
      return;
    }
    const header = request.headers["mcp-name"];
    const outcome = await handle({
      method: typeof body.method === "string" ? body.method : "",
      params:
        body.params !== null && typeof body.params === "object" && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : {},
      mcpName: typeof header === "string" ? header : null,
    });
    const status = outcome.status ?? 200;
    const payload =
      outcome.error !== undefined
        ? { jsonrpc: "2.0", id: 1, error: outcome.error }
        : { jsonrpc: "2.0", id: 1, result: outcome.result ?? {} };
    const encoded = JSON.stringify(payload);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(encoded),
    });
    response.end(encoded);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("rpc mock has no port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export class JsonRpcEventsSession implements EventsSession {
  private readonly endpoint: string;

  constructor(endpoint: string) {
    this.endpoint = endpoint;
  }

  async assertReady(): Promise<PollSelection> {
    const result = await this.rpc(EVENTS_LIST_METHOD, {});
    return selectPollTypes(parseEventList(result).events);
  }

  async poll(request: PollRequest) {
    const result = await this.rpc(EVENTS_POLL_METHOD, pollParams(request), request.name);
    return parsePollPage(result);
  }

  async readThread(input: { environmentId: string; threadId: string }): Promise<ThreadReadResult> {
    try {
      const listed = (await this.rpc("tools/list", {})) as { tools?: Array<{ name?: string }> };
      const present = listed.tools?.some((tool) => tool.name === THREAD_READ_TOOL) === true;
      if (!present) return { available: false };
      const result = (await this.rpc("tools/call", {
        name: THREAD_READ_TOOL,
        arguments: {
          environmentId: input.environmentId,
          threadId: input.threadId,
        },
      })) as { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> };
      const payload =
        result.structuredContent ??
        jsonOrUndefined(result.content?.find((block) => block.type === "text")?.text);
      const view = parseThreadRead(payload);
      if (!view) return { available: false };
      return { available: true, view };
    } catch (error) {
      if (error instanceof ReauthRequiredError) throw error;
      return { available: false };
    }
  }

  async listThreads(input: {
    environmentId: string;
    projectIds: readonly string[];
  }): Promise<ThreadListResult> {
    try {
      const listed = (await this.rpc("tools/list", {})) as {
        tools?: Array<{ name?: string; inputSchema?: unknown }>;
      };
      const tool = listed.tools?.find((item) => item.name === THREAD_LIST_TOOL);
      if (!tool) return { available: false };
      const result = (await this.rpc("tools/call", {
        name: THREAD_LIST_TOOL,
        arguments: threadListArguments(tool.inputSchema, input),
      })) as { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> };
      const payload =
        result.structuredContent ??
        jsonOrUndefined(result.content?.find((block) => block.type === "text")?.text);
      return { available: true, threads: parseThreadList(payload, input.environmentId) };
    } catch (error) {
      if (error instanceof ReauthRequiredError) throw error;
      return { available: false };
    }
  }

  async close(): Promise<void> {}

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    mcpName?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (mcpName) headers["Mcp-Name"] = mcpName;
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new ReauthRequiredError(response.status);
    }
    const payload = (await response.json()) as {
      result?: unknown;
      error?: { message?: string };
    };
    if (payload.error) {
      const message = payload.error.message ?? "json-rpc error";
      if (isStaleCursorMessage(message)) throw new StaleCursorError();
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        throw new TransientError(message);
      }
      throw new Error(message);
    }
    return payload.result;
  }
}

function jsonOrUndefined(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
