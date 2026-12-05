import { iso, type Clock } from "../clock.ts";
import type { Registration } from "../domain.ts";
import { emptyRegistration } from "../registration-state.ts";
import { randomHex } from "./auth-crypto.ts";
import { contextFromArgs, registerNextSteps, resolveAutoWebhookTarget } from "./bots.ts";
import { isChannelConfigured, isReceiverKind } from "./channels.ts";
import { resolveCfWebhook, type CfConfig } from "./config.ts";
import type { WakeDelivery } from "./delivery.ts";
import { extraChannelView, prepareExtraChannel, uniqueChannelName } from "./extra-channels.ts";
import type { ConsentWakeDraft, ConsentWakeSave } from "./mcp-oauth-server.ts";
import {
  WAKE_ACK_TOOL,
  WAKE_BIND_THREAD_TOOL,
  WAKE_INBOX_TOOL,
  WAKE_REGISTER_CHANNEL_TOOL,
  WAKE_STATUS_TOOL,
  type McpProxyCaller,
  type McpProxyRegistration,
  type SyntheticToolOutcome,
} from "./mcp-proxy.ts";
import type { SqlStore } from "./sql-store.ts";
import { ackToolResult, inboxToolResult, statusToolResult } from "./wake-inbox.ts";
import type { RuntimeOptions } from "./worker-types.ts";
import { subscriptionLive } from "./worker-util.ts";

