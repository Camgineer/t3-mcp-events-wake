import { iso, type Clock } from "../clock.ts";
import type { DaemonPingBody, ReauthAlertBody, SyncFailingBody, Wake } from "../domain.ts";
import type { Logger } from "../redact.ts";
import { outboxDelayMs, postWake, type FetchLike } from "../webhook.ts";
import { annotateThreadWake } from "./bots.ts";
import {
  isChannelConfigured,
  normalizeNtfyUrl,
  postChannelWake,
  type ChannelConfig,
  type DeliveryResult,
  type ReceiverKind,
} from "./channels.ts";
import { resolveCfWebhook, type CfConfig } from "./config.ts";
import type { ExtraChannel } from "./extra-channels.ts";
import { FAILURE_SENDS_PER_HOUR, SEND_WINDOW_MS, type SqlStore } from "./sql-store.ts";
import type { BridgeSession, RuntimeOptions } from "./worker-types.ts";
import { json, readJson, targetLabel } from "./worker-util.ts";

const OUTBOX_LEASE_MS = 300_000;
const HUMAN_KINDS = new Set<ReceiverKind>(["ntfy", "discord", "slack", "feishu", "telegram"]);

type ReplayItem = {
  id: number;
  target: string;
  action: "dry-run" | "accepted" | "failed" | "unresolved";
};

export type PingResult = { outcome: "accepted" | "failed" | "unresolved"; status?: number };

export type DeliveryDeps = {
  store: SqlStore;
  fetchImpl: FetchLike;
  clock: Clock;
  scheduleAlarm: RuntimeOptions["scheduleAlarm"];
  live(): CfConfig;
  logLine(line: string): void;
  openSession(): Promise<BridgeSession>;
};

function isThreadWake(body: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody): body is Wake["body"] {
  return body.eventType !== "daemon.ping" && body.eventType !== "daemon.reauth_required" && body.eventType !== "daemon.sync_failing" && body.threadId.length > 0;
}

function wakeTitleBlank(body: Wake["body"]): boolean {
  const title = body.title;
  return typeof title !== "string" || title.trim().length === 0;
}

export class WakeDelivery {
  private readonly store: SqlStore;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;
  private readonly scheduleAlarm: RuntimeOptions["scheduleAlarm"];
  private readonly deps: DeliveryDeps;

  constructor(deps: DeliveryDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.fetchImpl = deps.fetchImpl;
    this.clock = deps.clock;
    this.scheduleAlarm = deps.scheduleAlarm;
  }

  private live(): CfConfig {
    return this.deps.live();
  }

  private logLine(line: string): void {
    this.deps.logLine(line);
  }

  private logger(): Logger {
    return { log: (line: string) => this.logLine(line) };
  }

  defaultChannel(): ChannelConfig {
    const saved = this.store.getSetupOverrides();
    const config = this.live();
    const kind = saved.webhookKind ?? "bearer";
    if (kind === "bearer") {
      return { kind, url: config.webhookUrl, secret: config.webhookSecret };
    }
    const rawUrl = saved.webhookUrl ?? "";
    const url = kind === "ntfy" ? (normalizeNtfyUrl(rawUrl) ?? rawUrl) : rawUrl;
    const channel: ChannelConfig = { kind, url, secret: saved.webhookSecret ?? "" };
    if (saved.webhookChatId && saved.webhookChatId.length > 0) channel.chatId = saved.webhookChatId;
    return channel;
  }

  private channelOf(extra: ExtraChannel): ChannelConfig {
    return {
      kind: extra.kind,
      url: extra.url,
      secret: extra.secret,
      ...(extra.chatId ? { chatId: extra.chatId } : {}),
    };
  }

  extraByName(name: string): ExtraChannel | undefined {
    return this.store.getExtraChannels().find((channel) => channel.name === name);
  }

  private humanReady(channel: ChannelConfig): boolean {
    return HUMAN_KINDS.has(channel.kind) && isChannelConfigured(channel);
  }

  private humanDestination(target: string | null): boolean {
    if (target === null) {
      if (this.humanReady(this.defaultChannel())) return true;
      return this.store.getExtraChannels().some((extra) => extra.fanOut && this.humanReady(this.channelOf(extra)));
    }
    const extra = this.extraByName(target);
    if (extra) return this.humanReady(this.channelOf(extra));
    return false;
  }

