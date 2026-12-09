import type { Clock } from "./clock.ts";
import type { DaemonPingBody, ReauthAlertBody, SyncFailingBody, WebhookBody } from "./domain.ts";
import type { Logger } from "./redact.ts";
import { openRequestSignal } from "./request-signal.ts";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 15_000;
const RETRY_AFTER_CAP_MS = 30_000;
const OUTBOX_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000] as const;

export type PostWakeBody = WebhookBody | ReauthAlertBody | SyncFailingBody | DaemonPingBody;

export type PostWakeResult =
  | { outcome: "accepted" }
  | { outcome: "failed"; retryable: boolean; retryAfterMs?: number; error: string };

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(Math.round(seconds * 1000), RETRY_AFTER_CAP_MS);
}

export function outboxDelayMs(previousAttempts: number, hintedMs?: number): number {
  const index = Math.min(Math.max(0, previousAttempts), OUTBOX_BACKOFF_MS.length - 1);
  const base = OUTBOX_BACKOFF_MS[index] ?? OUTBOX_BACKOFF_MS[OUTBOX_BACKOFF_MS.length - 1] ?? 600_000;
  if (hintedMs === undefined) return base;
  return Math.max(base, hintedMs);
}

export function isWebhookRedirect(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);
}

export async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body was already consumed or already cancelled.
  }
}

export async function postWake(input: {
  url: string;
  secret: string;
  body: PostWakeBody;
  fetchImpl: FetchLike;
  clock: Clock;
  log: Logger;
  dedupKey?: string;
  retryDelayMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PostWakeResult> {
  const payload = JSON.stringify(input.body);
  const timeoutMs = input.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${input.secret}`,
  };
  if (input.dedupKey !== undefined && input.dedupKey.length > 0) {
    headers["Idempotency-Key"] = input.dedupKey;
  }
  let last: PostWakeResult = { outcome: "failed", retryable: true, error: "network error" };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const opened = openRequestSignal(timeoutMs, input.signal);
    let pauseMs: number | undefined;
    try {
      const response = await input.fetchImpl(input.url, {
        method: "POST",
        headers,
        body: payload,
        redirect: "manual",
        signal: opened.signal,
      });
      try {
        if (isWebhookRedirect(response)) {
          last = { outcome: "failed", retryable: false, error: `redirect ${response.status}` };
          return last;
        }
        if (response.status >= 200 && response.status < 300) {
          input.log.log(`webhook accepted status=${response.status}`);
          return { outcome: "accepted" };
        }
        input.log.log(`webhook status=${response.status} attempt=${attempt}`);
        const hinted = retryAfterMs(response);
        const canRetry = retryableStatus(response.status);
        last = {
          outcome: "failed",
          retryable: canRetry,
          ...(hinted !== undefined ? { retryAfterMs: hinted } : {}),
          error: `http ${response.status}`,
        };
        if (!canRetry || attempt === 2) return last;
        pauseMs = hinted ?? input.retryDelayMs ?? 200;
      } finally {
        await discardResponseBody(response);
      }
    } catch (error) {
      if (input.signal?.aborted) throw error;
      input.log.log(`webhook network error attempt=${attempt}`);
      last = { outcome: "failed", retryable: true, error: "network error" };
      if (attempt === 2) return last;
      pauseMs = input.retryDelayMs ?? 200;
    } finally {
      opened.close();
    }
    if (pauseMs !== undefined) await input.clock.sleep(pauseMs, input.signal);
  }
  return last;
}
