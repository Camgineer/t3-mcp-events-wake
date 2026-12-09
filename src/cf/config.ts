import type { Whitelist } from "../domain.ts";
import type { EnrollmentRules } from "../policy.ts";
import { DEFAULT_SUBSCRIPTION_TTL_MS } from "../subscribe.ts";
import type { CfEnv } from "./cf-types.ts";

export type WebhookTarget = {
  url: string;
  secret: string;
};

export type IngressMode = "auto" | "webhook" | "poll";

export type CfConfig = {
  t3McpUrl: string;
  publicBaseUrl: string;
  adminSecret: string;
  environmentId: string;
  webhookUrl: string;
  webhookSecret: string;
  webhookTargets: Record<string, WebhookTarget>;
  webhookTargetByProject: Record<string, string>;
  webhookTargetByEnvironment: Record<string, string>;
  whitelist: Whitelist;
  workflowRunIds: string[];
  includeSubagentChildren: boolean;
  pollIntervalMs: number;
  pollMaxEvents: number;
  maxSendsPerHour: number;
  webhookTimeoutMs: number;
  enrollment: EnrollmentRules;
  autoUnregister: boolean;
  ingressMode: IngressMode;
  subscriptionTtlMs: number;
  outboxMaxAttempts: number;
  settleCoalesceMs: number;
  reauthAlertEnabled: boolean;
  retentionDays: number;
  enableMcpProxy: boolean;
  mcpProxySecret: string;
  mcpProxyDenyTools: string[];
  // Optional. Empty means the first /setup visitor can still claim the password.
  setupClaimCode?: string;
};

const TARGET_NAME = /^[A-Za-z0-9_-]{1,64}$/;

function envString(env: CfEnv, key: string): string | undefined {
  const value = env[key];
  return typeof value === "string" ? value : undefined;
}

