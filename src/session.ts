import type { PollPage, ThreadListItem, ThreadReadView } from "./domain.ts";
import type { PollRequest, PollSelection } from "./protocol.ts";

export class ReauthRequiredError extends Error {
  readonly status: 401 | 403;
  constructor(status: 401 | 403) {
    super("re-authorization is required");
    this.name = "ReauthRequiredError";
    this.status = status;
  }
}

export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientError";
  }
}

export class StaleCursorError extends Error {
  constructor() {
    super("cursor expired");
    this.name = "StaleCursorError";
  }
}

export type ThreadReadResult =
  | { available: false }
  | { available: true; view: ThreadReadView };

export type ThreadListResult =
  | { available: false }
  | { available: true; threads: ThreadListItem[] };

export type EventsSession = {
  assertReady(): Promise<PollSelection>;
  poll(request: PollRequest): Promise<PollPage>;
  readThread(input: { environmentId: string; threadId: string }): Promise<ThreadReadResult>;
  listThreads(input: { environmentId: string; projectIds: readonly string[] }): Promise<ThreadListResult>;
  close(): Promise<void>;
};

export function isStaleCursorMessage(message: string): boolean {
  return /cursor/i.test(message) && /(expired|stale|unknown|invalid|rejected)/i.test(message);
}
