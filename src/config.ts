import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import type { Whitelist } from "./domain.ts";

export type Config = {
  t3McpUrl: string;
  oauthTokenPath: string;
  oauthCallbackPort: number;
  oauthRedirectUrl: string;
  oauthTimeoutMs: number;
  webhookUrl: string;
  webhookSecret: string;
  databasePath: string;
  registryPath: string;
  environmentId: string;
  whitelist: Whitelist;
  workflowRunIds: string[];
  pollIntervalMs: number;
  pollMinIntervalMs: number;
  pollMaxEvents: number;
  pollMaxAgeMs: number | null;
  includeSubagentChildren: boolean;
  maxSendsPerHour: number;
  mcpRequestTimeoutMs: number;
  webhookTimeoutMs: number;
};

export type ConfigEnv = Record<string, string | undefined>;

function list(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function integer(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`expected an integer, received ${value}`);
  }
  return parsed;
}

function flag(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "yes";
}

function resolvePath(cwd: string, value: string): string {
  return isAbsolute(value) ? value : join(cwd, value);
}

function readSecretFile(cwd: string, value: string): string {
  const path = resolvePath(cwd, value);
  return readFileSync(path, "utf8").trim();
}

function secretFilePath(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = integer(value, fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`expected a positive integer, received ${parsed}`);
  }
  return parsed;
}

type FileConfig = {
  t3McpUrl?: string;
  oauthTokenPath?: string;
  oauthCallbackPort?: number;
  oauthRedirectUrl?: string;
  oauthTimeoutMs?: number;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookSecretFile?: string | null;
  databasePath?: string;
  registryPath?: string;
  environmentId?: string;
  whitelistEnvironmentIds?: string[];
  whitelistThreadIds?: string[];
  whitelistRunIds?: string[];
  workflowRunIds?: string[];
  pollIntervalMs?: number;
  pollMinIntervalMs?: number;
  pollMaxEvents?: number;
  pollMaxAgeMs?: number | null;
  includeSubagentChildren?: boolean;
  maxSendsPerHour?: number;
  mcpRequestTimeoutMs?: number;
  webhookTimeoutMs?: number;
};

function readFileConfig(cwd: string, configPath: string | undefined): FileConfig {
  if (!configPath) return {};
  const path = resolvePath(cwd, configPath);
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("CONFIG_PATH must be a JSON object");
  }
  return parsed as FileConfig;
}

function firstString(
  envValue: string | undefined,
  fileValue: string | undefined,
  fallback: string,
): string {
  if (envValue !== undefined && envValue !== "") return envValue;
  if (fileValue !== undefined && fileValue !== "") return fileValue;
  return fallback;
}

