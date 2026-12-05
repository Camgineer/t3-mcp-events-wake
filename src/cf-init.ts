import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { isAbsolute, join, resolve } from "node:path";

import { formatEnvAssignment, isUuid, writePrivateFile, type PromptFn } from "./init.ts";
import type { FetchLike } from "./webhook.ts";

export const WRANGLER_VERSION = "4.171.0";

const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DEFAULT_WORKER_NAME = "t3-mcp-events-wake";
const SECRET_NAMES = ["ADMIN_SECRET", "MCP_PROXY_SECRET", "GROK_BOT_WEBHOOK_URL", "GROK_BOT_WEBHOOK_SECRET"] as const;

export type WranglerResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type WranglerExec = (args: readonly string[], stdin?: string) => Promise<WranglerResult>;

export type CfInitInput = {
  flags: Map<string, string | true>;
  cwd: string;
  interactive?: boolean;
  prompt?: PromptFn;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  execWrangler?: WranglerExec;
  fetchImpl?: FetchLike;
  generateSecret?: () => string;
};

export type WranglerTomlInput = {
  workerName: string;
  t3McpUrl: string;
  publicBaseUrl: string;
  environmentId: string;
  autoEnrollEnvironmentId?: string;
  enableMcpProxy: boolean;
  denyTools: string;
};

type CfValues = {
  t3McpUrl: string;
  publicBaseUrl: string;
  environmentId: string;
  workerName: string;
  autoEnroll: boolean;
  enableMcpProxy: boolean;
  denyTools: string;
  webhookUrl?: string;
  webhookSecret?: string;
  deploy: boolean;
};

function flag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function providedFlag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flag(flags, name);
  if (value === undefined || value === "") return undefined;
  return value;
}

function flagEnabled(flags: Map<string, string | true>, name: string): boolean {
  if (!flags.has(name)) return false;
  const value = flags.get(name);
  if (value === true) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "no" && normalized !== "off" && normalized !== "";
}

export function isValidWorkerName(value: string): boolean {
  return WORKER_NAME.test(value);
}

export function deriveWorkerName(publicBaseUrl: string): string {
  try {
    const host = new URL(publicBaseUrl).hostname.toLowerCase();
    if (host.endsWith(".workers.dev")) {
      const label = host.slice(0, -".workers.dev".length).split(".")[0] ?? "";
      if (isValidWorkerName(label)) return label;
    }
  } catch {
    // An unparseable origin keeps the stable default name.
  }
  return DEFAULT_WORKER_NAME;
}

function stripTrailingSlashes(value: string): string {
  let next = value;
  while (next.length > "https://".length && next.endsWith("/")) next = next.slice(0, -1);
  return next;
}

function tomlString(value: string): string {
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    throw new Error("toml values must not contain CR, LF, or NUL");
  }
  let escaped = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") escaped += "\\\\";
    else if (char === '"') escaped += '\\"';
    else if (code < 0x20) escaped += `\\u${code.toString(16).padStart(4, "0")}`;
    else escaped += char;
  }
  return `"${escaped}"`;
}

