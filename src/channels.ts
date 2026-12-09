import type { Clock } from "./clock.ts";
import type { DaemonPingBody, ReauthAlertBody, SyncFailingBody, Wake } from "./domain.ts";
import type { Logger } from "./redact.ts";
import { openRequestSignal } from "./request-signal.ts";
import { discardResponseBody, isWebhookRedirect, postWake, type FetchLike } from "./webhook.ts";

export const RECEIVER_KINDS = ["bearer", "ntfy", "discord", "slack", "feishu", "telegram"] as const;

export type ReceiverKind = (typeof RECEIVER_KINDS)[number];

export type ChannelConfig = {
  kind: ReceiverKind;
  url: string;
  secret: string;
  chatId?: string;
};

export type DeliveryResult =
  | { outcome: "accepted" }
  | { outcome: "failed"; retryable: boolean; retryAfterMs?: number; error: string };

export type HumanWake = {
  title: string;
  text: string;
  link?: string;
  tag: string;
};

const RETRY_AFTER_CAP_MS = 30_000;

export function isReceiverKind(value: unknown): value is ReceiverKind {
  return typeof value === "string" && (RECEIVER_KINDS as readonly string[]).includes(value);
}

function filled(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function isChannelConfigured(channel: ChannelConfig): boolean {
  switch (channel.kind) {
    case "bearer":
      return filled(channel.url) && filled(channel.secret);
    case "ntfy":
    case "discord":
    case "slack":
    case "feishu":
      return filled(channel.url);
    case "telegram":
      return filled(channel.secret) && filled(channel.chatId);
    default: {
      const unreachable: never = channel.kind;
      return unreachable;
    }
  }
}

export function normalizeT3McpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.pathname === "/") parsed.pathname = "/mcp";
  return parsed.toString();
}

export function normalizeWebhookSecret(raw: string): string {
  return raw
    .trim()
    .replace(/^Authorization\s*:\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
}

export function normalizeNtfyUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return `https://ntfy.sh/${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return undefined;
  return parsed.toString();
}

function httpsLink(value: string | undefined): string | undefined {
  if (typeof value !== "string" || !value.startsWith("https://")) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function joinLines(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => typeof part === "string" && part.trim().length > 0).join("\n");
}

function cleanTitle(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
}

function routedTitle(body: Wake["body"]): string {
  const title = typeof body.title === "string" ? cleanTitle(body.title) : "";
  return title.length > 0 ? title : "Thread";
}

export function formatHumanWake(body: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody): HumanWake {
  switch (body.eventType) {
    case "daemon.ping":
      return {
        title: "Wake bridge ping",
        text: "Wake bridge ping. The receiver is connected.",
        tag: "ping",
      };
    case "daemon.sync_failing":
      return {
        title: "Wake relay sync failing",
        text: joinLines([
          `Wake relay sync failed ${body.consecutiveFailures} times in a row. Wakes may be missed.`,
          body.hint,
        ]),
        tag: "warning",
      };
    case "daemon.reauth_required": {
      const link = httpsLink(body.reauthUrl);
      return {
        title: "Sign in to T3 again",
        text: joinLines([`Sign in to T3 again (HTTP ${body.httpStatus}).`, body.hint, link]),
        tag: "warning",
        ...(link ? { link } : {}),
      };
    }
    case "thread.run_settled": {
      const title = routedTitle(body);
      const link = httpsLink(body.link);
      const heading = body.outcome === "completed" ? "Coding round finished" : "Coding round ended";
      return {
        title: cleanTitle(`${heading}: ${title}`),
        text: joinLines([heading, title, `Notice: ${body.notice.class}`, `Outcome: ${body.outcome}`, link]),
        tag: body.outcome === "completed" ? "white_check_mark" : "warning",
        ...(link ? { link } : {}),
      };
    }
    case "thread.needs_input": {
      const title = routedTitle(body);
      const link = httpsLink(body.link);
      const heading = body.notice.class === "approval_reminder" ? "Approval needed" : "Input needed";
      return {
        title: cleanTitle(`${heading}: ${title}`),
        text: joinLines([heading, title, `Notice: ${body.notice.class}`, link]),
        tag: "speech_balloon",
        ...(link ? { link } : {}),
      };
    }
    case "pr.watch_wake": {
      const title = routedTitle(body);
      const link = httpsLink(body.link);
      const summary = body.summary.trim();
      return {
        title: cleanTitle(`Pull request watch: ${title}`),
        text: joinLines([
          "Pull request watch",
          title,
          `Notice: ${body.notice.class}`,
          `Outcome: ${body.watchOutcome}`,
          summary.length > 0 ? summary : undefined,
          link,
        ]),
        tag: body.watchOutcome === "failed" ? "x" : "eyes",
        ...(link ? { link } : {}),
      };
    }
    default: {
      const unreachable: never = body;
      return unreachable;
    }
  }
}

function asciiHeader(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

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

function channelRequest(
  channel: ChannelConfig,
  formatted: HumanWake,
): { url: string; headers: Record<string, string>; payload: string } {
  switch (channel.kind) {
    case "bearer":
      return { url: channel.url, headers: {}, payload: "" };
    case "ntfy": {
      const headers: Record<string, string> = {
        "content-type": "text/plain; charset=utf-8",
        Title: asciiHeader(formatted.title, "Wake"),
        Tags: asciiHeader(formatted.tag, "wake"),
      };
      if (channel.secret.length > 0) headers.authorization = `Bearer ${channel.secret}`;
      if (formatted.link && /^https:\/\/[\x21-\x7E]+$/.test(formatted.link)) headers.Click = formatted.link;
      return { url: channel.url, headers, payload: formatted.text };
    }
    case "discord":
      return {
        url: channel.url,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ content: formatted.text.slice(0, 1900) }),
      };
    case "slack":
      return {
        url: channel.url,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ text: formatted.text.slice(0, 3500) }),
      };
    case "feishu":
      return {
        url: channel.url,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ msg_type: "text", content: { text: formatted.text.slice(0, 3500) } }),
      };
    case "telegram":
      return {
        url: `https://api.telegram.org/bot${encodeURIComponent(channel.secret)}/sendMessage`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({
          chat_id: channel.chatId ?? "",
          text: formatted.text.slice(0, 3900),
          disable_web_page_preview: false,
        }),
      };
    default: {
      const unreachable: never = channel.kind;
      return unreachable;
    }
  }
}

