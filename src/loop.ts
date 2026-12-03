import { noteAuth } from "./auth-state.ts";
import { postChannelWake } from "./channels.ts";
import { iso, type Clock } from "./clock.ts";
import { defaultChannelConfig, resolveWebhookDelivery, type Config } from "./config.ts";
import {
  allows,
  ingestEvent,
  wakesFromSnapshot,
  type Registration,
  type Wake,
  type Whitelist,
} from "./domain.ts";
import {
  enrollmentConfigured,
  enrollmentMatches,
  enrollmentVisible,
  selectWebhookTargetName,
  shouldAutoUnregister,
  withRouting,
} from "./policy.ts";
import type { PollArguments, PollSelection } from "./protocol.ts";
import { writeRegistry } from "./registry.ts";
import type { Logger } from "./redact.ts";
import {
  ReauthRequiredError,
  StaleCursorError,
  TransientError,
  type EventsSession,
} from "./session.ts";
import { emptyRegistration, nextRegistration, runningRegistration, SEND_WINDOW_MS, type Store } from "./store.ts";
import { outboxDelayMs, postWake, type FetchLike, type PostWakeResult } from "./webhook.ts";

type LoopInput = {
  config: Config;
  session: EventsSession;
  store: Store;
  clock: Clock;
  log: Logger;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  reconnect?: () => Promise<EventsSession>;
};

const HOUR_MS = SEND_WINDOW_MS;
const MAX_TRANSIENT_ATTEMPTS = 5;
const MAX_HAS_MORE = 20;
const COOL_MAX_ENTRIES = 4_096;
const RECONNECT_MAX_DELAY_MS = 30_000;
const PRUNE_INTERVAL_MS = 3_600_000;
const OUTBOX_LEASE_MS = 300_000;

type CycleState = {
  lastAutoEnrollAt?: number;
  lastPruneAt?: number;
};

export type WakeCooldown = {
  has(key: string, now: number): boolean;
  add(key: string, now: number): void;
};

export function createWakeCooldown(ttlMs = HOUR_MS, maxEntries = COOL_MAX_ENTRIES): WakeCooldown {
  const entries = new Map<string, number>();
  return {
    has(key, now) {
      const until = entries.get(key);
      if (until === undefined) return false;
      if (until <= now) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    add(key, now) {
      for (const [existing, until] of entries) {
        if (until <= now) entries.delete(existing);
      }
      if (entries.has(key)) entries.delete(key);
      entries.set(key, now + ttlMs);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
  };
}

export function pollArguments(config: Config, registrations: readonly Registration[]): PollArguments {
  const threadIds = [...new Set(registrations.map((registration) => registration.threadId))];
  const everyProject =
    registrations.length > 0 && registrations.every((registration) => registration.projectId !== null);
  const projectIds = everyProject
    ? [
        ...new Set(
          registrations
            .map((registration) => registration.projectId)
            .filter((projectId): projectId is string => projectId !== null),
        ),
      ]
    : undefined;
  return {
    threadIds,
    ...(projectIds && projectIds.length > 0 ? { projectIds } : {}),
    workflowRunIds: config.workflowRunIds,
    includeSubagentChildren: config.includeSubagentChildren ? true : undefined,
  };
}

function waitFor(pageMs: number | null, config: Config, hasMore: boolean): number {
  if (hasMore) {
    if (pageMs !== null && pageMs > 0 && pageMs <= 250) {
      return Math.max(pageMs, Math.min(config.pollMinIntervalMs, pageMs));
    }
    return 0;
  }
  const advised = pageMs ?? config.pollIntervalMs;
  return Math.max(advised, config.pollMinIntervalMs);
}

function allowsSnapshotRead(whitelist: Whitelist, registration: Registration): boolean {
  const environmentAndThread = allows({ ...whitelist, runIds: [] }, registration, registration.runId);
  if (!environmentAndThread) return false;
  if (registration.runId === null) return true;
  return allows(whitelist, registration, registration.runId);
}

function noteReady(ready: PollSelection, log: Logger): void {
  for (const name of ready.unknownNames) {
    log.log(`unknown event type=${name} not forwarded`);
  }
}

async function pollOnce(
  session: EventsSession,
  request: Parameters<EventsSession["poll"]>[0],
  clock: Clock,
  log: Logger,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<EventsSession["poll"]>>> {
  let delay = 500;
  for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new TransientError("aborted");
    try {
      return await session.poll(request);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof ReauthRequiredError || error instanceof StaleCursorError) throw error;
      if (!(error instanceof TransientError) || attempt === MAX_TRANSIENT_ATTEMPTS) throw error;
      log.log(`poll transient attempt=${attempt} type=${request.name}`);
      await clock.sleep(delay, signal);
      delay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
    }
  }
  throw new TransientError("poll retries exhausted");
}

async function reopen(
  input: LoopInput,
  current: EventsSession,
): Promise<{ session: EventsSession; ready: PollSelection }> {
  const reconnect = input.reconnect;
  if (!reconnect) throw new TransientError("session reconnect is not configured");
  let delay = 1_000;
  let active = current;
  for (;;) {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error ? input.signal.reason : new TransientError("aborted");
    }
    await active.close().catch(() => undefined);
    try {
      const next = await reconnect();
      active = next;
      const ready = await next.assertReady();
      return { session: next, ready };
    } catch (error) {
      if (input.signal?.aborted) throw error;
      if (error instanceof ReauthRequiredError) throw error;
      if (!(error instanceof TransientError)) throw error;
      input.log.log(`reconnect transient delayMs=${delay}`);
      await input.clock.sleep(delay, input.signal);
      delay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
    }
  }
}