export function renderWranglerToml(input: WranglerTomlInput): string {
  if (!isValidWorkerName(input.workerName)) {
    throw new Error("worker name must match /^[a-z0-9][a-z0-9-]{0,62}$/");
  }
  const vars: Array<[string, string]> = [
    ["T3_MCP_URL", input.t3McpUrl],
    ["PUBLIC_BASE_URL", input.publicBaseUrl],
    ["ENVIRONMENT_ID", input.environmentId],
    ["INGRESS_MODE", "auto"],
    ["SUBSCRIPTION_TTL_MS", "3600000"],
    ["POLL_INTERVAL_MS", "3000"],
    ["MAX_SENDS_PER_HOUR", "60"],
    ["OUTBOX_MAX_ATTEMPTS", "5"],
    ["REAUTH_ALERT_ENABLED", "false"],
    ["RETENTION_DAYS", "30"],
    ["AUTO_UNREGISTER", "false"],
  ];
  if (input.autoEnrollEnvironmentId) vars.push(["AUTO_ENROLL_ENVIRONMENT_IDS", input.autoEnrollEnvironmentId]);
  vars.push(["ENABLE_MCP_PROXY", input.enableMcpProxy ? "true" : "false"], ["MCP_PROXY_DENY_TOOLS", input.denyTools]);
  const lines = [
    `name = ${tomlString(input.workerName)}`,
    'main = "src/cf/index.ts"',
    'compatibility_date = "2026-01-15"',
    'compatibility_flags = ["nodejs_compat"]',
    "workers_dev = true",
    "preview_urls = false",
    "",
    "[durable_objects]",
    "bindings = [",
    '  { name = "WAKE_BRIDGE", class_name = "WakeBridgeDO" }',
    "]",
    "",
    "[[migrations]]",
    'tag = "v1"',
    'new_sqlite_classes = ["WakeBridgeDO"]',
    "",
    "[triggers]",
    'crons = ["*/25 * * * *"]',
    "",
    "[vars]",
    ...vars.map(([key, value]) => `${key} = ${tomlString(value)}`),
    "",
  ];
  const rendered = `${lines.join("\n")}`;
  for (const name of SECRET_NAMES) {
    if (rendered.includes(name)) throw new Error("refusing to write a secret into wrangler toml");
  }
  return rendered;
}

function assertHttps(label: string, value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be https://`);
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error(`${label} must be https://`);
  }
}

function validateCfValues(values: CfValues): void {
  assertHttps("T3_MCP_URL", values.t3McpUrl);
  assertHttps("PUBLIC_BASE_URL", values.publicBaseUrl);
  if (!isUuid(values.environmentId)) throw new Error("ENVIRONMENT_ID must be a UUID");
  if (!isValidWorkerName(values.workerName)) {
    throw new Error("worker name must match /^[a-z0-9][a-z0-9-]{0,62}$/");
  }
  if (!values.deploy) return;
  if (!values.webhookUrl) throw new Error("--webhook-url is required");
  if (!values.webhookSecret) throw new Error("--webhook-secret is required");
  assertHttps("GROK_BOT_WEBHOOK_URL", values.webhookUrl);
}

