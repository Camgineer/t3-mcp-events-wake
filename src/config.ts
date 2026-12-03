import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import {
  isReceiverKind,
  normalizeNtfyUrl,
  normalizeWebhookSecret,
  type ChannelConfig,
  type ReceiverKind,
} from "./channels.ts";
import type { Whitelist } from "./domain.ts";
import type { EnrollmentRules } from "./policy.ts";

export type WebhookTarget = {
  url: string;
  secret: string;
};

export type Config = {
  t3McpUrl: string;
  oauthTokenPath: string;
  oauthCallbackPort: number;
  oauthRedirectUrl: string;
  oauthTimeoutMs: number;
  webhookUrl: string;
  webhookSecret: string;
  webhookKind?: ReceiverKind;
  webhookChatId?: string;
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
  webhookTargets: Record<string, WebhookTarget>;
  webhookTargetByProject: Record<string, string>;
  webhookTargetByEnvironment: Record<string, string>;
  enrollment: EnrollmentRules;
  autoUnregister: boolean;
  autoEnrollIntervalMs: number;
  outboxMaxAttempts: number;
  startupReconnectMaxAttempts: number;
  reauthAlertEnabled: boolean;
  retentionDays: number;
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

function nonNegativeInteger(value: string | undefined, fallback: number): number {
  const parsed = integer(value, fallback);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`expected a non-negative integer, received ${parsed}`);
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
  webhookKind?: unknown;
  webhookChatId?: unknown;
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
  webhookTargets?: unknown;
  webhookTargetByProject?: unknown;
  webhookTargetByEnvironment?: unknown;
  autoEnrollProjectIds?: unknown;
  autoEnrollTitlePrefixes?: unknown;
  autoEnrollEnvironmentIds?: unknown;
  autoUnregister?: boolean;
  autoEnrollIntervalMs?: number;
  outboxMaxAttempts?: number;
  startupReconnectMaxAttempts?: number;
  reauthAlertEnabled?: boolean;
  retentionDays?: number;
};

const TARGET_NAME = /^[A-Za-z0-9_-]{1,64}$/;

function stringListValue(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const map: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`${label} values must be target names`);
    }
    map[key] = entry.trim();
  }
  return map;
}

function pairMap(value: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const part of list(value)) {
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) throw new Error(`expected id=target, received ${part}`);
    map[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return map;
}

type TargetSpec = {
  url?: string;
  urlEnv?: string;
  secretEnv?: string;
  secretFile?: string | null;
};