function sameRegistration(left: Registration, right: Registration): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.runId === right.runId
  );
}

export async function runCycles(input: LoopInput & { maxCycles: number }): Promise<void> {
  try {
    await runCyclesBody(input);
  } catch (error) {
    if (input.signal?.aborted) return;
    throw error;
  }
}

async function runCyclesBody(input: LoopInput & { maxCycles: number }): Promise<void> {
  const { config, store, clock, log } = input;
  if (input.signal?.aborted) return;
  let session = input.session;
  let ready: PollSelection;
  try {
    ready = await session.assertReady();
  } catch (error) {
    if (input.signal?.aborted) return;
    if (error instanceof TransientError && input.reconnect) {
      const opened = await reopen(input, session);
      session = opened.session;
      ready = opened.ready;
    } else {
      throw error;
    }
  }
  noteReady(ready, log);
  noteAuth(store, { kind: "ok" });
  let pollTypes = ready.pollTypes;
  let watchMode = ready.watch;
  let notedListSkip = false;
  const cooled = createWakeCooldown();
  const cycleState: CycleState = {};
  for (let cycle = 0; cycle < input.maxCycles; cycle += 1) {
    if (input.signal?.aborted) return;
    await autoEnroll(input, session, cycleState, () => {
      if (notedListSkip) return;
      notedListSkip = true;
      log.log("auto-enroll skipped, t3_thread_list is unavailable");
    });
    pruneIfDue(input, cycleState);
    if (input.signal?.aborted) return;
    if (store.listRegistrations().length === 0) {
      await drain(input, cooled);
      await clock.sleep(config.pollIntervalMs, input.signal);
      continue;
    }
    const registrations = store.listRegistrations();
    if (!store.isBootstrapped()) {
      await compensate(input, registrations, true, cooled, session, watchMode);
      if (input.signal?.aborted) return;
      store.transaction(() => store.setBootstrapped(iso(clock)));
    }
    const fresh = store.listRegistrations().filter((registration) => !registration.snapshotted);
    if (fresh.length > 0) {
      await compensate(input, fresh, true, cooled, session, watchMode);
      if (input.signal?.aborted) return;
    }
    let waitMs = config.pollIntervalMs;
    const argumentsObject = pollArguments(config, store.listRegistrations());
    for (const eventType of pollTypes) {
      let cursor = store.getCursor(eventType);
      for (let pageIndex = 0; pageIndex < MAX_HAS_MORE; pageIndex += 1) {
        if (input.signal?.aborted) return;
        const page = await readPage(input, session, eventType, argumentsObject, cursor, cooled, (next) => {
          session = next.session;
          pollTypes = next.ready.pollTypes;
          watchMode = next.ready.watch;
        }, () => watchMode);
        if (page === undefined) return;
        if (page.truncated) {
          log.log(`truncated type=${eventType}`);
          await compensate(input, store.listRegistrations(), false, cooled, session, watchMode);
        }
        const now = iso(clock);
        const current = store.listRegistrations();
        const found: Array<{ wake: Wake; registration: Registration }> = [];
        for (const event of page.events) {
          const ingress = ingestEvent({
            claimedType: eventType,
            event,
            registrations: current,
            whitelist: config.whitelist,
            includeSubagentChildren: config.includeSubagentChildren,
          });
          if (ingress.disposition === "unknown") {
            log.log(`unknown event type=${ingress.eventType} thread=${ingress.threadId} not forwarded`);
            continue;
          }
          if (ingress.disposition === "wake") {
            found.push({ wake: ingress.wake, registration: ingress.registration });
          }
        }
        const accepted = store.transaction(() => {
          const rows = current.slice();
          let count = 0;
          for (const item of found) {
            const index = rows.findIndex((row) => sameRegistration(row, item.registration));
            const registration = index >= 0 ? rows[index] : item.registration;
            if (!registration) continue;
            const routed = withRouting(item.wake, registration);
            if (!store.acceptWake(routed, now, targetFor(config, registration, routed.body.projectId))) continue;
            const next = nextRegistration(registration, item.wake);
            store.upsertRegistration(next);
            retireIfDone(store, config, next, watchMode, log, now);
            if (index >= 0) rows[index] = next;
            count += 1;
          }
          store.saveCursor(eventType, page.cursor, now);
          store.notePoll(now);
          return count;
        });
        publish(config, store, now);
        log.log(
          `poll type=${eventType} events=${page.events.length} accepted=${accepted} hasMore=${page.hasMore} truncated=${page.truncated}`,
        );
        await drain(input, cooled);
        cursor = page.cursor;
        const delay = waitFor(page.nextPollMs, config, page.hasMore);
        if (page.hasMore) {
          if (delay > 0) await clock.sleep(delay, input.signal);
          continue;
        }
        waitMs = delay;
        break;
      }
    }
    await clock.sleep(waitMs, input.signal);
  }
}