  private namedTargetReady(target: string): boolean {
    const extra = this.extraByName(target);
    if (extra) return isChannelConfigured(this.channelOf(extra));
    return resolveCfWebhook(this.live(), target) !== undefined;
  }

  private storedThreadTitle(environmentId: string, threadId: string): string | undefined {
    for (const row of this.store.listRegistrations()) {
      if (row.environmentId !== environmentId || row.threadId !== threadId) continue;
      const title = row.title?.trim() ?? "";
      if (title.length > 0) return title;
    }
    return undefined;
  }

  private cacheThreadTitle(environmentId: string, threadId: string, title: string): void {
    for (const row of this.store.listRegistrations()) {
      if (row.environmentId !== environmentId || row.threadId !== threadId) continue;
      if ((row.title ?? "").trim().length > 0) continue;
      this.store.upsertRegistration({ ...row, title });
    }
  }

  private async fetchThreadTitle(environmentId: string, threadId: string): Promise<string | undefined> {
    let session: BridgeSession | undefined;
    try {
      session = await this.deps.openSession();
      const read = await session.readThread({ environmentId, threadId });
      if (!read.available) return undefined;
      const title = read.view.title?.trim() ?? "";
      if (title.length === 0) return undefined;
      try {
        this.cacheThreadTitle(environmentId, threadId, title);
      } catch {
        // Title caching is best-effort. Delivery still uses the fetched title.
      }
      return title;
    } catch {
      return undefined;
    } finally {
      await session?.close().catch(() => undefined);
    }
  }

  private async enrichWakeBody(
    body: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody,
    target: string | null,
  ): Promise<Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody> {
    if (!isThreadWake(body) || !wakeTitleBlank(body) || !this.humanDestination(target)) return body;
    const environmentId = body.environmentId.length > 0 ? body.environmentId : this.live().environmentId;
    const stored = this.storedThreadTitle(environmentId, body.threadId);
    if (stored) return { ...body, title: stored };
    if (this.store.authView().status !== "ok") return body;
    const fetched = await this.fetchThreadTitle(environmentId, body.threadId);
    if (!fetched) return body;
    return { ...body, title: fetched };
  }

  private async postConfigured(
    channel: ChannelConfig,
    body: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody,
    dedupKey: string,
    timeoutMs: number,
  ): Promise<DeliveryResult> {
    return postChannelWake({
      channel,
      body,
      dedupKey,
      fetchImpl: this.fetchImpl,
      clock: this.clock,
      log: this.logger(),
      timeoutMs,
    });
  }

  private async fanOutExtras(
    body: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody,
    dedupKey: string,
    timeoutMs: number,
  ): Promise<void> {
    const extras = this.store.getExtraChannels().filter((channel) => channel.fanOut);
    await Promise.all(
      extras.map(async (extra) => {
        const label = `extra channel name=${extra.name}`;
        try {
          const channel = this.channelOf(extra);
          if (!isChannelConfigured(channel)) {
            if (isThreadWake(body)) this.store.noteWakeInbox({ dedupKey, body }, extra.name, "unresolved");
            this.logLine(`${label} outcome=unresolved`);
            return;
          }
          const result = await this.postConfigured(channel, body, dedupKey, timeoutMs);
          if (isThreadWake(body)) {
            this.store.noteWakeInbox({ dedupKey, body }, extra.name, result.outcome === "accepted" ? "accepted" : "failed");
          }
          this.logLine(`${label} outcome=${result.outcome}`);
        } catch {
          if (isThreadWake(body)) this.store.noteWakeInbox({ dedupKey, body }, extra.name, "failed");
          this.logLine(`${label} outcome=failed`);
        }
      }),
    );
  }

