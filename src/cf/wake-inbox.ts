import { isOutcome, type Wake } from "../domain.ts";
import { isNoticeClass } from "../notice.ts";
import { ownedChannelNames } from "./bots.ts";
import type { ExtraChannel } from "./extra-channels.ts";
import type { McpProxyCaller } from "./mcp-proxy.ts";

export const WAKE_INBOX_CAP_PER_TARGET = 500;
export const INBOX_INSTRUCTION = "Verify with t3_thread_read before acting";
const ADOPT_BUTTON = "Use the default channel for this Bot";

export type DefaultChannelStatus = { configured: boolean; host: string };

export function noOwnedChannelGuidance(input: {
  defaultChannel: DefaultChannelStatus;
  setupUrl: string | undefined;
}): { defaultChannel: DefaultChannelStatus; nextSteps: string[]; note: string } {
  const configured = input.defaultChannel.configured === true;
  const host = input.defaultChannel.host;
  if (configured) {
    const where = input.setupUrl ? `open ${input.setupUrl}` : "open the setup page";
    const step = `For an inbox of this Bot's own, ${where}, go to Bots, and click "${ADOPT_BUTTON}". No copy and paste is needed.`;
    return {
      defaultChannel: { configured: true, host },
      nextSteps: ["Wakes already reach the default channel.", step],
      note: step,
    };
  }
  const step = input.setupUrl ? `Open ${input.setupUrl} and finish Step 2.` : "Open the setup page and finish Step 2.";
  return {
    defaultChannel: { configured: false, host },
    nextSteps: [step],
    note: step,
  };
}

export const WAKE_DELIVERY_STATUSES = ["queued", "muted", "accepted", "failed", "unresolved", "coalesced"] as const;
export type WakeDeliveryStatus = (typeof WAKE_DELIVERY_STATUSES)[number];

export type WakeInboxDraft = {
  target: string;
  dedupKey: string;
  receivedAt: string;
  eventType: string;
  threadId: string;
  runId: string | null;
  requestId: string | null;
  outcome: string | null;
  noticeClass: string | null;
  prUrl: string | null;
  title: string | null;
};

export type WakeInboxRow = WakeInboxDraft & {
  id: number;
  deliveryStatus: string;
  ackedAt: string | null;
};

export type WakeInboxSummary = {
  pending: number;
  lastAt: string | null;
  lastStatus: string | null;
};

const CONTROL = /[\u0000-\u001F\u007F]/g;

function clamp(value: string, max: number): string {
  return value.replace(CONTROL, "").trim().slice(0, max);
}

function httpsPrUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("https://") || value.length > 200) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
    return value;
  } catch {
    return null;
  }
}

export function wakeInboxDraft(wake: Wake, target: string): WakeInboxDraft {
  const body = wake.body;
  const notice = body.notice;
  const noticeClass = notice && isNoticeClass(notice.class) ? notice.class : null;
  const prUrl = notice && "prUrl" in notice ? httpsPrUrl(notice.prUrl) : null;
  const outcome = typeof body.outcome === "string" && isOutcome(body.outcome) ? body.outcome : null;
  const title = typeof body.title === "string" ? clamp(body.title, 200) : "";
  return {
    target: clamp(target, 64) || "default",
    dedupKey: clamp(wake.dedupKey, 256),
    receivedAt: clamp(body.occurredAt, 64),
    eventType: clamp(body.eventType, 64),
    threadId: clamp(body.threadId, 128),
    runId: typeof body.runId === "string" ? clamp(body.runId, 128) : null,
    requestId: typeof body.requestId === "string" ? clamp(body.requestId, 128) : null,
    outcome,
    noticeClass,
    prUrl,
    title: title.length > 0 ? title : null,
  };
}

export type InboxScope =
  | { ok: true; targets: string[] | null }
  | { ok: false; error: string };

export function inboxScope(input: {
  caller: McpProxyCaller;
  channels: readonly ExtraChannel[];
  requested: unknown;
  knownTargets: readonly string[];
}): InboxScope {
  if (input.requested !== undefined && typeof input.requested !== "string") {
    return { ok: false, error: "target must be a string" };
  }
  const requested = typeof input.requested === "string" ? input.requested.trim() : "";
  if (input.caller.kind === "oauth") {
    const owned = ownedChannelNames(input.channels, input.caller.clientId);
    if (requested.length === 0) return { ok: true, targets: owned };
    if (owned.includes(requested)) return { ok: true, targets: [requested] };
    const channel = input.channels.find((item) => item.name === requested);
    if (channel) return { ok: false, error: "channel owned by another client" };
    return { ok: false, error: "unknown target" };
  }
  if (requested.length === 0) return { ok: true, targets: null };
  if (requested === "default" || input.knownTargets.includes(requested)) return { ok: true, targets: [requested] };
  return { ok: false, error: "unknown target" };
}

function readLimit(value: unknown): { ok: true; limit: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, limit: 20 };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 50) {
    return { ok: false, error: "limit must be an integer from 1 to 50" };
  }
  return { ok: true, limit: value };
}

function ownsNoChannel(caller: McpProxyCaller, targets: string[] | null): boolean {
  return caller.kind === "oauth" && targets !== null && targets.length === 0;
}