export function loadConfig(env: ConfigEnv, options?: { cwd?: string }): Config {
  const cwd = options?.cwd ?? process.cwd();
  const file = readFileConfig(cwd, env.CONFIG_PATH);
  const webhookFromEnv = env.GROK_BOT_WEBHOOK_SECRET;
  const secretFile = secretFilePath(env.GROK_BOT_WEBHOOK_SECRET_FILE ?? file.webhookSecretFile);
  let webhookSecret = "";
  if (webhookFromEnv !== undefined && webhookFromEnv !== "") {
    webhookSecret = webhookFromEnv;
  } else if (secretFile) {
    webhookSecret = readSecretFile(cwd, secretFile);
  } else if (file.webhookSecret) {
    webhookSecret = file.webhookSecret;
  }
  const environmentFromFile = file.whitelistEnvironmentIds ?? [];
  const threadsFromFile = file.whitelistThreadIds ?? [];
  const runsFromFile = file.whitelistRunIds ?? [];
  const workflowsFromFile = file.workflowRunIds ?? [];
  const pollMaxAge =
    env.POLL_MAX_AGE_MS !== undefined && env.POLL_MAX_AGE_MS !== ""
      ? integer(env.POLL_MAX_AGE_MS, 0)
      : (file.pollMaxAgeMs ?? null);
  return {
    t3McpUrl: firstString(env.T3_MCP_URL, file.t3McpUrl, ""),
    oauthTokenPath: resolvePath(
      cwd,
      firstString(env.OAUTH_TOKEN_PATH, file.oauthTokenPath, join("data", "oauth-tokens.json")),
    ),
    oauthCallbackPort: integer(
      env.OAUTH_CALLBACK_PORT,
      file.oauthCallbackPort ?? 8787,
    ),
    oauthRedirectUrl: firstString(
      env.OAUTH_REDIRECT_URL,
      file.oauthRedirectUrl,
      `http://127.0.0.1:${integer(env.OAUTH_CALLBACK_PORT, file.oauthCallbackPort ?? 8787)}/callback`,
    ),
    oauthTimeoutMs: integer(env.OAUTH_TIMEOUT_MS, file.oauthTimeoutMs ?? 600_000),
    webhookUrl: firstString(env.GROK_BOT_WEBHOOK_URL, file.webhookUrl, ""),
    webhookSecret,
    databasePath: resolvePath(
      cwd,
      firstString(env.DATABASE_PATH, file.databasePath, join("data", "wake.sqlite")),
    ),
    registryPath: resolvePath(
      cwd,
      firstString(env.REGISTRY_PATH, file.registryPath, join("data", "registry.json")),
    ),
    environmentId: firstString(env.ENVIRONMENT_ID, file.environmentId, ""),
    whitelist: {
      environmentIds:
        env.WHITELIST_ENVIRONMENT_IDS !== undefined
          ? list(env.WHITELIST_ENVIRONMENT_IDS)
          : environmentFromFile,
      threadIds:
        env.WHITELIST_THREAD_IDS !== undefined ? list(env.WHITELIST_THREAD_IDS) : threadsFromFile,
      runIds: env.WHITELIST_RUN_IDS !== undefined ? list(env.WHITELIST_RUN_IDS) : runsFromFile,
    },
    workflowRunIds:
      env.WORKFLOW_RUN_IDS !== undefined ? list(env.WORKFLOW_RUN_IDS) : workflowsFromFile,
    pollIntervalMs: integer(env.POLL_INTERVAL_MS, file.pollIntervalMs ?? 3000),
    pollMinIntervalMs: integer(env.POLL_MIN_INTERVAL_MS, file.pollMinIntervalMs ?? 1000),
    pollMaxEvents: integer(env.POLL_MAX_EVENTS, file.pollMaxEvents ?? 50),
    pollMaxAgeMs: pollMaxAge,
    includeSubagentChildren:
      env.INCLUDE_SUBAGENT_CHILDREN !== undefined
        ? flag(env.INCLUDE_SUBAGENT_CHILDREN)
        : file.includeSubagentChildren === true,
    maxSendsPerHour: integer(env.MAX_SENDS_PER_HOUR, file.maxSendsPerHour ?? 60),
    mcpRequestTimeoutMs: positiveInteger(
      env.MCP_REQUEST_TIMEOUT_MS,
      file.mcpRequestTimeoutMs ?? 30_000,
    ),
    webhookTimeoutMs: positiveInteger(env.WEBHOOK_TIMEOUT_MS, file.webhookTimeoutMs ?? 15_000),
  };
}

export function assertAuthConfig(config: Config): void {
  if (!config.t3McpUrl) throw new Error("T3_MCP_URL is required");
}

export function assertRuntimeConfig(config: Config): void {
  assertAuthConfig(config);
  if (!config.webhookUrl) throw new Error("GROK_BOT_WEBHOOK_URL is required");
  if (!config.webhookSecret) throw new Error("GROK_BOT_WEBHOOK_SECRET is required");
  if (!config.environmentId) throw new Error("ENVIRONMENT_ID is required");
}