async function readPage(
  input: LoopInput,
  session: EventsSession,
  eventType: Parameters<EventsSession["poll"]>[0]["name"],
  argumentsObject: PollArguments,
  cursor: string | null,
  cooled: WakeCooldown,
  replace: (opened: { session: EventsSession; ready: PollSelection }) => void,
  watchOf: () => PollSelection["watch"],
): Promise<Awaited<ReturnType<EventsSession["poll"]>> | undefined> {
  let current = session;
  let requestCursor = cursor;
  let recoveredStale = false;
  const { config, clock, log } = input;
  for (;;) {
    if (input.signal?.aborted) return undefined;
    try {
      return await pollOnce(
        current,
        {
          name: eventType,
          arguments: argumentsObject,
          cursor: requestCursor,
          maxEvents: config.pollMaxEvents,
          ...(recoveredStale || config.pollMaxAgeMs === null ? {} : { maxAgeMs: config.pollMaxAgeMs }),
        },
        clock,
        log,
        input.signal,
      );
    } catch (error) {
      if (input.signal?.aborted) return undefined;
      if (error instanceof StaleCursorError && !recoveredStale) {
        recoveredStale = true;
        requestCursor = null;
        log.log(`stale cursor type=${eventType}`);
        await compensate(input, input.store.listRegistrations(), false, cooled, current, watchOf());
        continue;
      }
      if (error instanceof TransientError && input.reconnect) {
        const opened = await reopen(input, current);
        current = opened.session;
        replace(opened);
        noteReady(opened.ready, log);
        continue;
      }
      throw error;
    }
  }
}

function targetFor(config: Config, registration: Registration, projectId: string | null): string | null {
  return selectWebhookTargetName({
    registrationTarget: registration.webhookTarget,
    projectId: projectId ?? registration.projectId,
    environmentId: registration.environmentId,
    byProject: config.webhookTargetByProject,
    byEnvironment: config.webhookTargetByEnvironment,
  });
}