function targetSpec(value: unknown, name: string): TargetSpec {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`webhook target ${name} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  const url = record.url;
  const urlEnv = record.urlEnv;
  const secretEnv = record.secretEnv;
  const secretFile = record.secretFile;
  if (url !== undefined && typeof url !== "string") throw new Error(`webhook target ${name} url must be a string`);
  if (urlEnv !== undefined && typeof urlEnv !== "string") {
    throw new Error(`webhook target ${name} urlEnv must be a string`);
  }
  if (secretEnv !== undefined && typeof secretEnv !== "string") {
    throw new Error(`webhook target ${name} secretEnv must be a string`);
  }
  if (secretFile !== undefined && secretFile !== null && typeof secretFile !== "string") {
    throw new Error(`webhook target ${name} secretFile must be a string or null`);
  }
  return {
    url: typeof url === "string" ? url : undefined,
    urlEnv: typeof urlEnv === "string" ? urlEnv : undefined,
    secretEnv: typeof secretEnv === "string" ? secretEnv : undefined,
    secretFile: typeof secretFile === "string" ? secretFile : secretFile === null ? null : undefined,
  };
}

function loadWebhookTargets(
  cwd: string,
  env: ConfigEnv,
  fileValue: unknown,
): Record<string, WebhookTarget> {
  let source = fileValue;
  if (env.WEBHOOK_TARGETS !== undefined && env.WEBHOOK_TARGETS !== "") {
    source = JSON.parse(env.WEBHOOK_TARGETS) as unknown;
  }
  if (source === undefined) return {};
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("webhookTargets must be a JSON object");
  }
  const targets: Record<string, WebhookTarget> = {};
  for (const [name, value] of Object.entries(source)) {
    if (!TARGET_NAME.test(name)) throw new Error(`invalid webhook target name ${name}`);
    const spec = targetSpec(value, name);
    const urlFromEnv = spec.urlEnv ? env[spec.urlEnv] : undefined;
    const url = urlFromEnv !== undefined && urlFromEnv !== "" ? urlFromEnv : (spec.url ?? "");
    let secret = "";
    const secretFromEnv = spec.secretEnv ? env[spec.secretEnv] : undefined;
    if (secretFromEnv !== undefined && secretFromEnv !== "") secret = secretFromEnv;
    else if (typeof spec.secretFile === "string" && spec.secretFile.trim() !== "") {
      secret = readSecretFile(cwd, spec.secretFile.trim());
    }
    targets[name] = { url, secret };
  }
  return targets;
}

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
  const webhookKind = readWebhookKind(env, file);
  let webhookSecret = readWebhookSecret(cwd, env, file);
  if (webhookKind !== "bearer") webhookSecret = normalizeWebhookSecret(webhookSecret);
  let webhookUrl = pickString([env.GROK_BOT_WEBHOOK_URL, env.WEBHOOK_URL, file.webhookUrl], "");
  if (webhookKind !== "bearer") webhookUrl = webhookUrl.trim();
  if (webhookKind === "ntfy" && webhookUrl !== "") {
    const normalized = normalizeNtfyUrl(webhookUrl);
    if (normalized !== undefined) webhookUrl = normalized;
  }
  const webhookChatId = readWebhookChatId(env, file);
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
    webhookUrl,
    webhookSecret,
    webhookKind,
    webhookChatId,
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
    webhookTargets: loadWebhookTargets(cwd, env, file.webhookTargets),
    webhookTargetByProject:
      env.WEBHOOK_TARGET_BY_PROJECT !== undefined
        ? pairMap(env.WEBHOOK_TARGET_BY_PROJECT)
        : stringMap(file.webhookTargetByProject, "webhookTargetByProject"),
    webhookTargetByEnvironment:
      env.WEBHOOK_TARGET_BY_ENVIRONMENT !== undefined
        ? pairMap(env.WEBHOOK_TARGET_BY_ENVIRONMENT)
        : stringMap(file.webhookTargetByEnvironment, "webhookTargetByEnvironment"),
    enrollment: {
      projectIds:
        env.AUTO_ENROLL_PROJECT_IDS !== undefined
          ? list(env.AUTO_ENROLL_PROJECT_IDS)
          : stringListValue(file.autoEnrollProjectIds, "autoEnrollProjectIds"),
      titlePrefixes:
        env.AUTO_ENROLL_TITLE_PREFIXES !== undefined
          ? list(env.AUTO_ENROLL_TITLE_PREFIXES)
          : stringListValue(file.autoEnrollTitlePrefixes, "autoEnrollTitlePrefixes"),
      environmentIds:
        env.AUTO_ENROLL_ENVIRONMENT_IDS !== undefined
          ? list(env.AUTO_ENROLL_ENVIRONMENT_IDS)
          : stringListValue(file.autoEnrollEnvironmentIds, "autoEnrollEnvironmentIds"),
    },
    autoUnregister:
      env.AUTO_UNREGISTER !== undefined ? flag(env.AUTO_UNREGISTER) : file.autoUnregister === true,
    autoEnrollIntervalMs: nonNegativeInteger(
      env.AUTO_ENROLL_INTERVAL_MS,
      file.autoEnrollIntervalMs ?? 30_000,
    ),
    outboxMaxAttempts: positiveInteger(env.OUTBOX_MAX_ATTEMPTS, file.outboxMaxAttempts ?? 5),
    startupReconnectMaxAttempts: nonNegativeInteger(
      env.STARTUP_RECONNECT_MAX_ATTEMPTS,
      file.startupReconnectMaxAttempts ?? 5,
    ),
    reauthAlertEnabled:
      env.REAUTH_ALERT_ENABLED !== undefined
        ? flag(env.REAUTH_ALERT_ENABLED)
        : file.reauthAlertEnabled === true,
    retentionDays: nonNegativeInteger(env.RETENTION_DAYS, file.retentionDays ?? 30),
  };
}

function pickString(values: Array<string | undefined>, fallback: string): string {
  for (const value of values) {
    if (value !== undefined && value !== "") return value;
  }
  return fallback;
}

function readWebhookSecret(cwd: string, env: ConfigEnv, file: FileConfig): string {
  if (env.GROK_BOT_WEBHOOK_SECRET !== undefined && env.GROK_BOT_WEBHOOK_SECRET !== "") {
    return env.GROK_BOT_WEBHOOK_SECRET;
  }
  const grokFile = secretFilePath(env.GROK_BOT_WEBHOOK_SECRET_FILE);
  if (grokFile) return readSecretFile(cwd, grokFile);
  if (env.WEBHOOK_SECRET !== undefined && env.WEBHOOK_SECRET !== "") return env.WEBHOOK_SECRET;
  const aliasFile = secretFilePath(env.WEBHOOK_SECRET_FILE);
  if (aliasFile) return readSecretFile(cwd, aliasFile);
  const configFile = secretFilePath(file.webhookSecretFile);
  if (configFile) return readSecretFile(cwd, configFile);
  return file.webhookSecret ?? "";
}

export function assertAuthConfig(config: Config): void {
  if (!config.t3McpUrl) throw new Error("T3_MCP_URL is required");
}

export function assertRuntimeConfig(config: Config): void {
  assertAuthConfig(config);
  assertChannelConfig(config);
  if (!config.environmentId) throw new Error("ENVIRONMENT_ID is required");
}

export function resolveWebhookDelivery(
  config: Config,
  name: string | null,
): { url: string; secret: string } | undefined {
  if (name !== null && name.trim() !== "") {
    const target = config.webhookTargets[name];
    if (!target || !target.url || !target.secret) return undefined;
    return { url: target.url, secret: target.secret };
  }
  return resolveDefaultDelivery(config);
}

export function defaultChannelConfig(
  config: Config,
  delivery: { url: string; secret: string },
): ChannelConfig | undefined {
  const kind = config.webhookKind ?? "bearer";
  if (kind === "bearer") return undefined;
  const chatId = (config.webhookChatId ?? "").trim();
  return {
    kind,
    url: delivery.url,
    secret: delivery.secret,
    ...(chatId.length > 0 ? { chatId } : {}),
  };
}

export function redactionSecrets(config: Config): string[] {
  const values = [config.webhookSecret, config.webhookUrl];
  if ((config.webhookKind ?? "bearer") === "telegram" && config.webhookSecret.length > 0) {
    const encoded = encodeURIComponent(config.webhookSecret);
    if (encoded !== config.webhookSecret) values.push(encoded);
  }
  for (const target of Object.values(config.webhookTargets)) {
    values.push(target.secret, target.url);
  }
  return values.filter((value) => value.length >= 4);
}

const WEBHOOK_KIND_ERROR = "WEBHOOK_KIND must be bearer, ntfy, discord, slack, feishu, or telegram";

function optionalStringField(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

function readWebhookKind(env: ConfigEnv, file: FileConfig): ReceiverKind {
  const fromFile = optionalStringField(file.webhookKind, "webhookKind");
  const raw =
    env.WEBHOOK_KIND !== undefined && env.WEBHOOK_KIND !== ""
      ? env.WEBHOOK_KIND
      : fromFile !== undefined && fromFile !== ""
        ? fromFile
        : undefined;
  if (raw === undefined) return "bearer";
  const trimmed = raw.trim();
  if (!isReceiverKind(trimmed)) throw new Error(WEBHOOK_KIND_ERROR);
  return trimmed;
}

function readWebhookChatId(env: ConfigEnv, file: FileConfig): string {
  const fromFile = optionalStringField(file.webhookChatId, "webhookChatId");
  if (env.WEBHOOK_CHAT_ID !== undefined && env.WEBHOOK_CHAT_ID !== "") return env.WEBHOOK_CHAT_ID.trim();
  return (fromFile ?? "").trim();
}

function isHttpsNoUserinfo(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
}

function assertChannelConfig(config: Config): void {
  const kind = config.webhookKind ?? "bearer";
  switch (kind) {
    case "bearer":
      if (!config.webhookUrl) throw new Error("GROK_BOT_WEBHOOK_URL is required");
      if (!config.webhookSecret) throw new Error("GROK_BOT_WEBHOOK_SECRET is required");
      return;
    case "ntfy":
      if (config.webhookUrl.trim() === "") throw new Error("GROK_BOT_WEBHOOK_URL is required");
      if (!normalizeNtfyUrl(config.webhookUrl)) throw new Error("GROK_BOT_WEBHOOK_URL must be https");
      return;
    case "discord":
    case "slack":
    case "feishu":
      if (config.webhookUrl.trim() === "") throw new Error("GROK_BOT_WEBHOOK_URL is required");
      if (!isHttpsNoUserinfo(config.webhookUrl.trim())) throw new Error("GROK_BOT_WEBHOOK_URL must be https");
      return;
    case "telegram":
      if (config.webhookSecret.trim() === "") throw new Error("GROK_BOT_WEBHOOK_SECRET is required");
      if ((config.webhookChatId ?? "").trim() === "") throw new Error("WEBHOOK_CHAT_ID is required");
      return;
    default: {
      const unreachable: never = kind;
      throw new Error(`${WEBHOOK_KIND_ERROR}: ${String(unreachable)}`);
    }
  }
}

function resolveDefaultDelivery(config: Config): { url: string; secret: string } | undefined {
  const kind = config.webhookKind ?? "bearer";
  if (kind === "bearer") {
    if (!config.webhookUrl || !config.webhookSecret) return undefined;
    return { url: config.webhookUrl, secret: config.webhookSecret };
  }
  if (kind === "telegram") {
    const secret = config.webhookSecret.trim();
    const chatId = (config.webhookChatId ?? "").trim();
    if (secret.length === 0 || chatId.length === 0) return undefined;
    return { url: config.webhookUrl.trim(), secret };
  }
  if (kind === "ntfy") {
    const url = normalizeNtfyUrl(config.webhookUrl);
    if (!url) return undefined;
    return { url, secret: config.webhookSecret };
  }
  const url = config.webhookUrl.trim();
  if (!isHttpsNoUserinfo(url)) return undefined;
  return { url, secret: config.webhookSecret };
}