export function inboxToolResult(input: {
  args: Record<string, unknown>;
  caller: McpProxyCaller;
  channels: readonly ExtraChannel[];
  knownTargets: readonly string[];
  defaultChannel: DefaultChannelStatus;
  setupUrl: string | undefined;
  list: (query: { targets: string[] | null; limit: number; includeAcked: boolean; threadId: string | null }) => WakeInboxRow[];
}): { isError: boolean; payload: Record<string, unknown> } {
  const limit = readLimit(input.args.limit);
  if (!limit.ok) return { isError: true, payload: { ok: false, error: limit.error } };
  if (input.args.includeAcked !== undefined && typeof input.args.includeAcked !== "boolean") {
    return { isError: true, payload: { ok: false, error: "includeAcked must be a boolean" } };
  }
  let threadId: string | null = null;
  if (Object.prototype.hasOwnProperty.call(input.args, "threadId")) {
    if (typeof input.args.threadId !== "string") {
      return { isError: true, payload: { ok: false, error: "threadId must be a string" } };
    }
    const trimmed = input.args.threadId.trim();
    if (trimmed.length > 128) return { isError: true, payload: { ok: false, error: "threadId is too long" } };
    if (trimmed.length > 0) threadId = trimmed;
  }
  const scope = inboxScope({
    caller: input.caller,
    channels: input.channels,
    requested: Object.prototype.hasOwnProperty.call(input.args, "target") ? input.args.target : undefined,
    knownTargets: input.knownTargets,
  });
  if (!scope.ok) return { isError: true, payload: { ok: false, error: scope.error } };
  const rows = input.list({
    targets: scope.targets,
    limit: limit.limit,
    includeAcked: input.args.includeAcked === true,
    threadId,
  });
  const payload: Record<string, unknown> = {
    ok: true,
    untrusted: true,
    instruction: INBOX_INSTRUCTION,
    items: rows.map(publicInboxItem),
  };
  if (ownsNoChannel(input.caller, scope.targets)) {
    payload.note = noOwnedChannelGuidance({
      defaultChannel: input.defaultChannel,
      setupUrl: input.setupUrl,
    }).note;
  }
  return { isError: false, payload };
}

function publicInboxItem(row: WakeInboxRow): Record<string, unknown> {
  const notice: { class: string; prUrl?: string } = { class: row.noticeClass ?? "" };
  if (row.prUrl) notice.prUrl = row.prUrl;
  return {
    id: row.id,
    receivedAt: row.receivedAt,
    eventType: row.eventType,
    threadId: row.threadId,
    runId: row.runId,
    requestId: row.requestId,
    outcome: row.outcome,
    notice,
    title: row.title,
    deliveryStatus: row.deliveryStatus,
  };
}

export function ackToolResult(input: {
  args: Record<string, unknown>;
  caller: McpProxyCaller;
  channels: readonly ExtraChannel[];
  knownTargets: readonly string[];
  ack: (ids: number[], targets: string[] | null) => { acked: number; missing: number };
}): { isError: boolean; payload: Record<string, unknown> } {
  if (!Array.isArray(input.args.ids)) return { isError: true, payload: { ok: false, error: "ids must be an array" } };
  if (input.args.ids.length > 50) return { isError: true, payload: { ok: false, error: "ids accepts at most 50 values" } };
  const ids: number[] = [];
  for (const item of input.args.ids) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1) {
      return { isError: true, payload: { ok: false, error: "ids must be positive integers" } };
    }
    ids.push(item);
  }
  const scope = inboxScope({
    caller: input.caller,
    channels: input.channels,
    requested: undefined,
    knownTargets: input.knownTargets,
  });
  if (!scope.ok) return { isError: true, payload: { ok: false, error: scope.error } };
  const counts = input.ack(ids, scope.targets);
  return { isError: false, payload: { ok: true, acked: counts.acked, missing: counts.missing } };
}

export type StatusChannel = {
  name: string;
  configured: boolean;
  host: string;
};

export function statusToolResult(input: {
  args: Record<string, unknown>;
  caller: McpProxyCaller;
  channels: readonly ExtraChannel[];
  knownTargets: readonly string[];
  describe: (name: string) => StatusChannel | undefined;
  summary: (target: string) => WakeInboxSummary;
  setupUrl: string | undefined;
  defaultChannel: DefaultChannelStatus;
}): { isError: boolean; payload: Record<string, unknown> } {
  const scope = inboxScope({
    caller: input.caller,
    channels: input.channels,
    requested: Object.prototype.hasOwnProperty.call(input.args, "target") ? input.args.target : undefined,
    knownTargets: input.knownTargets,
  });
  if (!scope.ok) return { isError: true, payload: { ok: false, error: scope.error } };
  if (ownsNoChannel(input.caller, scope.targets)) {
    const guidance = noOwnedChannelGuidance({
      defaultChannel: input.defaultChannel,
      setupUrl: input.setupUrl,
    });
    return {
      isError: false,
      payload: {
        ok: true,
        bots: [],
        ownsChannel: false,
        defaultChannel: guidance.defaultChannel,
        nextSteps: guidance.nextSteps,
      },
    };
  }
  const names =
    scope.targets ??
    input.channels.map((channel) => channel.name);
  const bots = names.flatMap((name) => {
    const described = input.describe(name);
    if (!described) return [];
    const summary = input.summary(name);
    const bot: Record<string, unknown> = {
      name: described.name,
      configured: described.configured,
      needsSecret: !described.configured,
      host: described.host,
      pendingWakes: summary.pending,
      lastWakeAt: summary.lastAt,
    };
    if (input.setupUrl) bot.setupUrl = input.setupUrl;
    return [bot];
  });
  return { isError: false, payload: { ok: true, bots } };
}