  async deliverWake(
    target: string | null,
    rawBody: Wake["body"] | DaemonPingBody | ReauthAlertBody | SyncFailingBody,
    dedupKey: string,
  ): Promise<DeliveryResult | { outcome: "unresolved" }> {
    const annotated = annotateThreadWake(rawBody, target ? this.extraByName(target) : undefined);
    const body = await this.enrichWakeBody(annotated, target);
    const timeoutMs = this.live().webhookTimeoutMs;
    if (target === null) {
      const channel = this.defaultChannel();
      if (!isChannelConfigured(channel)) return { outcome: "unresolved" };
      const primary = await this.postConfigured(channel, body, dedupKey, timeoutMs);
      try {
        await this.fanOutExtras(body, dedupKey, timeoutMs);
      } catch {
        this.logLine("extra channel fan-out failed");
      }
      return primary;
    }
    const extra = this.extraByName(target);
    if (extra) {
      const channel = this.channelOf(extra);
      if (!isChannelConfigured(channel)) return { outcome: "unresolved" };
      return this.postConfigured(channel, body, dedupKey, timeoutMs);
    }
    const delivery = resolveCfWebhook(this.live(), target);
    if (!delivery) return { outcome: "unresolved" };
    return postWake({
      url: delivery.url,
      secret: delivery.secret,
      body,
      dedupKey,
      fetchImpl: this.fetchImpl,
      clock: this.clock,
      log: this.logger(),
      timeoutMs,
    });
  }

  async deliverPing(target: string | null): Promise<PingResult> {
    const config = this.live();
    if (target === null) {
      if (!isChannelConfigured(this.defaultChannel())) return { outcome: "unresolved" };
    } else if (!this.namedTargetReady(target)) {
      return { outcome: "unresolved" };
    }
    const body: DaemonPingBody = {
      schemaVersion: 1,
      source: "daemon",
      eventType: "daemon.ping",
      occurredAt: iso(this.clock),
      environmentId: config.environmentId,
      untrusted: true,
    };
    this.logLine(`daemon.ping target=${targetLabel(target)}`);
    try {
      const result = await this.deliverWake(target, body, `ping:${this.clock.now()}`);
      if (result.outcome === "unresolved") return { outcome: "unresolved" };
      if (result.outcome === "accepted") return { outcome: "accepted" };
      const match = /^http (\d{3})$/.exec(result.error);
      const status = match ? Number(match[1]) : undefined;
      return status !== undefined ? { outcome: "failed", status } : { outcome: "failed" };
    } catch {
      return { outcome: "failed" };
    }
  }

  async drain(): Promise<void> {
    let claimedAt = iso(this.clock);
    try {
      while (await this.drainDue(claimedAt)) claimedAt = iso(this.clock);
    } finally {
      await this.armNextAttempt(claimedAt);
    }
  }

  private async armNextAttempt(claimedAt: string): Promise<void> {
    const next = this.store.nextPendingAttemptAt(claimedAt);
    if (next !== null && this.scheduleAlarm) await this.scheduleAlarm(Date.parse(next));
  }

