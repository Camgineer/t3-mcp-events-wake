import {
  PR_WATCH_WAKE,
  REQUIRED_EVENT_TYPES,
  type PollEventType,
  type PollPage,
} from "./domain.ts";

export const EVENTS_LIST_METHOD = "events/list";
export const EVENTS_POLL_METHOD = "events/poll";
export const THREAD_READ_TOOL = "t3_thread_read";
export const THREAD_LIST_TOOL = "t3_thread_list";

export type PollArguments = {
  projectIds?: string[];
  threadIds?: string[];
  workflowRunIds?: string[];
  includeSubagentChildren?: boolean;
};

export type PollRequest = {
  name: PollEventType;
  arguments: PollArguments;
  cursor: string | null;
  maxEvents?: number;
  maxAgeMs?: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function pollParams(request: PollRequest): Record<string, unknown> {
  const argumentsObject: Record<string, unknown> = {};
  if (request.arguments.projectIds && request.arguments.projectIds.length > 0) {
    argumentsObject.projectIds = request.arguments.projectIds;
  }
  if (request.arguments.threadIds && request.arguments.threadIds.length > 0) {
    argumentsObject.threadIds = request.arguments.threadIds;
  }
  if (request.arguments.workflowRunIds && request.arguments.workflowRunIds.length > 0) {
    argumentsObject.workflowRunIds = request.arguments.workflowRunIds;
  }
  if (request.arguments.includeSubagentChildren === true) {
    argumentsObject.includeSubagentChildren = true;
  }
  const params: Record<string, unknown> = {
    name: request.name,
    arguments: argumentsObject,
    cursor: request.cursor,
  };
  if (request.maxEvents !== undefined) params.maxEvents = request.maxEvents;
  if (request.maxAgeMs !== undefined) params.maxAgeMs = request.maxAgeMs;
  return params;
}

export function parsePollPage(raw: unknown): PollPage {
  const record = asRecord(raw);
  if (!record) throw new Error("events/poll returned a non-object result");
  const eventsRaw = Array.isArray(record.events) ? record.events : [];
  const events = [];
  for (const entry of eventsRaw) {
    const event = asRecord(entry);
    if (!event || typeof event.eventId !== "string") continue;
    events.push({
      eventId: event.eventId,
      timestamp: typeof event.timestamp === "string" ? event.timestamp : "",
      data: event.data,
    });
  }
  const cursor = record.cursor;
  const next = record.nextPollMs;
  return {
    events,
    cursor: typeof cursor === "string" ? cursor : null,
    hasMore: record.hasMore === true,
    truncated: record.truncated === true,
    nextPollMs: typeof next === "number" && Number.isFinite(next) ? next : null,
  };
}

export type ListedEventType = {
  name: string;
  delivery: string[];
};

export function parseEventList(raw: unknown): { events: ListedEventType[]; nextCursor: string | null } {
  const record = asRecord(raw);
  if (!record) throw new Error("events/list returned a non-object result");
  const eventsRaw = Array.isArray(record.events) ? record.events : [];
  const events: ListedEventType[] = [];
  for (const entry of eventsRaw) {
    const event = asRecord(entry);
    if (!event || typeof event.name !== "string" || event.name.length === 0) continue;
    const name = event.name;
    const delivery = Array.isArray(event.delivery)
      ? event.delivery.filter((item): item is string => typeof item === "string")
      : [];
    events.push({ name, delivery });
  }
  const nextCursor = record.nextCursor;
  return {
    events,
    nextCursor: typeof nextCursor === "string" ? nextCursor : null,
  };
}

export type PollSelection = {
  pollTypes: PollEventType[];
  watch: "absent" | "not_pollable" | "polling";
  unknownNames: string[];
};

function isPollable(delivery: readonly string[]): boolean {
  return delivery.length === 0 || delivery.includes("poll");
}

export function selectPollTypes(listed: readonly ListedEventType[]): PollSelection {
  const missing: string[] = [];
  const pollTypes: PollEventType[] = [];
  for (const required of REQUIRED_EVENT_TYPES) {
    const found = listed.find((event) => event.name === required);
    if (!found) {
      missing.push(required);
      continue;
    }
    if (!isPollable(found.delivery)) {
      missing.push(`${required} (poll delivery is not advertised)`);
      continue;
    }
    pollTypes.push(required);
  }
  if (missing.length > 0) {
    throw new Error(
      `events/list is missing watched types: ${missing.join(", ")}. Refusing to poll.`,
    );
  }
  const watchEntry = listed.find((event) => event.name === PR_WATCH_WAKE);
  let watch: PollSelection["watch"] = "absent";
  if (watchEntry) {
    if (isPollable(watchEntry.delivery)) {
      watch = "polling";
      pollTypes.push(PR_WATCH_WAKE);
    } else {
      watch = "not_pollable";
    }
  }
  const known = new Set<string>([...REQUIRED_EVENT_TYPES, PR_WATCH_WAKE]);
  const unknownNames: string[] = [];
  const seen = new Set<string>();
  for (const event of listed) {
    if (known.has(event.name) || seen.has(event.name)) continue;
    seen.add(event.name);
    unknownNames.push(event.name);
  }
  return { pollTypes, watch, unknownNames };
}

export function threadListArguments(
  schema: unknown,
  input: { environmentId: string; projectIds: readonly string[] },
): Record<string, unknown> {
  const record = asRecord(schema);
  const properties = record ? asRecord(record.properties) : undefined;
  if (!properties) return {};
  const names = new Set(Object.keys(properties));
  const args: Record<string, unknown> = {};
  if (names.has("environmentId") && input.environmentId) args.environmentId = input.environmentId;
  if (names.has("projectIds") && input.projectIds.length > 0) args.projectIds = [...input.projectIds];
  if (names.has("projectId") && input.projectIds.length === 1) {
    const projectId = input.projectIds[0];
    if (projectId) args.projectId = projectId;
  }
  if (names.has("allProjects") && input.projectIds.length === 0) args.allProjects = true;
  if (names.has("settled")) args.settled = false;
  return args;
}

export function extensionAdvertised(extensions: unknown): boolean {
  const record = asRecord(extensions);
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, "io.modelcontextprotocol/events");
}