function list(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function integer(value: string | undefined, fallback: number, label: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new Error(`${label} must be an integer`);
  return parsed;
}

function nonNegative(value: string | undefined, fallback: number, label: string): number {
  const parsed = integer(value, fallback, label);
  if (parsed < 0) throw new Error(`${label} must be a non-negative integer`);
  return parsed;
}

function positive(value: string | undefined, fallback: number, label: string): number {
  const parsed = integer(value, fallback, label);
  if (parsed <= 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function flag(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "yes";
}

function pickString(values: Array<string | undefined>, fallback: string): string {
  for (const value of values) {
    if (value !== undefined && value !== "") return value;
  }
  return fallback;
}

function pairMap(value: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const part of list(value)) {
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) throw new Error(`expected id=target, received ${part}`);
    map[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return map;
}

function targetSpec(value: unknown, name: string): {
  url?: string;
  urlEnv?: string;
  secretEnv?: string;
} {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`webhook target ${name} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of ["url", "urlEnv", "secretEnv"] as const) {
    const entry = record[key];
    if (entry !== undefined && typeof entry !== "string") {
      throw new Error(`webhook target ${name} ${key} must be a string`);
    }
  }
  return {
    url: typeof record.url === "string" ? record.url : undefined,
    urlEnv: typeof record.urlEnv === "string" ? record.urlEnv : undefined,
    secretEnv: typeof record.secretEnv === "string" ? record.secretEnv : undefined,
  };
}

function loadWebhookTargets(env: CfEnv): Record<string, WebhookTarget> {
  const raw = envString(env, "WEBHOOK_TARGETS");
  if (raw === undefined || raw.trim() === "") return {};
  let source: unknown;
  try {
    source = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("WEBHOOK_TARGETS must be JSON");
  }
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("WEBHOOK_TARGETS must be a JSON object");
  }
  const targets: Record<string, WebhookTarget> = {};
  for (const [name, value] of Object.entries(source)) {
    if (!TARGET_NAME.test(name)) throw new Error(`invalid webhook target name ${name}`);
    const spec = targetSpec(value, name);
    const urlFromEnv = spec.urlEnv ? envString(env, spec.urlEnv) : undefined;
    const url = urlFromEnv !== undefined && urlFromEnv !== "" ? urlFromEnv : (spec.url ?? "");
    const secretFromEnv = spec.secretEnv ? envString(env, spec.secretEnv) : undefined;
    const secret = secretFromEnv !== undefined && secretFromEnv !== "" ? secretFromEnv : "";
    targets[name] = { url, secret };
  }
  return targets;
}

function ingressMode(value: string | undefined): IngressMode {
  if (value === undefined || value.trim() === "" || value === "auto") return "auto";
  if (value === "webhook" || value === "poll") return value;
  throw new Error("INGRESS_MODE must be auto, webhook, or poll");
}

function stripSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

export function parseCfConfig(env: CfEnv): CfConfig {
  return {
    t3McpUrl: envString(env, "T3_MCP_URL") ?? "",
    publicBaseUrl: stripSlash(envString(env, "PUBLIC_BASE_URL") ?? ""),
    adminSecret: envString(env, "ADMIN_SECRET") ?? "",
    environmentId: envString(env, "ENVIRONMENT_ID") ?? "",
    webhookUrl: pickString([envString(env, "GROK_BOT_WEBHOOK_URL"), envString(env, "WEBHOOK_URL")], ""),
    webhookSecret: pickString(
      [envString(env, "GROK_BOT_WEBHOOK_SECRET"), envString(env, "WEBHOOK_SECRET")],
      "",
    ),
    webhookTargets: loadWebhookTargets(env),
    webhookTargetByProject: pairMap(envString(env, "WEBHOOK_TARGET_BY_PROJECT")),
    webhookTargetByEnvironment: pairMap(envString(env, "WEBHOOK_TARGET_BY_ENVIRONMENT")),
    whitelist: {
      environmentIds: list(envString(env, "WHITELIST_ENVIRONMENT_IDS")),
      threadIds: list(envString(env, "WHITELIST_THREAD_IDS")),
      runIds: list(envString(env, "WHITELIST_RUN_IDS")),
    },
    workflowRunIds: list(envString(env, "WORKFLOW_RUN_IDS")),
    includeSubagentChildren: flag(envString(env, "INCLUDE_SUBAGENT_CHILDREN")),
    pollIntervalMs: nonNegative(envString(env, "POLL_INTERVAL_MS"), 3000, "POLL_INTERVAL_MS"),
    pollMaxEvents: positive(envString(env, "POLL_MAX_EVENTS"), 50, "POLL_MAX_EVENTS"),
    maxSendsPerHour: positive(envString(env, "MAX_SENDS_PER_HOUR"), 60, "MAX_SENDS_PER_HOUR"),
    webhookTimeoutMs: positive(envString(env, "WEBHOOK_TIMEOUT_MS"), 15_000, "WEBHOOK_TIMEOUT_MS"),
    enrollment: {
      projectIds: list(envString(env, "AUTO_ENROLL_PROJECT_IDS")),
      titlePrefixes: list(envString(env, "AUTO_ENROLL_TITLE_PREFIXES")),
      environmentIds: list(envString(env, "AUTO_ENROLL_ENVIRONMENT_IDS")),
    },
    autoUnregister: flag(envString(env, "AUTO_UNREGISTER")),
    ingressMode: ingressMode(envString(env, "INGRESS_MODE")),
    subscriptionTtlMs: positive(
      envString(env, "SUBSCRIPTION_TTL_MS"),
      DEFAULT_SUBSCRIPTION_TTL_MS,
      "SUBSCRIPTION_TTL_MS",
    ),
    outboxMaxAttempts: positive(envString(env, "OUTBOX_MAX_ATTEMPTS"), 5, "OUTBOX_MAX_ATTEMPTS"),
    settleCoalesceMs: nonNegative(envString(env, "SETTLE_COALESCE_MS"), 120_000, "SETTLE_COALESCE_MS"),
    reauthAlertEnabled: flag(envString(env, "REAUTH_ALERT_ENABLED")),
    retentionDays: nonNegative(envString(env, "RETENTION_DAYS"), 30, "RETENTION_DAYS"),
    enableMcpProxy: flag(envString(env, "ENABLE_MCP_PROXY")),
    mcpProxySecret: envString(env, "MCP_PROXY_SECRET") ?? "",
    mcpProxyDenyTools: list(envString(env, "MCP_PROXY_DENY_TOOLS")),
    setupClaimCode: envString(env, "SETUP_CLAIM_CODE") ?? "",
  };
}

export function resolveCfWebhook(
  config: CfConfig,
  name: string | null,
): { url: string; secret: string } | undefined {
  if (name === null || name.trim() === "") {
    if (!config.webhookUrl || !config.webhookSecret) return undefined;
    return { url: config.webhookUrl, secret: config.webhookSecret };
  }
  const target = config.webhookTargets[name];
  if (!target || !target.url || !target.secret) return undefined;
  return { url: target.url, secret: target.secret };
}

export function cfRedactionSecrets(config: CfConfig): string[] {
  const values = [
    config.adminSecret,
    config.mcpProxySecret,
    config.setupClaimCode ?? "",
    config.webhookSecret,
    config.webhookUrl,
    config.publicBaseUrl,
  ];
  for (const target of Object.values(config.webhookTargets)) values.push(target.secret, target.url);
  return values.filter((value) => value.length >= 4);
}
