import type { Clock } from "./clock.ts";
import type { WebhookBody } from "./domain.ts";
import type { Logger } from "./redact.ts";
import { openRequestSignal } from "./request-signal.ts";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 15_000;

function retryable(status: number): boolean {
  return status >= 500 && status <= 599;
}

export async function postWake(input: {
  url: string;
  secret: string;
  body: WebhookBody;
  fetchImpl: FetchLike;
  clock: Clock;
  log: Logger;
  retryDelayMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<"accepted" | "failed"> {
  const payload = JSON.stringify(input.body);
  const timeoutMs = input.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  let attempt = 0;
  while (attempt < 2) {
    attempt += 1;
    const opened = openRequestSignal(timeoutMs, input.signal);
    try {
      const response = await input.fetchImpl(input.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${input.secret}`,
        },
        body: payload,
        signal: opened.signal,
      });
      if (response.status === 200) {
        input.log.log(`webhook accepted status=${response.status}`);
        return "accepted";
      }
      input.log.log(`webhook status=${response.status} attempt=${attempt}`);
      if (!retryable(response.status) || attempt === 2) return "failed";
    } catch (error) {
      if (input.signal?.aborted) throw error;
      input.log.log(`webhook network error attempt=${attempt}`);
      if (attempt === 2) return "failed";
    } finally {
      opened.close();
    }
    await input.clock.sleep(input.retryDelayMs ?? 200, input.signal);
  }
  return "failed";
}
