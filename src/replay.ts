import { postChannelWake, type DeliveryResult } from "./channels.ts";
import type { Clock } from "./clock.ts";
import { iso } from "./clock.ts";
import { defaultChannelConfig, resolveWebhookDelivery, type Config } from "./config.ts";
import type { Wake } from "./domain.ts";
import type { Logger } from "./redact.ts";
import { SEND_WINDOW_MS, type Store } from "./store.ts";
import { postWake, type FetchLike } from "./webhook.ts";

export type ReplayItem = {
  id: number;
  target: string;
  action: "dry-run" | "accepted" | "failed" | "unresolved";
};

export type ReplayResult = {
  items: ReplayItem[];
  stoppedForRateLimit: boolean;
};

function targetLabel(name: string | null): string {
  return name && name.length > 0 ? name : "default";
}

export async function replayFailed(input: {
  store: Store;
  config: Config;
  log: Logger;
  fetchImpl: FetchLike;
  clock: Clock;
  id?: number;
  limit: number;
  dryRun: boolean;
}): Promise<ReplayResult> {
  const rows = input.store.failedOutbox(input.limit, input.id);
  const items: ReplayItem[] = [];
  for (const row of rows) {
    const target = targetLabel(row.webhookTarget);
    if (input.dryRun) {
      items.push({ id: row.id, target, action: "dry-run" });
      continue;
    }
    if (!input.store.canSend(input.config.maxSendsPerHour, input.clock.now(), SEND_WINDOW_MS)) {
      input.log.log("rate limit reached, replay left failed");
      return { items, stoppedForRateLimit: true };
    }
    const claimedAt = iso(input.clock);
    if (!input.store.claimFailedOutbox(row.id, claimedAt)) continue;
    const delivery = resolveWebhookDelivery(input.config, row.webhookTarget);
    if (!delivery) {
      input.store.markOutbox(row.id, "failed", claimedAt, `webhook target unresolved: ${target}`);
      items.push({ id: row.id, target, action: "unresolved" });
      continue;
    }
    let body: Wake["body"];
    try {
      body = JSON.parse(row.bodyJson) as Wake["body"];
    } catch {
      input.store.markOutbox(row.id, "failed", iso(input.clock), "bad outbox json");
      items.push({ id: row.id, target, action: "failed" });
      continue;
    }
    const defaultTarget = row.webhookTarget === null || row.webhookTarget.trim() === "";
    const channel = defaultTarget ? defaultChannelConfig(input.config, delivery) : undefined;
    let result: DeliveryResult;
    try {
      result = channel
        ? await postChannelWake({
            channel,
            body,
            dedupKey: row.dedupKey,
            fetchImpl: input.fetchImpl,
            clock: input.clock,
            log: input.log,
            timeoutMs: input.config.webhookTimeoutMs,
          })
        : await postWake({
            url: delivery.url,
            secret: delivery.secret,
            body,
            dedupKey: row.dedupKey,
            fetchImpl: input.fetchImpl,
            clock: input.clock,
            log: input.log,
            timeoutMs: input.config.webhookTimeoutMs,
          });
    } catch (error) {
      input.store.restoreFailed(row.id, iso(input.clock));
      throw error;
    }
    const now = iso(input.clock);
    const action = result.outcome;
    const detail = result.outcome === "accepted" ? null : result.error || row.lastError || "delivery failed";
    input.store.transaction(() => {
      if (result.outcome === "accepted") input.store.recordSend(input.clock.now());
      input.store.markOutbox(row.id, action, now, detail);
    });
    items.push({ id: row.id, target, action });
  }
  return { items, stoppedForRateLimit: false };
}