async function postWithRetry(input: {
  url: string;
  headers: Record<string, string>;
  payload: string;
  fetchImpl: FetchLike;
  clock: Clock;
  log: Logger;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<DeliveryResult> {
  let last: DeliveryResult = { outcome: "failed", retryable: true, error: "network error" };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const opened = openRequestSignal(input.timeoutMs, input.signal);
    let pauseMs: number | undefined;
    try {
      const response = await input.fetchImpl(input.url, {
        method: "POST",
        headers: input.headers,
        body: input.payload,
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
        pauseMs = hinted ?? 200;
      } finally {
        await discardResponseBody(response);
      }
    } catch (error) {
      if (input.signal?.aborted) throw error;
      input.log.log(`webhook network error attempt=${attempt}`);
      last = { outcome: "failed", retryable: true, error: "network error" };
      if (attempt === 2) return last;
      pauseMs = 200;
    } finally {
      opened.close();
    }
    if (pauseMs !== undefined) await input.clock.sleep(pauseMs, input.signal);
  }
  return last;
}

export async function postChannelWake(input: {
  channel: ChannelConfig;
  body: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody;
  dedupKey: string;
  fetchImpl: FetchLike;
  clock: Clock;
  log: Logger;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<DeliveryResult> {
  if (input.channel.kind === "bearer") {
    return postWake({
      url: input.channel.url,
      secret: input.channel.secret,
      body: input.body,
      dedupKey: input.dedupKey,
      fetchImpl: input.fetchImpl,
      clock: input.clock,
      log: input.log,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
  }
  const request = channelRequest(input.channel, formatHumanWake(input.body));
  return postWithRetry({
    url: request.url,
    headers: request.headers,
    payload: request.payload,
    fetchImpl: input.fetchImpl,
    clock: input.clock,
    log: input.log,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });
}
