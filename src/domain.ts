export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const PROTOCOL_REVISION = "2026-07-28";

export const WATCHED_EVENT_TYPES = ["thread.run_settled", "thread.needs_input"] as const;
export type WatchedEventType = (typeof WATCHED_EVENT_TYPES)[number];

export const OUTCOMES = ["completed", "failed", "interrupted", "cancelled"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const INPUT_KINDS = ["user_input", "approval"] as const;
export type InputKind = (typeof INPUT_KINDS)[number];

export const TERMINAL_RUN_STATUSES = new Set<string>(OUTCOMES);

export type WakeSource = "events" | "snapshot";

export type WebhookBody = {
  schemaVersion: 1;
  source: WakeSource;
  eventType: WatchedEventType;
  eventId: string | null;
  occurredAt: string;
  environmentId: string;
  projectId: string | null;
  threadId: string;
  runId: string | null;
  requestId: string | null;
  outcome: Outcome | null;
  kind: InputKind | null;
  untrusted: true;
};

export type Wake = {
  dedupKey: string;
  body: WebhookBody;
};

export type Registration = {
  environmentId: string;
  threadId: string;
  runId: string | null;
  projectId: string | null;
  title: string | null;
  link: string | null;
  registeredAt: string;
  lastEventType: WatchedEventType | null;
  lastEventId: string | null;
  lastKnownStatus: "running" | "settled" | "needs_input" | "unknown";
  lastOutcome: Outcome | null;
  snapshotted: boolean;
};

export type Whitelist = {
  environmentIds: readonly string[];
  threadIds: readonly string[];
  runIds: readonly string[];
};

export function settledDedupKey(threadId: string, runId: string): string {
  return `settled:${threadId}:${runId}`;
}

export function inputDedupKey(threadId: string, requestId: string): string {
  return `input:${threadId}:${requestId}`;
}

export function snapshotInputDedupKey(threadId: string, runId: string | null): string {
  return `snapshot-input:${threadId}:${runId ?? ""}`;
}

export function isWatchedEventType(value: string): value is WatchedEventType {
  return (WATCHED_EVENT_TYPES as readonly string[]).includes(value);
}

export function isOutcome(value: string): value is Outcome {
  return (OUTCOMES as readonly string[]).includes(value);
}

export function isInputKind(value: string): value is InputKind {
  return (INPUT_KINDS as readonly string[]).includes(value);
}

export function allows(
  whitelist: Whitelist,
  registration: Registration,
  runId: string | null,
): boolean {
  if (
    whitelist.environmentIds.length > 0 &&
    !whitelist.environmentIds.includes(registration.environmentId)
  ) {
    return false;
  }
  if (whitelist.threadIds.length > 0 && !whitelist.threadIds.includes(registration.threadId)) {
    return false;
  }
  if (whitelist.runIds.length > 0 && (runId === null || !whitelist.runIds.includes(runId))) {
    return false;
  }
  return true;
}

export function matchRegistration(
  registrations: readonly Registration[],
  whitelist: Whitelist,
  threadId: string,
  runId: string | null,
): Registration | undefined {
  return registrations.find((registration) => {
    if (registration.threadId !== threadId) return false;
    if (registration.runId !== null && runId !== null && registration.runId !== runId) return false;
    if (registration.runId !== null && runId === null) return false;
    return allows(whitelist, registration, runId ?? registration.runId);
  });
}

export type ParsedOccurrence = {
  eventId: string;
  eventType: WatchedEventType;
  occurredAt: string;
  projectId: string | null;
  threadId: string;
  parentThreadId: string | null;
  isSubagentChild: boolean;
  workflowRunId: string | null;
  runId: string | null;
  requestId: string | null;
  outcome: Outcome | null;
  kind: InputKind | null;
};

export type PollEvent = {
  eventId: string;
  timestamp: string;
  data: unknown;
};

export type PollPage = {
  events: PollEvent[];
  cursor: string | null;
  hasMore: boolean;
  truncated: boolean;
  nextPollMs: number | null;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

export function parseOccurrence(
  eventType: WatchedEventType,
  raw: unknown,
): ParsedOccurrence | undefined {
  const event = asRecord(raw);
  if (!event) return undefined;
  const eventId = asString(event.eventId);
  const data = asRecord(event.data);
  if (!eventId || !data) return undefined;
  const name = asString(event.name);
  if (name !== null && name !== eventType) return undefined;
  const threadId = asString(data.threadId);
  if (!threadId) return undefined;
  const occurredAt = asString(data.occurredAt) ?? asString(event.timestamp);
  if (!occurredAt) return undefined;
  const runId = asString(data.runId);
  const requestId = asString(data.requestId);
  const outcomeRaw = asString(data.outcome);
  const kindRaw = asString(data.kind);
  if (eventType === "thread.run_settled") {
    if (!runId || !outcomeRaw || !isOutcome(outcomeRaw)) return undefined;
  }
  if (eventType === "thread.needs_input") {
    if (!requestId || !kindRaw || !isInputKind(kindRaw)) return undefined;
  }
  return {
    eventId,
    eventType,
    occurredAt,
    projectId: asString(data.projectId),
    threadId,
    parentThreadId: asString(data.parentThreadId),
    isSubagentChild: asBoolean(data.isSubagentChild),
    workflowRunId: asString(data.workflowRunId),
    runId,
    requestId,
    outcome: outcomeRaw && isOutcome(outcomeRaw) ? outcomeRaw : null,
    kind: kindRaw && isInputKind(kindRaw) ? kindRaw : null,
  };
}

export function wakeFromOccurrence(
  occurrence: ParsedOccurrence,
  registration: Registration,
): Wake {
  const dedupKey =
    occurrence.eventType === "thread.run_settled"
      ? settledDedupKey(occurrence.threadId, occurrence.runId as string)
      : inputDedupKey(occurrence.threadId, occurrence.requestId as string);
  return {
    dedupKey,
    body: {
      schemaVersion: 1,
      source: "events",
      eventType: occurrence.eventType,
      eventId: occurrence.eventId,
      occurredAt: occurrence.occurredAt,
      environmentId: registration.environmentId,
      projectId: occurrence.projectId ?? registration.projectId,
      threadId: occurrence.threadId,
      runId: occurrence.runId,
      requestId: occurrence.requestId,
      outcome: occurrence.eventType === "thread.run_settled" ? occurrence.outcome : null,
      kind: occurrence.eventType === "thread.needs_input" ? occurrence.kind : null,
      untrusted: true,
    },
  };
}

export type ThreadRunView = {
  runId: string;
  status: string;
  completedAt: string | null;
};

export type ThreadReadView = {
  projectId: string | null;
  title: string | null;
  link: string | null;
  status: string | null;
  latestRunId: string | null;
  activeRunId: string | null;
  pendingRequestCount: number;
  recentRuns: ThreadRunView[];
};

export function parseThreadRead(raw: unknown): ThreadReadView | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const thread = asRecord(record.thread) ?? record;
  const runsRaw = Array.isArray(record.recentRuns) ? record.recentRuns : [];
  const recentRuns: ThreadRunView[] = [];
  for (const entry of runsRaw) {
    const run = asRecord(entry);
    const runId = run ? asString(run.runId) : null;
    const status = run ? asString(run.status) : null;
    if (!run || !runId || !status) continue;
    recentRuns.push({
      runId,
      status,
      completedAt: asString(run.completedAt),
    });
  }
  const pending = thread.pendingRequestCount;
  return {
    projectId: asString(thread.projectId),
    title: asString(thread.title),
    link: asString(thread.link),
    status: asString(thread.status),
    latestRunId: asString(thread.latestRunId),
    activeRunId: asString(thread.activeRunId),
    pendingRequestCount: typeof pending === "number" && pending > 0 ? pending : 0,
    recentRuns,
  };
}

export function pickRun(
  registration: Registration,
  view: ThreadReadView,
): ThreadRunView | undefined {
  if (registration.runId) {
    return view.recentRuns.find((run) => run.runId === registration.runId);
  }
  const preferred = view.activeRunId ?? view.latestRunId;
  if (!preferred) return view.recentRuns[0];
  return view.recentRuns.find((run) => run.runId === preferred) ?? view.recentRuns[0];
}

export function wakesFromSnapshot(
  registration: Registration,
  view: ThreadReadView,
  occurredAt: string,
): Wake[] {
  const run = pickRun(registration, view);
  const runId = run?.runId ?? registration.runId ?? view.latestRunId ?? view.activeRunId;
  const wakes: Wake[] = [];
  if (run && TERMINAL_RUN_STATUSES.has(run.status) && runId) {
    const outcome = isOutcome(run.status) ? run.status : null;
    if (outcome) {
      wakes.push({
        dedupKey: settledDedupKey(registration.threadId, runId),
        body: {
          schemaVersion: 1,
          source: "snapshot",
          eventType: "thread.run_settled",
          eventId: null,
          occurredAt: run.completedAt ?? occurredAt,
          environmentId: registration.environmentId,
          projectId: view.projectId ?? registration.projectId,
          threadId: registration.threadId,
          runId,
          requestId: null,
          outcome,
          kind: null,
          untrusted: true,
        },
      });
    }
  }
  const waiting =
    run?.status === "waiting" ||
    view.status === "waiting" ||
    view.pendingRequestCount > 0;
  if (waiting) {
    wakes.push({
      dedupKey: snapshotInputDedupKey(registration.threadId, runId),
      body: {
        schemaVersion: 1,
        source: "snapshot",
        eventType: "thread.needs_input",
        eventId: null,
        occurredAt,
        environmentId: registration.environmentId,
        projectId: view.projectId ?? registration.projectId,
        threadId: registration.threadId,
        runId,
        requestId: null,
        outcome: null,
        kind: "user_input",
        untrusted: true,
      },
    });
  }
  return wakes;
}
