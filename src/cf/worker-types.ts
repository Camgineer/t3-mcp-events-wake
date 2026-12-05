import type { OAuthClientProvider } from "@modelcontextprotocol/client";

import type { Clock } from "../clock.ts";
import type { enrollmentMatches } from "../policy.ts";
import type { PollPage, wakesFromSnapshot } from "../domain.ts";
import type { ListedEventType, PollArguments, PollSelection } from "../protocol.ts";
import type { Logger } from "../redact.ts";
import type { FetchLike } from "../webhook.ts";
import type { CfEnv, CfSqlStorage } from "./cf-types.ts";
import type { CfConfig } from "./config.ts";

export type BridgeSession = {
  listEvents(): Promise<ListedEventType[]>;
  subscribe(params: Record<string, unknown>): Promise<unknown>;
  poll(request: {
    name: PollSelection["pollTypes"][number];
    arguments: PollArguments;
    cursor: string | null;
    maxEvents?: number;
  }): Promise<PollPage>;
  readThread(input: { environmentId: string; threadId: string }): Promise<
    { available: false } | { available: true; view: Parameters<typeof wakesFromSnapshot>[1] }
  >;
  listThreads(input: {
    environmentId: string;
    projectIds: readonly string[];
  }): Promise<
    { available: false } | { available: true; threads: Parameters<typeof enrollmentMatches>[1][] }
  >;
  readEnvironment?: () => Promise<{
    available: boolean;
    environmentId?: string;
    label?: string;
    serverVersion?: string;
  }>;
  close(): Promise<void>;
};

export type SessionFactory = (provider: OAuthClientProvider, config?: CfConfig) => Promise<BridgeSession>;

export type FinishAuth = (
  provider: OAuthClientProvider,
  params: URLSearchParams,
  config?: CfConfig,
) => Promise<void>;

export type SyncResult = {
  ingress: "webhook" | "poll" | "skipped";
  auth: "ok" | "reauth_required";
};

export type RuntimeOptions = {
  sql: CfSqlStorage;
  config?: CfConfig;
  env?: CfEnv;
  fetchImpl: FetchLike;
  clock: Clock;
  sessionFactory: SessionFactory;
  finishAuth?: FinishAuth;
  scheduleAlarm?: (epochMs: number) => void | Promise<void>;
  log?: Logger;
};
