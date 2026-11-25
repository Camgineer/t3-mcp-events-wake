import type { Clock } from "./clock.ts";
import type { WebhookBody } from "./domain.ts";
import type { Logger } from "./redact.ts";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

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
}): Promise<"accepted" | "failed"> {
  const payload = JSON.stringify(input.body);
  let attempt = 0;
  while (attempt < 2) {
    attempt += 1;
    try {
      const response = await input.fetchImpl(input.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${input.secret}`,
        },
        body: payload,
      });
      if (response.status === 200) {
        input.log.log(`webhook accepted status=${response.status}`);
        return "accepted";
      }
      input.log.log(`webhook status=${response.status} attempt=${attempt}`);
      if (!retryable(response.status) || attempt === 2) return "failed";
    } catch {
      input.log.log(`webhook network error attempt=${attempt}`);
      if (attempt === 2) return "failed";
    }
    await input.clock.sleep(input.retryDelayMs ?? 200);
  }
  return "failed";
}