async function readlinePrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function collectCfValues(input: CfInitInput): Promise<CfValues> {
  const yes = input.flags.has("yes");
  const deploy = input.flags.has("deploy");
  const requiredReady =
    providedFlag(input.flags, "t3-mcp-url") !== undefined &&
    providedFlag(input.flags, "public-base-url") !== undefined &&
    providedFlag(input.flags, "environment-id") !== undefined;
  // --yes, or a complete required flag set, must not block a TTY on optional questions.
  const skipOptional = yes || requiredReady;
  const canPrompt = !yes && (input.prompt !== undefined || input.interactive === true);
  const ask = input.prompt ?? readlinePrompt;
  const take = async (
    name: string,
    question: string,
    required: boolean,
    fallback?: string,
  ): Promise<string | undefined> => {
    const provided = providedFlag(input.flags, name);
    if (provided !== undefined) return provided;
    if (!required && skipOptional) return fallback;
    if (!canPrompt) {
      if (required) throw new Error(`--${name} is required`);
      return fallback;
    }
    const answer = (await ask(question)).trim();
    if (answer !== "") return answer;
    if (fallback !== undefined) return fallback;
    if (required) throw new Error(`--${name} is required`);
    return undefined;
  };
  const t3McpUrl = await take("t3-mcp-url", "T3 MCP URL: ", true);
  const publicRaw = await take("public-base-url", "Public base URL: ", true);
  const environmentId = await take("environment-id", "Environment id: ", true);
  if (!t3McpUrl || !publicRaw || !environmentId) throw new Error("cf-init is missing required values");
  const publicBaseUrl = stripTrailingSlashes(publicRaw);
  const workerDefault = deriveWorkerName(publicBaseUrl);
  const workerName = await take("worker-name", `Worker name [${workerDefault}]: `, false, workerDefault);
  let webhookUrl: string | undefined;
  let webhookSecret: string | undefined;
  if (deploy) {
    webhookUrl = await take("webhook-url", "Webhook URL: ", true);
    webhookSecret = await take("webhook-secret", "Webhook secret: ", true);
  }
  return {
    t3McpUrl,
    publicBaseUrl,
    environmentId,
    workerName: workerName && workerName.length > 0 ? workerName : workerDefault,
    autoEnroll: !input.flags.has("no-auto-enroll"),
    enableMcpProxy: flagEnabled(input.flags, "enable-mcp-proxy"),
    denyTools: providedFlag(input.flags, "deny-tools") ?? "",
    ...(webhookUrl ? { webhookUrl } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
    deploy,
  };
}

function outputPath(cwd: string, flags: Map<string, string | true>): string {
  const requested = providedFlag(flags, "out");
  if (!requested) return join(cwd, "wrangler.local.toml");
  return isAbsolute(requested) ? requested : resolve(cwd, requested);
}

function shellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,~-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function nextSteps(destination: string, publicBaseUrl: string, enableMcpProxy: boolean): string {
  const config = shellArg(destination);
  const origin = shellArg(publicBaseUrl);
  const lines = [
    "Local use needs no API token.",
    `next: npx wrangler@${WRANGLER_VERSION} login`,
    `next: npx wrangler@${WRANGLER_VERSION} deploy -c ${config}`,
    `next: npx wrangler@${WRANGLER_VERSION} secret put ADMIN_SECRET -c ${config}`,
    `next: npx wrangler@${WRANGLER_VERSION} secret put GROK_BOT_WEBHOOK_URL -c ${config}`,
    `next: npx wrangler@${WRANGLER_VERSION} secret put GROK_BOT_WEBHOOK_SECRET -c ${config}`,
  ];
  if (enableMcpProxy) {
    lines.push(`next: npx wrangler@${WRANGLER_VERSION} secret put MCP_PROXY_SECRET -c ${config}`);
  }
  lines.push(`next: curl -sS -X POST -H "Authorization: Bearer $ADMIN_SECRET" ${origin}/admin/ping`);
  lines.push(
    `next: curl -sS -H "Authorization: Bearer $ADMIN_SECRET" -H "Accept: application/json" ${origin}/oauth/start`,
  );
  return `${lines.join("\n")}\n`;
}

function scrub(text: string, secrets: readonly string[]): string {
  const values = [...new Set(secrets.filter((value) => value.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  let output = text;
  for (const secret of values) output = output.split(secret).join("[redacted]");
  return output;
}

function defaultGenerateSecret(): string {
  return randomBytes(32).toString("hex");
}

function formatLocalSecrets(adminSecret: string, mcpProxySecret?: string): string {
  const lines = [formatEnvAssignment("ADMIN_SECRET", adminSecret)];
  if (mcpProxySecret) lines.push(formatEnvAssignment("MCP_PROXY_SECRET", mcpProxySecret));
  return `${lines.join("\n")}\n`;
}

function spawnWrangler(cwd: string, args: readonly string[], stdin?: string): Promise<WranglerResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("npx", ["--yes", `wrangler@${WRANGLER_VERSION}`, ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill();
      reject(new Error("wrangler stdio was not piped"));
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      callback();
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => finish(() => resolvePromise({ code: code ?? 1, stdout, stderr })));
    child.stdin.on("error", () => undefined);
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

async function runChecked(
  exec: WranglerExec,
  args: readonly string[],
  stdin: string | undefined,
  secrets: readonly string[],
): Promise<void> {
  let result: WranglerResult;
  try {
    result = await exec(args, stdin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "wrangler failed";
    throw new Error(scrub(`wrangler ${args[0] ?? "command"} failed\n${message}`, secrets));
  }
  if (result.code !== 0) {
    const detail = scrub(result.stderr || result.stdout || "wrangler failed", secrets);
    throw new Error(scrub(`wrangler ${args.join(" ")} failed\n${detail}`, secrets));
  }
}

async function postPing(
  fetchImpl: FetchLike,
  publicBaseUrl: string,
  adminSecret: string,
): Promise<{ outcome: string; target: string }> {
  try {
    const response = await fetchImpl(`${publicBaseUrl}/admin/ping`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminSecret}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    const text = await response.text();
    const body = JSON.parse(text) as { outcome?: unknown; target?: unknown };
    const target = typeof body.target === "string" && body.target.length > 0 ? body.target : "default";
    const outcome = response.ok && body.outcome === "accepted" ? "accepted" : "failed";
    return { outcome, target };
  } catch {
    return { outcome: "failed", target: "default" };
  }
}

async function readAuthorizationUrl(
  fetchImpl: FetchLike,
  publicBaseUrl: string,
  adminSecret: string,
): Promise<string | undefined> {
  const response = await fetchImpl(`${publicBaseUrl}/oauth/start`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${adminSecret}`,
      accept: "application/json",
    },
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const url = (body as { authorizationUrl?: unknown }).authorizationUrl;
  return typeof url === "string" && url.length > 0 ? url : undefined;
}

export async function runCfInit(input: CfInitInput): Promise<number> {
  const stdout = input.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = input.stderr ?? ((text: string) => process.stderr.write(text));
  const values = await collectCfValues(input);
  validateCfValues(values);
  const toml = renderWranglerToml({
    workerName: values.workerName,
    t3McpUrl: values.t3McpUrl,
    publicBaseUrl: values.publicBaseUrl,
    environmentId: values.environmentId,
    ...(values.autoEnroll ? { autoEnrollEnvironmentId: values.environmentId } : {}),
    enableMcpProxy: values.enableMcpProxy,
    denyTools: values.denyTools,
  });
  const destination = outputPath(input.cwd, input.flags);
  if (existsSync(destination) && !input.flags.has("force")) {
    throw new Error(`refusing to overwrite ${destination}; pass --force`);
  }
  writePrivateFile(destination, toml, 0o600);
  stdout(`wrote ${destination}\n`);
  if (!values.deploy) {
    stdout(nextSteps(destination, values.publicBaseUrl, values.enableMcpProxy));
    return 0;
  }
  const generate = input.generateSecret ?? defaultGenerateSecret;
  const exec = input.execWrangler ?? ((args, stdin) => spawnWrangler(input.cwd, args, stdin));
  const fetchImpl: FetchLike = input.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const known: string[] = [values.webhookUrl ?? "", values.webhookSecret ?? ""];
  try {
    const adminSecret = generate();
    known.push(adminSecret);
    let mcpProxySecret: string | undefined;
    if (values.enableMcpProxy) {
      mcpProxySecret = generate();
      known.push(mcpProxySecret);
    }
    const webhookUrl = values.webhookUrl ?? "";
    const webhookSecret = values.webhookSecret ?? "";
    await runChecked(exec, ["deploy", "-c", destination], undefined, known);
    await runChecked(exec, ["secret", "put", "ADMIN_SECRET", "-c", destination], adminSecret, known);
    await runChecked(exec, ["secret", "put", "GROK_BOT_WEBHOOK_URL", "-c", destination], webhookUrl, known);
    await runChecked(exec, ["secret", "put", "GROK_BOT_WEBHOOK_SECRET", "-c", destination], webhookSecret, known);
    if (mcpProxySecret) {
      await runChecked(exec, ["secret", "put", "MCP_PROXY_SECRET", "-c", destination], mcpProxySecret, known);
    }
    const secretsPath = join(input.cwd, ".env.cf-local");
    writePrivateFile(secretsPath, formatLocalSecrets(adminSecret, mcpProxySecret), 0o600);
    stdout(`wrote ${secretsPath} (mode 0600)\n`);
    const ping = await postPing(fetchImpl, values.publicBaseUrl, adminSecret);
    stdout(`ping outcome=${scrub(ping.outcome, known)} target=${scrub(ping.target, known)}\n`);
    const authorizationUrl = await readAuthorizationUrl(fetchImpl, values.publicBaseUrl, adminSecret);
    if (!authorizationUrl) {
      stderr("oauth start did not return an authorization URL\n");
      return 1;
    }
    stdout(`${scrub(authorizationUrl, known)}\n`);
    return ping.outcome === "accepted" ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : "cf-init failed";
    stderr(`${scrub(message, known)}\n`);
    return 1;
  }
}