function retireIfDone(
  store: Store,
  config: Config,
  registration: Registration,
  watch: PollSelection["watch"],
  log: Logger,
  retiredAt: string,
): void {
  if (!shouldAutoUnregister({ enabled: config.autoUnregister, registration, watch })) return;
  store.removeRegistration(registration.environmentId, registration.threadId, registration.runId);
  store.recordRetiredThread(
    registration.environmentId,
    registration.threadId,
    registration.settledRunId,
    retiredAt,
  );
  log.log(`auto-unregister thread=${registration.threadId}`);
}

function pruneIfDue(input: LoopInput, state: CycleState): void {
  const now = input.clock.now();
  if (state.lastPruneAt !== undefined && now - state.lastPruneAt < PRUNE_INTERVAL_MS) return;
  state.lastPruneAt = now;
  const before = new Date(now - input.config.retentionDays * 86_400_000).toISOString();
  input.store.pruneHistory(before);
}

async function autoEnroll(
  input: LoopInput,
  session: EventsSession,
  state: CycleState,
  noteSkip: () => void,
): Promise<void> {
  const rules = input.config.enrollment;
  if (!enrollmentConfigured(rules)) return;
  const nowMs = input.clock.now();
  if (
    state.lastAutoEnrollAt !== undefined &&
    nowMs - state.lastAutoEnrollAt < input.config.autoEnrollIntervalMs
  ) {
    return;
  }
  state.lastAutoEnrollAt = nowMs;
  let listed;
  try {
    listed = await session.listThreads({
      environmentId: input.config.environmentId,
      projectIds: rules.projectIds,
    });
  } catch (error) {
    if (error instanceof ReauthRequiredError) throw error;
    if (input.signal?.aborted) throw error;
    noteSkip();
    return;
  }
  if (!listed.available) {
    noteSkip();
    return;
  }
  const existing = input.store.listRegistrations();
  const now = iso(input.clock);
  let added = 0;
  input.store.transaction(() => {
    for (const thread of listed.threads) {
      const environmentId = thread.environmentId || input.config.environmentId;
      const candidate = { ...thread, environmentId };
      if (!environmentId || !candidate.threadId) continue;
      if (!enrollmentMatches(rules, candidate) || !enrollmentVisible(input.config.whitelist, candidate)) continue;
      const already = existing.some(
        (row) => row.environmentId === environmentId && row.threadId === candidate.threadId,
      );
      if (already) continue;
      const retired = input.store.getRetiredThread(environmentId, candidate.threadId);
      if (retired) {
        const latest = candidate.latestRunId;
        if (latest && latest !== retired.retiredRunId) {
          input.store.clearRetiredThread(environmentId, candidate.threadId);
        } else {
          continue;
        }
      }
      input.store.upsertRegistration(
        emptyRegistration({
          environmentId,
          threadId: candidate.threadId,
          runId: null,
          projectId: candidate.projectId,
          title: candidate.title,
          link: candidate.link,
          registeredAt: now,
        }),
      );
      added += 1;
    }
  });
  if (added > 0) {
    input.log.log(`auto-enroll added=${added}`);
    publish(input.config, input.store, now);
  }
}

async function compensate(
  input: LoopInput,
  registrations: readonly Registration[],
  onlyUnsnapshotted: boolean,
  cooled: WakeCooldown,
  session: EventsSession,
  watch: PollSelection["watch"],
): Promise<void> {
  const now = iso(input.clock);
  const updates: Registration[] = [];
  const queued: Array<{ wake: Wake; target: string | null }> = [];
  for (const registration of registrations) {
    if (input.signal?.aborted) return;
    if (onlyUnsnapshotted && registration.snapshotted) continue;
    if (!allowsSnapshotRead(input.config.whitelist, registration)) continue;
    const read = await session.readThread({
      environmentId: registration.environmentId,
      threadId: registration.threadId,
    });
    if (!read.available) {
      input.log.log("thread snapshot skipped, t3_thread_read is unavailable");
      continue;
    }
    const found = wakesFromSnapshot(registration, read.view, now);
    const visible = found.filter((wake) =>
      allows(input.config.whitelist, registration, wake.body.runId),
    );
    if (visible.length === 0) {
      if (found.length === 0) updates.push(runningRegistration(registration, read.view));
      continue;
    }
    let next = registration;
    for (const wake of visible) {
      const routed = withRouting(wake, registration);
      queued.push({ wake: routed, target: targetFor(input.config, registration, routed.body.projectId) });
      next = nextRegistration(next, wake, read.view);
    }
    updates.push(next);
  }
  input.store.transaction(() => {
    for (const item of queued) input.store.acceptWake(item.wake, now, item.target);
    for (const registration of updates) {
      input.store.upsertRegistration(registration);
      retireIfDone(input.store, input.config, registration, watch, input.log, now);
    }
  });
  publish(input.config, input.store, now);
  await drain(input, cooled);
}