function readOptionalText(
  record: Record<string, unknown>,
  key: string,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return { ok: true, value: null };
  const value = record[key];
  if (typeof value !== "string") return { ok: false, error: `${key} must be a string` };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function hostOf(url: string): string {
  if (url.trim().length === 0) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export type ProxyToolsDeps = {
  store: SqlStore;
  clock: Clock;
  scheduleAlarm: RuntimeOptions["scheduleAlarm"];
  delivery: Pick<WakeDelivery, "defaultChannel" | "extraByName" | "deliverPing">;
  live(): CfConfig;
  logLine(line: string): void;
};

export class ProxyTools {
  private readonly store: SqlStore;
  private readonly clock: Clock;
  private readonly scheduleAlarm: RuntimeOptions["scheduleAlarm"];
  private readonly delivery: ProxyToolsDeps["delivery"];
  private readonly deps: ProxyToolsDeps;

  constructor(deps: ProxyToolsDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.clock = deps.clock;
    this.scheduleAlarm = deps.scheduleAlarm;
    this.delivery = deps.delivery;
  }

  private live(): CfConfig {
    return this.deps.live();
  }

  private logLine(line: string): void {
    this.deps.logLine(line);
  }

  // Thread-scoped (runId null) so later t3_thread_send rounds and pr.watch_wake still match.
  // A near-term alarm refreshes events/subscribe only for a new thread or a changed target
  // while a webhook subscription is live. adminRegister must not arm that alarm.
  async autoRegisterFromProxy(
    input: McpProxyRegistration & {
      binding?: boolean;
      context?: Partial<Record<"chatId" | "conversationId" | "sessionId" | "replyTo", string>>;
    },
  ): Promise<void> {
    const rows = this.store
      .listRegistrations()
      .filter((row) => row.environmentId === input.environmentId && row.threadId === input.threadId);
    const existing = rows.find((row) => row.runId === null);
    const isNewThread = rows.length === 0;
    const now = iso(this.clock);
    const base =
      existing ??
      emptyRegistration({
        environmentId: input.environmentId,
        threadId: input.threadId,
        runId: null,
        projectId: input.projectId,
        title: input.title,
        link: input.link,
        registeredAt: now,
      });
    const channels = this.store.getExtraChannels();
    const webhookTarget = input.binding
      ? (input.webhookTarget ?? base.webhookTarget)
      : resolveAutoWebhookTarget({
          caller: input.caller,
          explicit: input.webhookTarget,
          existing: base.webhookTarget,
          channels,
        });
    const extra = webhookTarget ? channels.find((channel) => channel.name === webhookTarget) : undefined;
    const contextValue = (key: "chatId" | "conversationId" | "sessionId" | "replyTo"): string | null => {
      const explicit = input.context?.[key];
      if (explicit && explicit.length > 0) return explicit;
      const current = base[key];
      if (current && current.length > 0) return current;
      const fromChannel = extra?.[key];
      if (fromChannel && fromChannel.length > 0) return fromChannel;
      return current ?? null;
    };
    const next: Registration = {
      ...base,
      runId: null,
      projectId: input.projectId ?? base.projectId,
      title: input.title ?? base.title,
      link: input.link ?? base.link,
      chatId: contextValue("chatId"),
      conversationId: contextValue("conversationId"),
      sessionId: contextValue("sessionId"),
      replyTo: contextValue("replyTo"),
      webhookTarget,
    };
    const targetChanged = existing !== undefined && (existing.webhookTarget ?? null) !== (next.webhookTarget ?? null);
    this.store.transaction(() => {
      this.store.upsertRegistration(next);
      this.store.clearRetiredThread(input.environmentId, input.threadId);
    });
    if (!this.scheduleAlarm || (!isNewThread && !targetChanged)) return;
    const live = this.store.listSubscriptions().some((row) => subscriptionLive(row, this.clock.now()));
    const activePoll = isNewThread && this.store.getMeta("active_ingress") === "poll";
    if (!live && !activePoll) return;
    try {
      await this.scheduleAlarm(this.clock.now() + 500);
    } catch {
      this.logLine("mcp proxy refresh alarm failed");
    }
  }

  async syntheticMcpTool(
    name: string,
    args: Record<string, unknown>,
    caller: McpProxyCaller,
  ): Promise<SyntheticToolOutcome> {
    if (name === WAKE_REGISTER_CHANNEL_TOOL) return this.registerChannelFromProxy(args, caller);
    if (name === WAKE_BIND_THREAD_TOOL) return this.bindThreadFromProxy(args, caller);
    if (name === WAKE_INBOX_TOOL) return this.wakeInboxFromProxy(args, caller);
    if (name === WAKE_ACK_TOOL) return this.wakeAckFromProxy(args, caller);
    if (name === WAKE_STATUS_TOOL) return this.wakeStatusFromProxy(args, caller);
    return { isError: true, payload: { ok: false, error: "unknown tool" } };
  }

  private async registerChannelFromProxy(
    args: Record<string, unknown>,
    caller: McpProxyCaller,
  ): Promise<SyntheticToolOutcome> {
    if (Object.prototype.hasOwnProperty.call(args, "fanOut") && typeof args.fanOut !== "boolean") {
      return { isError: true, payload: { ok: false, error: "fanOut must be a boolean" } };
    }
    if (Object.prototype.hasOwnProperty.call(args, "test") && typeof args.test !== "boolean") {
      return { isError: true, payload: { ok: false, error: "test must be a boolean" } };
    }
    const body: Record<string, unknown> = {
      name: args.name,
      kind: args.kind === undefined ? "bearer" : args.kind,
      fanOut: typeof args.fanOut === "boolean" ? args.fanOut : false,
    };
    if (Object.prototype.hasOwnProperty.call(args, "webhookUrl")) body.webhookUrl = args.webhookUrl;
    if (Object.prototype.hasOwnProperty.call(args, "webhookSecret")) body.webhookSecret = args.webhookSecret;
    const context = contextFromArgs(args);
    if (!context.ok) return { isError: true, payload: { ok: false, error: context.error } };
    if (context.values.chatId) body.chatId = context.values.chatId;
    else if (Object.prototype.hasOwnProperty.call(args, "chatId")) body.chatId = args.chatId;
    if (context.values.conversationId) body.conversationId = context.values.conversationId;
    if (context.values.sessionId) body.sessionId = context.values.sessionId;
    if (context.values.replyTo) body.replyTo = context.values.replyTo;
    if (Object.prototype.hasOwnProperty.call(args, "projectIds")) body.projectIds = args.projectIds;
    if (Object.prototype.hasOwnProperty.call(args, "titlePrefixes")) body.titlePrefixes = args.titlePrefixes;
    const prepared = prepareExtraChannel(body, this.store.getExtraChannels(), randomHex(16), {
      allowPendingSecret: true,
      restrictOwner: caller.kind === "oauth",
      ownerClientId: caller.kind === "oauth" ? caller.clientId : null,
    });
    if (!prepared.ok) return { isError: true, payload: { ok: false, error: prepared.error } };
    this.store.setExtraChannels(prepared.channels);
    const channel = extraChannelView(prepared.channel);
    const needsSecret = !channel.configured;
    const payload: Record<string, unknown> = { ok: true, channel, needsSecret };
    const base = this.live().publicBaseUrl.replace(/\/+$/, "");
    const setupUrl = base.startsWith("https://") ? `${base}/setup` : undefined;
    if (base.startsWith("https://")) {
      payload.mcpUrl = `${base}${channel.mcpPath}`;
      if (needsSecret && setupUrl) payload.setupUrl = setupUrl;
    }
    const routing = prepared.channel.ownerClientId ? "automatic" : "manual";
    payload.environmentId = this.live().environmentId;
    payload.projectIds = channel.projectIds;
    payload.routing = routing;
    payload.nextSteps = registerNextSteps({
      needsSecret,
      routing,
      setupUrl,
      mcpPath: channel.mcpPath,
      name: channel.name,
    });
    const test = args.test === false ? false : true;
    if (needsSecret) {
      if (test) payload.ping = { outcome: "skipped", reason: "secret_required" };
      return { isError: false, payload };
    }
    if (!test) return { isError: false, payload };
    const result = await this.delivery.deliverPing(prepared.channel.name);
    const ping: { outcome: "accepted" | "failed" | "unresolved"; status?: number } = { outcome: result.outcome };
    if (result.outcome === "failed" && result.status !== undefined) ping.status = result.status;
    payload.ping = ping;
    return { isError: false, payload };
  }

  private async bindThreadFromProxy(
    args: Record<string, unknown>,
    caller: McpProxyCaller,
  ): Promise<SyntheticToolOutcome> {
    if (typeof args.threadId !== "string" || args.threadId.trim().length === 0) {
      return { isError: true, payload: { ok: false, error: "threadId is required" } };
    }
    if (typeof args.target !== "string" || args.target.trim().length === 0) {
      return { isError: true, payload: { ok: false, error: "target is required" } };
    }
    const threadId = args.threadId.trim();
    const target = args.target.trim();
    if (!this.knownProxyWakeTarget(target)) return { isError: true, payload: { ok: false, error: "unknown target" } };
    if (caller.kind === "oauth" && !Object.hasOwn(this.live().webhookTargets, target)) {
      const extra = this.delivery.extraByName(target);
      if (extra && (extra.ownerClientId ?? null) !== caller.clientId) {
        return { isError: true, payload: { ok: false, error: "channel owned by another client" } };
      }
    }
    let environmentId = this.live().environmentId;
    if (Object.prototype.hasOwnProperty.call(args, "environmentId")) {
      if (typeof args.environmentId !== "string") {
        return { isError: true, payload: { ok: false, error: "environmentId must be a string" } };
      }
      const trimmed = args.environmentId.trim();
      if (trimmed.length > 0) environmentId = trimmed;
    }
    if (environmentId.trim().length === 0) {
      return { isError: true, payload: { ok: false, error: "environmentId is required" } };
    }
    const title = readOptionalText(args, "title");
    if (!title.ok) return { isError: true, payload: { ok: false, error: title.error } };
    const link = readOptionalText(args, "link");
    if (!link.ok) return { isError: true, payload: { ok: false, error: link.error } };
    const context = contextFromArgs(args);
    if (!context.ok) return { isError: true, payload: { ok: false, error: context.error } };
    await this.autoRegisterFromProxy({
      environmentId,
      threadId,
      projectId: null,
      title: title.value,
      link: link.value,
      webhookTarget: target,
      binding: true,
      context: context.values,
    });
    return { isError: false, payload: { ok: true, threadId, environmentId, target } };
  }

  private knownProxyWakeTarget(target: string): boolean {
    if (Object.hasOwn(this.live().webhookTargets, target)) return true;
    return this.delivery.extraByName(target) !== undefined;
  }

  private knownWakeTargets(): string[] {
    return [
      ...Object.keys(this.live().webhookTargets),
      ...this.store.getExtraChannels().map((channel) => channel.name),
      "default",
    ];
  }

  private httpsSetupUrl(): string | undefined {
    const base = this.live().publicBaseUrl.replace(/\/+$/, "");
    return base.startsWith("https://") ? `${base}/setup` : undefined;
  }

  private describeWakeTarget(name: string): { name: string; configured: boolean; host: string } | undefined {
    if (name === "default") {
      const channel = this.delivery.defaultChannel();
      return { name: "default", configured: isChannelConfigured(channel), host: hostOf(channel.url) };
    }
    const extra = this.delivery.extraByName(name);
    if (extra) {
      const view = extraChannelView(extra);
      return { name: extra.name, configured: view.configured, host: view.webhookHost };
    }
    if (!Object.hasOwn(this.live().webhookTargets, name)) return undefined;
    const delivery = resolveCfWebhook(this.live(), name);
    return { name, configured: delivery !== undefined, host: delivery ? hostOf(delivery.url) : "" };
  }

  private defaultChannelStatus(): { configured: boolean; host: string } {
    const channel = this.delivery.defaultChannel();
    return { configured: isChannelConfigured(channel), host: hostOf(channel.url) };
  }

  private wakeInboxFromProxy(args: Record<string, unknown>, caller: McpProxyCaller): SyntheticToolOutcome {
    return inboxToolResult({
      args,
      caller,
      channels: this.store.getExtraChannels(),
      knownTargets: this.knownWakeTargets(),
      defaultChannel: this.defaultChannelStatus(),
      setupUrl: this.httpsSetupUrl(),
      list: (query) => this.store.listWakeInbox(query),
    });
  }

  private wakeAckFromProxy(args: Record<string, unknown>, caller: McpProxyCaller): SyntheticToolOutcome {
    return ackToolResult({
      args,
      caller,
      channels: this.store.getExtraChannels(),
      knownTargets: this.knownWakeTargets(),
      ack: (ids, targets) => this.store.ackWakeInbox(ids, targets, iso(this.clock)),
    });
  }

  private wakeStatusFromProxy(args: Record<string, unknown>, caller: McpProxyCaller): SyntheticToolOutcome {
    return statusToolResult({
      args,
      caller,
      channels: this.store.getExtraChannels(),
      knownTargets: this.knownWakeTargets(),
      describe: (name) => this.describeWakeTarget(name),
      summary: (target) => this.store.wakeInboxSummary(target),
      setupUrl: this.httpsSetupUrl(),
      defaultChannel: this.defaultChannelStatus(),
    });
  }

  async saveConsentWake(clientId: string, clientName: string, draft: ConsentWakeDraft): Promise<ConsentWakeSave> {
    if (!isReceiverKind(draft.kind)) return { ok: false, error: "invalid kind" };
    const existing = this.store.getExtraChannels();
    const name = uniqueChannelName(clientName, existing);
    const body: Record<string, unknown> = {
      name,
      kind: draft.kind,
      fanOut: false,
      url: draft.url,
      webhookUrl: draft.url,
      secret: draft.secret,
      webhookSecret: draft.secret,
    };
    if (draft.chatId.trim().length > 0) body.chatId = draft.chatId;
    const prepared = prepareExtraChannel(body, existing, randomHex(16), {
      allowPendingSecret: false,
      restrictOwner: true,
      ownerClientId: clientId,
    });
    if (!prepared.ok) return prepared;
    this.store.setExtraChannels(prepared.channels);
    return { ok: true, name: prepared.channel.name, test: draft.test };
  }
}
