import { iso, type Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import {
  matchRegistration,
  parseOccurrence,
  wakesFromSnapshot,
  wakeFromOccurrence,
  WATCHED_EVENT_TYPES,
  type Registration,
  type Wake,
  type WatchedEventType,
} from "./domain.ts";
import type { PollArguments } from "./protocol.ts";
import { writeRegistry } from "./registry.ts";
import type { Logger } from "./redact.ts";
import {
  ReauthRequiredError,
  StaleCursorError,
  TransientError,
  type EventsSession,
} from "./session.ts";
import { applyWakeToRegistration, runningRegistration, type Store } from "./store.ts";
import { postWake, type FetchLike } from "./webhook.ts";

type LoopInput = {
  config: Config;
  session: EventsSession;
  store: Store;
  clock: Clock;
  log: Logger;
  fetchImpl: FetchLike;
};

const HOUR_MS = 3_600_000;
const MAX_TRANSIENT_ATTEMPTS = 5;
const MAX_HAS_MORE = 20;

function pollArguments(config: Config, registrations: readonly Registration[]): PollArguments {
  const threadIds = [...new Set(registrations.map((registration) => registration.threadId))];
  const projectIds = [
    ...new Set(
      registrations
        .map((registration) => registration.projectId)
        .filter((projectId): projectId is string => projectId !== null),
    ),
  ];
  return {
    threadIds,
    projectIds,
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

async function pollOnce(
  session: EventsSession,
  request: Parameters<EventsSession["poll"]>[0],
  clock: Clock,
  log: Logger,
): Promise<Awaited<ReturnType<EventsSession["poll"]>>> {
  let delay = 500;
  for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    try {
      return await session.poll(request);
    } catch (error) {
      if (error instanceof ReauthRequiredError || error instanceof StaleCursorError) throw error;
      if (!(error instanceof TransientError) || attempt === MAX_TRANSIENT_ATTEMPTS) throw error;
      log.log(`poll transient attempt=${attempt} type=${request.name}`);
      await clock.sleep(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
  throw new TransientError("poll retries exhausted");
}

export async function runCycles(input: LoopInput & { maxCycles: number }): Promise<void> {
  const { config, session, store, clock, log } = input;
  await session.assertReady();
  const cooled = new Set<string>();
  for (let cycle = 0; cycle < input.maxCycles; cycle += 1) {
    const registrations = store.listRegistrations();
    if (!store.isBootstrapped()) {
      await compensate(input, registrations, true, cooled);
      store.transaction(() => store.setBootstrapped(iso(clock)));
    }
    const fresh = store.listRegistrations().filter((registration) => !registration.snapshotted);
    if (fresh.length > 0) await compensate(input, fresh, true, cooled);
    let waitMs = config.pollIntervalMs;
    const argumentsObject = pollArguments(config, store.listRegistrations());
    for (const eventType of WATCHED_EVENT_TYPES) {
      let cursor = store.getCursor(eventType);
      for (let pageIndex = 0; pageIndex < MAX_HAS_MORE; pageIndex += 1) {
        let page;
        try {
          page = await pollOnce(
            session,
            {
              name: eventType,
              arguments: argumentsObject,
              cursor,
              maxEvents: config.pollMaxEvents,
              ...(config.pollMaxAgeMs === null ? {} : { maxAgeMs: config.pollMaxAgeMs }),
            },
            clock,
            log,
          );
        } catch (error) {
          if (error instanceof StaleCursorError) {
            log.log(`stale cursor type=${eventType}`);
            await compensate(input, store.listRegistrations(), false, cooled);
            page = await pollOnce(
              session,
              {
                name: eventType,
                arguments: argumentsObject,
                cursor: null,
                maxEvents: config.pollMaxEvents,
              },
              clock,
              log,
            );
          } else {
            throw error;
          }
        }
        if (page.truncated) {
          log.log(`truncated type=${eventType}`);
          await compensate(input, store.listRegistrations(), false, cooled);
        }
        const now = iso(clock);
        const current = store.listRegistrations();
        const accepted = store.transaction(() => {
          const wakes = collectEventWakes(config, current, eventType, page.events);
          const stored: Wake[] = [];
          for (const wake of wakes) {
            if (store.acceptWake(wake, now)) stored.push(wake);
          }
          store.saveCursor(eventType, page.cursor, now);
          store.notePoll(now);
          for (const wake of stored) remember(store, current, wake);
          return stored.length;
        });
        publish(config, store, now);
        log.log(
          `poll type=${eventType} events=${page.events.length} accepted=${accepted} hasMore=${page.hasMore} truncated=${page.truncated}`,
        );
        await drain(input, cooled);
        cursor = page.cursor;
        const delay = waitFor(page.nextPollMs, config, page.hasMore);
        if (page.hasMore) {
          if (delay > 0) await clock.sleep(delay);
          continue;
        }
        waitMs = delay;
        break;
      }
    }
    await clock.sleep(waitMs);
  }
}

function collectEventWakes(
  config: Config,
  registrations: readonly Registration[],
  eventType: WatchedEventType,
  events: { eventId: string; timestamp: string; data: unknown }[],
): Wake[] {
  const wakes: Wake[] = [];
  for (const event of events) {
    const occurrence = parseOccurrence(eventType, {
      eventId: event.eventId,
      timestamp: event.timestamp,
      name: eventType,
      data: event.data,
    });
    if (!occurrence) continue;
    if (occurrence.isSubagentChild && !config.includeSubagentChildren) continue;
    const registration = matchRegistration(
      registrations,
      config.whitelist,
      occurrence.threadId,
      occurrence.runId,
    );
    if (!registration) continue;
    wakes.push(wakeFromOccurrence(occurrence, registration));
  }
  return wakes;
}

async function compensate(
  input: LoopInput,
  registrations: readonly Registration[],
  onlyUnsnapshotted: boolean,
  cooled: Set<string>,
): Promise<void> {
  const now = iso(input.clock);
  const updates: Registration[] = [];
  const wakes: Wake[] = [];
  for (const registration of registrations) {
    if (onlyUnsnapshotted && registration.snapshotted) continue;
    if (
      input.config.whitelist.environmentIds.length > 0 &&
      !input.config.whitelist.environmentIds.includes(registration.environmentId)
    ) {
      continue;
    }
    const read = await input.session.readThread({
      environmentId: registration.environmentId,
      threadId: registration.threadId,
    });
    if (!read.available) {
      input.log.log("thread snapshot skipped, t3_thread_read is unavailable");
      continue;
    }
    const found = wakesFromSnapshot(registration, read.view, now);
    if (found.length === 0) {
      updates.push(runningRegistration(registration, read.view));
    } else {
      let next = registration;
      for (const wake of found) {
        wakes.push(wake);
        next = applyWakeToRegistration(next, wake, read.view);
      }
      updates.push(next);
    }
  }
  input.store.transaction(() => {
    for (const wake of wakes) input.store.acceptWake(wake, now);
    for (const registration of updates) input.store.upsertRegistration(registration);
  });
  publish(input.config, input.store, now);
  await drain(input, cooled);
}

function remember(store: Store, registrations: readonly Registration[], wake: Wake): void {
  const registration = registrations.find(
    (item) =>
      item.threadId === wake.body.threadId &&
      item.environmentId === wake.body.environmentId &&
      (item.runId === null || item.runId === wake.body.runId),
  );
  if (!registration) return;
  store.upsertRegistration(applyWakeToRegistration(registration, wake));
}

function publish(config: Config, store: Store, now: string): void {
  writeRegistry(config.registryPath, store.listRegistrations(), now);
}

async function drain(input: LoopInput, cooled: Set<string>): Promise<void> {
  const pending = input.store.pendingOutbox(100);
  for (const row of pending) {
    if (cooled.has(row.dedupKey)) continue;
    const since = input.clock.now() - HOUR_MS;
    if (input.store.countSendsSince(since) >= input.config.maxSendsPerHour) {
      input.log.log("rate limit reached, outbox left pending");
      return;
    }
    cooled.add(row.dedupKey);
    let body;
    try {
      body = JSON.parse(row.bodyJson) as Wake["body"];
    } catch {
      input.store.markOutbox(row.id, "failed", iso(input.clock), "bad outbox json");
      continue;
    }
    const result = await postWake({
      url: input.config.webhookUrl,
      secret: input.config.webhookSecret,
      body,
      fetchImpl: input.fetchImpl,
      clock: input.clock,
      log: input.log,
    });
    const now = iso(input.clock);
    input.store.transaction(() => {
      input.store.recordSend(input.clock.now());
      input.store.markOutbox(row.id, result, now, result === "accepted" ? null : "delivery failed");
    });
  }
}
