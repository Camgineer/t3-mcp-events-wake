import { PR_WATCH_WAKE, REQUIRED_EVENT_TYPES, type PollEvent, type PollEventType } from "./domain.ts";
import type { ListedEventType, PollArguments } from "./protocol.ts";

export const EVENTS_SUBSCRIBE_METHOD = "events/subscribe";
export const EVENTS_UNSUBSCRIBE_METHOD = "events/unsubscribe";
export const DEFAULT_SUBSCRIPTION_TTL_MS = 3_600_000;

export type SubscribeResult = {
  id: string;
  cursor: string | null;
  truncated: boolean;
  expiresAt: string | null;
};

export type WebhookSelection = {
  webhookTypes: PollEventType[];
  requiredReady: boolean;
  watch: "absent" | "not_webhook" | "webhook";
};

export type WebhookDelivery =
  | { kind: "verification"; challenge: string }
  | { kind: "event"; name: string; event: PollEvent }
  | { kind: "invalid" };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function argumentObject(args: PollArguments | undefined): Record<string, unknown> {
  const argumentsObject: Record<string, unknown> = {};
  if (!args) return argumentsObject;
  if (args.projectIds && args.projectIds.length > 0) argumentsObject.projectIds = args.projectIds;
  if (args.threadIds && args.threadIds.length > 0) argumentsObject.threadIds = args.threadIds;
  if (args.workflowRunIds && args.workflowRunIds.length > 0) argumentsObject.workflowRunIds = args.workflowRunIds;
  if (args.includeSubagentChildren === true) argumentsObject.includeSubagentChildren = true;
  return argumentsObject;
}

export function subscribeParams(input: {
  name: string;
  url: string;
  secret: string;
  cursor: string | null;
  ttlMs?: number;
  arguments?: PollArguments;
}): Record<string, unknown> {
  const params: Record<string, unknown> = {
    name: input.name,
    delivery: { mode: "webhook", url: input.url, secret: input.secret },
    cursor: input.cursor,
    arguments: argumentObject(input.arguments),
  };
  if (input.ttlMs !== undefined) params.ttlMs = input.ttlMs;
  return params;
}

export function unsubscribeParams(input: {
  name: string;
  url: string;
  secret: string;
  arguments?: PollArguments;
}): Record<string, unknown> {
  const params: Record<string, unknown> = {
    name: input.name,
    delivery: { mode: "webhook", url: input.url, secret: input.secret },
  };
  if (input.arguments) params.arguments = argumentObject(input.arguments);
  return params;
}

export function parseSubscribeResult(raw: unknown): SubscribeResult {
  const record = asRecord(raw);
  if (!record || typeof record.id !== "string" || record.id.length === 0) {
    throw new Error("events/subscribe returned a result without an id");
  }
  const cursor = record.cursor;
  const expires = record.expiresAt ?? record.refreshBefore;
  return {
    id: record.id,
    cursor: typeof cursor === "string" ? cursor : null,
    truncated: record.truncated === true,
    expiresAt: typeof expires === "string" ? expires : null,
  };
}

export function parseWebhookDelivery(raw: unknown): WebhookDelivery {
  const record = asRecord(raw);
  if (!record) return { kind: "invalid" };
  if (record.type === "verification" && typeof record.challenge === "string" && record.challenge.length > 0) {
    return { kind: "verification", challenge: record.challenge };
  }
  if (typeof record.eventId !== "string" || record.eventId.length === 0) return { kind: "invalid" };
  if (typeof record.name !== "string" || record.name.length === 0) return { kind: "invalid" };
  if (!Object.prototype.hasOwnProperty.call(record, "data") || record.data === undefined || record.data === null) {
    return { kind: "invalid" };
  }
  return {
    kind: "event",
    name: record.name,
    event: {
      eventId: record.eventId,
      timestamp: typeof record.timestamp === "string" ? record.timestamp : "",
      data: record.data,
    },
  };
}

function advertisesWebhook(delivery: readonly string[]): boolean {
  return delivery.includes("webhook");
}

export function selectWebhookTypes(listed: readonly ListedEventType[]): WebhookSelection {
  const webhookTypes: PollEventType[] = [];
  let requiredReady = true;
  for (const required of REQUIRED_EVENT_TYPES) {
    const found = listed.find((event) => event.name === required);
    if (!found || !advertisesWebhook(found.delivery)) {
      requiredReady = false;
      continue;
    }
    webhookTypes.push(required);
  }
  const watchEntry = listed.find((event) => event.name === PR_WATCH_WAKE);
  let watch: WebhookSelection["watch"] = "absent";
  if (watchEntry) {
    if (advertisesWebhook(watchEntry.delivery)) {
      watch = "webhook";
      webhookTypes.push(PR_WATCH_WAKE);
    } else {
      watch = "not_webhook";
    }
  }
  return { webhookTypes, requiredReady, watch };
}
