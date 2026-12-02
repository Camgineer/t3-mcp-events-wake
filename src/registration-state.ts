import type { Registration, Wake } from "./domain.ts";
import { activityAfter, type Activity } from "./notice.ts";

export function emptyRegistration(input: {
  environmentId: string;
  threadId: string;
  runId: string | null;
  projectId: string | null;
  title: string | null;
  link: string | null;
  registeredAt: string;
}): Registration {
  return {
    ...input,
    chatId: null,
    conversationId: null,
    sessionId: null,
    replyTo: null,
    webhookTarget: null,
    prWatchEnded: false,
    settledRunId: null,
    lastEventType: null,
    lastEventId: null,
    lastKnownStatus: "unknown",
    lastOutcome: null,
    lastNoticeClass: null,
    snapshotted: false,
  };
}

export function readActivity(stored: string): Activity {
  if (stored === "settled") return "turn_ended";
  if (stored === "running" || stored === "needs_input" || stored === "turn_ended" || stored === "unknown") {
    return stored;
  }
  return "unknown";
}

export function nextRegistration(
  registration: Registration,
  wake: Wake,
  view?: { projectId: string | null; title: string | null; link: string | null },
): Registration {
  const lastOutcome = wake.body.eventType === "thread.run_settled" ? wake.body.outcome : registration.lastOutcome;
  let settledRunId = registration.settledRunId;
  let prWatchEnded = registration.prWatchEnded;
  if (wake.body.eventType === "thread.run_settled") {
    if (settledRunId !== wake.body.runId) prWatchEnded = false;
    settledRunId = wake.body.runId;
  } else if (wake.body.eventType === "thread.needs_input") {
    settledRunId = null;
  } else if (wake.body.eventType === "pr.watch_wake" && wake.body.watchEnded) {
    prWatchEnded = true;
  }
  return {
    ...registration,
    projectId: view?.projectId ?? wake.body.projectId ?? registration.projectId,
    title: view?.title ?? registration.title,
    link: view?.link ?? registration.link,
    lastEventType: wake.body.eventType,
    lastEventId: wake.body.eventId,
    lastKnownStatus: activityAfter(registration.lastKnownStatus, wake.body.notice),
    lastOutcome,
    lastNoticeClass: wake.body.notice.class,
    snapshotted: true,
    settledRunId,
    prWatchEnded,
  };
}

export function runningRegistration(registration: Registration, view: {
  projectId: string | null;
  title: string | null;
  link: string | null;
}): Registration {
  return {
    ...registration,
    projectId: view.projectId ?? registration.projectId,
    title: view.title ?? registration.title,
    link: view.link ?? registration.link,
    lastKnownStatus:
      registration.lastKnownStatus === "unknown" ? "running" : registration.lastKnownStatus,
    snapshotted: true,
    settledRunId: null,
  };
}
