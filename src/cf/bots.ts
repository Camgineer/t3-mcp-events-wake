import type { DaemonPingBody, ReauthAlertBody, SyncFailingBody, Wake } from "../domain.ts";
import { CONTEXT_TEXT_MAX, type ExtraChannel } from "./extra-channels.ts";
import type { McpProxyCaller } from "./mcp-proxy.ts";

/**
 * Worker-delivered thread wakes include additive `launchedBy` (the extra channel
 * name) when the registration target is an extra channel. schemaVersion stays 1.
 * src/domain.ts BodyBase is unchanged; the Node daemon does not emit this field.
 */
export type RoutingMode = "automatic" | "manual";

const CONTEXT_KEYS = ["chatId", "conversationId", "sessionId", "replyTo"] as const;
type ContextKey = (typeof CONTEXT_KEYS)[number];

const THREAD_EVENTS = new Set(["thread.run_settled", "thread.needs_input", "pr.watch_wake"]);

type Deliverable = Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody;

export function resolveAutoWebhookTarget(input: {
  caller: McpProxyCaller | undefined;
  explicit: string | null;
  existing: string | null;
  channels: readonly ExtraChannel[];
}): string | null {
  const explicit = input.explicit && input.explicit.length > 0 ? input.explicit : null;
  const existing = input.existing && input.existing.length > 0 ? input.existing : null;
  if (!input.caller || input.caller.kind === "static") return explicit ?? existing;
  const clientId = input.caller.clientId;
  const ownedBy = (name: string | null): "self" | "other" | "none" => {
    if (!name) return "none";
    const channel = input.channels.find((item) => item.name === name);
    if (!channel) return "other";
    if ((channel.ownerClientId ?? null) === clientId) return "self";
    return "other";
  };
  if (existing !== null && ownedBy(existing) !== "self") return existing;
  if (explicit) {
    if (ownedBy(explicit) === "other") return existing;
    return explicit;
  }
  if (existing !== null) return existing;
  return input.channels.find((item) => (item.ownerClientId ?? null) === clientId)?.name ?? null;
}

export function registerNextSteps(input: {
  needsSecret: boolean;
  routing: RoutingMode;
  setupUrl: string | undefined;
  mcpPath: string;
  name: string;
}): string[] {
  const steps: string[] = [];
  if (input.needsSecret) {
    const where = input.setupUrl ?? "/setup";
    steps.push(`Tell the user to open ${where} and paste only the Webhook Secret.`);
  }
  if (input.routing === "automatic") {
    steps.push(
      input.needsSecret
        ? "After the secret is saved, threads you launch are routed to this bot automatically."
        : "No further steps: threads you launch are routed to this bot automatically.",
    );
    return steps;
  }
  steps.push(
    `Launch threads through ${input.mcpPath}, or call t3_wake_bind_thread to route an existing thread to ${input.name}.`,
  );
  return steps;
}

export function annotateThreadWake<T extends Deliverable>(body: T, channel: ExtraChannel | undefined): T {
  if (!channel || !THREAD_EVENTS.has(body.eventType)) return body;
  if (!("threadId" in body) || body.threadId.length === 0) return body;
  const next: Record<string, unknown> = { ...body, launchedBy: channel.name };
  for (const key of CONTEXT_KEYS) {
    const current = next[key];
    if (typeof current === "string" && current.length > 0) continue;
    const fromChannel = channel[key];
    if (typeof fromChannel === "string" && fromChannel.length > 0) next[key] = fromChannel;
  }
  return next as T;
}

export function contextFromArgs(
  args: Record<string, unknown>,
): { ok: true; values: Partial<Record<ContextKey, string>> } | { ok: false; error: string } {
  const values: Partial<Record<ContextKey, string>> = {};
  for (const key of CONTEXT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
    const raw = args[key];
    if (typeof raw !== "string") return { ok: false, error: `${key} must be a string` };
    const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    if (cleaned.length > CONTEXT_TEXT_MAX) {
      return { ok: false, error: `${key} exceeds ${CONTEXT_TEXT_MAX} characters` };
    }
    if (cleaned.length > 0) values[key] = cleaned;
  }
  return { ok: true, values };
}

export function ownedChannelNames(channels: readonly ExtraChannel[], clientId: string): string[] {
  return channels.filter((channel) => (channel.ownerClientId ?? null) === clientId).map((channel) => channel.name);
}