function publish(config: Config, store: Store, now: string): void {
  writeRegistry(config.registryPath, store.listRegistrations(), now);
}

function releaseClaimed(store: Store, rows: ReadonlyArray<{ id: number }>): void {
  for (const row of rows) store.releaseOutbox(row.id);
}

async function drain(input: LoopInput, cooled: WakeCooldown): Promise<void> {
  const claimed = input.store.claimPendingOutbox(100, iso(input.clock), OUTBOX_LEASE_MS);
  for (let index = 0; index < claimed.length; index += 1) {
    const row = claimed[index];
    if (!row) continue;
    if (input.signal?.aborted) {
      releaseClaimed(input.store, claimed.slice(index));
      return;
    }
    if (cooled.has(row.dedupKey, input.clock.now())) {
      input.store.releaseOutbox(row.id);
      continue;
    }
    if (!input.store.canSend(input.config.maxSendsPerHour, input.clock.now(), HOUR_MS)) {
      input.log.log("rate limit reached, outbox left pending");
      releaseClaimed(input.store, claimed.slice(index));
      return;
    }
    let body;
    try {
      body = JSON.parse(row.bodyJson) as Wake["body"];
    } catch {
      input.store.markOutbox(row.id, "failed", iso(input.clock), "bad outbox json");
      continue;
    }
    const delivery = resolveWebhookDelivery(input.config, row.webhookTarget);
    if (!delivery) {
      const label = row.webhookTarget && row.webhookTarget.length > 0 ? row.webhookTarget : "default";
      input.store.markOutbox(row.id, "failed", iso(input.clock), `webhook target unresolved: ${label}`);
      continue;
    }
    const defaultTarget = row.webhookTarget === null || row.webhookTarget.trim() === "";
    const channel = defaultTarget ? defaultChannelConfig(input.config, delivery) : undefined;
    let result: PostWakeResult;
    try {
      if (channel) {
        result = await postChannelWake({
          channel,
          body,
          dedupKey: row.dedupKey,
          fetchImpl: input.fetchImpl,
          clock: input.clock,
          log: input.log,
          timeoutMs: input.config.webhookTimeoutMs,
        });
      } else {
        result = await postWake({
          url: delivery.url,
          secret: delivery.secret,
          body,
          dedupKey: row.dedupKey,
          fetchImpl: input.fetchImpl,
          clock: input.clock,
          log: input.log,
          timeoutMs: input.config.webhookTimeoutMs,
          signal: input.signal,
        });
      }
    } catch (error) {
      releaseClaimed(input.store, claimed.slice(index));
      throw error;
    }
    const now = iso(input.clock);
    const retrying =
      result.outcome === "failed" &&
      result.retryable &&
      row.attempts + 1 < input.config.outboxMaxAttempts;
    if (!retrying) cooled.add(row.dedupKey, input.clock.now());
    input.store.transaction(() => {
      input.store.recordSend(input.clock.now());
      if (result.outcome === "accepted") {
        input.store.markOutbox(row.id, "accepted", now, null);
        return;
      }
      if (retrying) {
        const delay = outboxDelayMs(row.attempts, result.retryAfterMs);
        const nextAttemptAt = new Date(input.clock.now() + delay).toISOString();
        input.store.rescheduleOutbox(row.id, now, nextAttemptAt, result.error);
        return;
      }
      input.store.markOutbox(row.id, "failed", now, result.error);
    });
  }
}