  private async drainDue(claimedAt: string): Promise<boolean> {
    const claimed = this.store.claimPendingOutbox(100, claimedAt, OUTBOX_LEASE_MS);
    if (this.store.isMuted()) {
      const now = iso(this.clock);
      for (const row of claimed) {
        this.store.muteOutbox(row.id, now);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "muted");
      }
      if (claimed.length > 0) this.logLine("notifications muted");
      return claimed.length > 0;
    }
    const blocked = new Set<string>();
    const logged = new Set<string>();
    let released = 0;
    for (let index = 0; index < claimed.length; index += 1) {
      const row = claimed[index];
      if (!row) continue;
      if (this.live().settleCoalesceMs > 0 && this.store.supersededSettle(row.id)) {
        this.store.markCoalesced(row.id, iso(this.clock));
        continue;
      }
      const label = targetLabel(row.webhookTarget);
      if (blocked.has(label)) {
        this.store.releaseOutbox(row.id);
        released += 1;
        continue;
      }
      const nowMs = this.clock.now();
      if (!this.store.canSend(label, this.live().maxSendsPerHour, nowMs, SEND_WINDOW_MS)) {
        blocked.add(label);
        if (!logged.has(`send:${label}`)) {
          this.logLine("rate limit reached, outbox left pending");
          logged.add(`send:${label}`);
        }
        this.store.releaseOutbox(row.id);
        released += 1;
        continue;
      }
      if (!this.store.canFail(label, FAILURE_SENDS_PER_HOUR, nowMs, SEND_WINDOW_MS)) {
        blocked.add(label);
        if (!logged.has(`fail:${label}`)) {
          this.logLine("failure budget reached, outbox left pending");
          logged.add(`fail:${label}`);
        }
        this.store.releaseOutbox(row.id);
        released += 1;
        continue;
      }
      let body: Wake["body"];
      try {
        body = JSON.parse(row.bodyJson) as Wake["body"];
      } catch {
        this.store.markOutbox(row.id, "failed", iso(this.clock), "bad outbox json");
        continue;
      }
      let result: DeliveryResult | { outcome: "unresolved" };
      try {
        result = await this.deliverWake(row.webhookTarget, body, row.dedupKey);
      } catch (error) {
        for (const pending of claimed.slice(index)) this.store.releaseOutbox(pending.id);
        throw error;
      }
      if (result.outcome === "unresolved") {
        this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${label}`);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
        continue;
      }
      const now = iso(this.clock);
      const retrying =
        result.outcome === "failed" && result.retryable && row.attempts + 1 < this.live().outboxMaxAttempts;
      this.store.transaction(() => {
        if (result.outcome === "accepted") {
          this.store.recordSend(label, this.clock.now());
          this.store.markOutbox(row.id, "accepted", now, null);
          this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "accepted");
          return;
        }
        this.store.recordFailure(label, this.clock.now());
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "failed");
        if (retrying) {
          const delay = outboxDelayMs(row.attempts, result.retryAfterMs);
          const nextAtMs = this.clock.now() + delay;
          this.store.rescheduleOutbox(row.id, now, new Date(nextAtMs).toISOString(), result.error);
          return;
        }
        this.store.markOutbox(row.id, "failed", now, result.error);
      });
    }
    return claimed.length > released;
  }

  async replay(request: Request): Promise<Response> {
    const body = await readJson(request);
    if (!body) return json({ error: "invalid json" }, 400);
    const limit = body.limit === undefined ? 20 : body.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return json({ error: "limit must be an integer from 1 to 100" }, 400);
    }
    const id = body.id === undefined ? undefined : body.id;
    if (id !== undefined && (typeof id !== "number" || !Number.isInteger(id) || id < 1)) {
      return json({ error: "id must be a positive integer" }, 400);
    }
    const dryRun = body.dryRun === true;
    const rows = this.store.failedOutbox(limit, id);
    const items: ReplayItem[] = [];
    let stoppedForRateLimit = false;
    for (const row of rows) {
      const target = targetLabel(row.webhookTarget);
      if (dryRun) {
        items.push({ id: row.id, target, action: "dry-run" });
        continue;
      }
      const nowMs = this.clock.now();
      if (!this.store.canSend(target, this.live().maxSendsPerHour, nowMs, SEND_WINDOW_MS)) {
        this.logLine("rate limit reached, replay left failed");
        stoppedForRateLimit = true;
        continue;
      }
      if (!this.store.canFail(target, FAILURE_SENDS_PER_HOUR, nowMs, SEND_WINDOW_MS)) {
        this.logLine("failure budget reached, replay left failed");
        stoppedForRateLimit = true;
        continue;
      }
      if (row.webhookTarget === null) {
        if (!isChannelConfigured(this.defaultChannel())) {
          this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${target}`);
          this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
          items.push({ id: row.id, target, action: "unresolved" });
          continue;
        }
      } else if (!this.namedTargetReady(row.webhookTarget)) {
        this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${target}`);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
        items.push({ id: row.id, target, action: "unresolved" });
        continue;
      }
      let wakeBody: Wake["body"];
      try {
        wakeBody = JSON.parse(row.bodyJson) as Wake["body"];
      } catch {
        this.store.markOutbox(row.id, "failed", iso(this.clock), "bad outbox json");
        items.push({ id: row.id, target, action: "failed" });
        continue;
      }
      const result = await this.deliverWake(row.webhookTarget, wakeBody, row.dedupKey);
      if (result.outcome === "unresolved") {
        this.store.markOutbox(row.id, "failed", iso(this.clock), `webhook target unresolved: ${target}`);
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, "unresolved");
        items.push({ id: row.id, target, action: "unresolved" });
        continue;
      }
      const now = iso(this.clock);
      this.store.transaction(() => {
        if (result.outcome === "accepted") this.store.recordSend(target, this.clock.now());
        else this.store.recordFailure(target, this.clock.now());
        this.store.markOutbox(row.id, result.outcome === "accepted" ? "accepted" : "failed", now, result.outcome === "accepted" ? null : "delivery failed");
        this.store.setWakeDelivery(row.webhookTarget, row.dedupKey, result.outcome === "accepted" ? "accepted" : "failed");
      });
      items.push({ id: row.id, target, action: result.outcome === "accepted" ? "accepted" : "failed" });
    }
    return json({ items, stoppedForRateLimit });
  }
}
