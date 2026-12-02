import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { noteAuth, REAUTH_HINT } from "./auth-state.ts";
import { loadConfig, redactionSecrets, type Config, type ConfigEnv } from "./config.ts";
import { createLogger, redact } from "./redact.ts";
import { ReauthRequiredError } from "./session.ts";
import { connectInteractive } from "./sdk-session.ts";
import { Store } from "./store.ts";

export const PRESETS = ["notify-only", "assist", "autopilot"] as const;
export type Preset = (typeof PRESETS)[number];

export const ENVIRONMENT_PLACEHOLDER = "00000000-0000-4000-8000-000000000000";
export const PROJECT_PLACEHOLDER = "00000000-0000-4000-8000-000000000001";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BARE_ENV = /^[A-Za-z0-9_./:@%+~-]+$/;

export type PromptFn = (question: string) => Promise<string>;

export type InitInput = {
  flags: Map<string, string | true>;
  cwd: string;
  env: ConfigEnv;
  interactive?: boolean;
  prompt?: PromptFn;
  runAuth?: (config: Config) => Promise<void>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  recipesDir?: string;
};

type InitValues = {
  t3McpUrl: string;
  webhookUrl: string;
  webhookSecret: string;
  environmentId: string;
  autoEnrollPrefix?: string;
  autoEnrollProjectId?: string;
  autoEnrollEnvironmentId?: string;
  preset: Preset;
};

function flag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function isPreset(value: string): value is Preset {
  return (PRESETS as readonly string[]).includes(value);
}

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function isAllowedServiceUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

export function formatEnvAssignment(key: string, value: string): string {
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    throw new Error("env values must not contain CR or LF");
  }
  if (value.length > 0 && BARE_ENV.test(value)) return `${key}=${value}`;
  if (!value.includes("'")) return `${key}='${value}'`;
  if (!value.includes('"') && !value.includes("\\")) return `${key}="${value}"`;
  throw new Error("env value cannot be quoted safely");
}

export function formatEnvDocument(values: InitValues): string {
  const lines = [
    formatEnvAssignment("T3_MCP_URL", values.t3McpUrl),
    formatEnvAssignment("GROK_BOT_WEBHOOK_URL", values.webhookUrl),
    formatEnvAssignment("GROK_BOT_WEBHOOK_SECRET", values.webhookSecret),
    formatEnvAssignment("ENVIRONMENT_ID", values.environmentId),
  ];
  if (values.autoEnrollPrefix) {
    lines.push(formatEnvAssignment("AUTO_ENROLL_TITLE_PREFIXES", values.autoEnrollPrefix));
  }
  if (values.autoEnrollProjectId) {
    lines.push(formatEnvAssignment("AUTO_ENROLL_PROJECT_IDS", values.autoEnrollProjectId));
  }
  if (values.autoEnrollEnvironmentId) {
    lines.push(formatEnvAssignment("AUTO_ENROLL_ENVIRONMENT_IDS", values.autoEnrollEnvironmentId));
  }
  return `${lines.join("\n")}\n`;
}

export function writePrivateFile(path: string, contents: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temp file was not created, or another writer already removed it.
    }
    throw error;
  }
}

export function extractRoutinePrompt(markdown: string): string {
  const match = /```text\r?\n([\s\S]*?)\r?\n```/.exec(markdown);
  const prompt = match?.[1];
  if (!prompt) throw new Error("recipe is missing a prompt block");
  return prompt;
}

export function renderRoutinePrompt(template: string, environmentId: string, projectId?: string): string {
  const withEnvironment = template.split(ENVIRONMENT_PLACEHOLDER).join(environmentId);
  if (!projectId) return withEnvironment;
  return withEnvironment.split(PROJECT_PLACEHOLDER).join(projectId);
}

export function defaultRecipesDir(): string {
  return fileURLToPath(new URL("../recipes/", import.meta.url));
}

function recipePath(recipesDir: string, preset: Preset): string {
  return join(recipesDir, `grok-bot-${preset}.md`);
}

async function readlinePrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function urlError(label: string): string {
  return `${label} must be https:// or http://localhost or http://127.0.0.1`;
}

function validateValues(values: InitValues): void {
  if (!isAllowedServiceUrl(values.t3McpUrl)) throw new Error(urlError("T3_MCP_URL"));
  if (!isAllowedServiceUrl(values.webhookUrl)) throw new Error(urlError("GROK_BOT_WEBHOOK_URL"));
  if (!isPreset(values.preset)) {
    throw new Error("unknown preset; expected notify-only, assist, or autopilot");
  }
  if (!isUuid(values.environmentId)) throw new Error("ENVIRONMENT_ID must be a UUID");
  if (values.autoEnrollProjectId && !isUuid(values.autoEnrollProjectId)) {
    throw new Error("AUTO_ENROLL_PROJECT_IDS must be a UUID");
  }
  if (values.autoEnrollEnvironmentId && !isUuid(values.autoEnrollEnvironmentId)) {
    throw new Error("AUTO_ENROLL_ENVIRONMENT_IDS must be a UUID");
  }
  if (!values.webhookSecret) throw new Error("--webhook-secret is required");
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

function requiredInitFlagsPresent(flags: Map<string, string | true>): boolean {
  return (
    providedFlag(flags, "t3-mcp-url") !== undefined &&
    providedFlag(flags, "webhook-url") !== undefined &&
    providedFlag(flags, "webhook-secret") !== undefined &&
    providedFlag(flags, "environment-id") !== undefined
  );
}

async function collectValues(input: InitInput): Promise<InitValues> {
  const yes = input.flags.has("yes");
  // A TTY script that already passed every required flag must not block on optional questions.
  const skipOptional = yes || requiredInitFlagsPresent(input.flags);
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
  const webhookUrl = await take("webhook-url", "Webhook URL: ", true);
  const webhookSecret = await take("webhook-secret", "Webhook secret: ", true);
  const environmentId = await take("environment-id", "Environment id: ", true);
  const autoEnrollPrefix = await take("auto-enroll-prefix", "Auto-enroll title prefix (optional): ", false);
  const autoEnrollProjectId = await take(
    "auto-enroll-project-id",
    "Auto-enroll project id (optional): ",
    false,
  );
  const presetRaw = await take("preset", "Preset [notify-only]: ", false, "notify-only");
  if (!t3McpUrl || !webhookUrl || !webhookSecret || !environmentId || !presetRaw) {
    throw new Error("init is missing required values");
  }
  let autoEnrollEnvironmentId = providedFlag(input.flags, "auto-enroll-environment-id");
  if (flagEnabled(input.flags, "auto-enroll-all") && autoEnrollEnvironmentId === undefined) {
    autoEnrollEnvironmentId = environmentId;
  }
  return {
    t3McpUrl,
    webhookUrl,
    webhookSecret,
    environmentId,
    ...(autoEnrollPrefix ? { autoEnrollPrefix } : {}),
    ...(autoEnrollProjectId ? { autoEnrollProjectId } : {}),
    ...(autoEnrollEnvironmentId ? { autoEnrollEnvironmentId } : {}),
    preset: presetRaw as Preset,
  };
}

function outputPath(cwd: string, flags: Map<string, string | true>): string {
  const requested = flag(flags, "out");
  if (!requested) return join(cwd, ".env");
  return isAbsolute(requested) ? requested : resolve(cwd, requested);
}

function configFromValues(values: InitValues, env: ConfigEnv, cwd: string): Config {
  const merged: ConfigEnv = {
    ...env,
    T3_MCP_URL: values.t3McpUrl,
    GROK_BOT_WEBHOOK_URL: values.webhookUrl,
    GROK_BOT_WEBHOOK_SECRET: values.webhookSecret,
    ENVIRONMENT_ID: values.environmentId,
  };
  if (values.autoEnrollPrefix) merged.AUTO_ENROLL_TITLE_PREFIXES = values.autoEnrollPrefix;
  if (values.autoEnrollProjectId) merged.AUTO_ENROLL_PROJECT_IDS = values.autoEnrollProjectId;
  if (values.autoEnrollEnvironmentId) merged.AUTO_ENROLL_ENVIRONMENT_IDS = values.autoEnrollEnvironmentId;
  return loadConfig(merged, { cwd });
}

function scrub(text: string, config: Config): string {
  return redact(text, [config.webhookSecret, config.webhookUrl, config.t3McpUrl, ...redactionSecrets(config)]);
}

export async function runInit(input: InitInput): Promise<number> {
  const stdout = input.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = input.stderr ?? ((text: string) => process.stderr.write(text));
  const values = await collectValues(input);
  validateValues(values);
  const destination = outputPath(input.cwd, input.flags);
  if (existsSync(destination) && !input.flags.has("force")) {
    throw new Error(`refusing to overwrite ${destination}; pass --force`);
  }
  const document = formatEnvDocument(values);
  writePrivateFile(destination, document, 0o600);
  stdout(`wrote ${destination}\n`);
  const config = configFromValues(values, input.env, input.cwd);
  const shouldAuth =
    !input.flags.has("skip-auth") && (input.runAuth !== undefined || input.interactive === true);
  let exitCode = 0;
  if (!shouldAuth) {
    stdout("auth skipped\n");
  } else {
    try {
      if (input.runAuth) {
        await input.runAuth(config);
      } else {
        const log = createLogger(redactionSecrets(config), (line) => stderr(`${line}\n`));
        const session = await connectInteractive(
          config,
          log,
          (url) => {
            stdout(`${url.toString()}\n`);
          },
          { interactive: true },
        );
        await session.close();
      }
      const store = new Store(config.databasePath);
      try {
        noteAuth(store, { kind: "ok" });
      } finally {
        store.close();
      }
      stdout("auth ok\n");
    } catch (error) {
      if (error instanceof ReauthRequiredError) {
        const store = new Store(config.databasePath);
        try {
          noteAuth(store, { kind: "reauth", status: error.status, at: new Date().toISOString() });
        } finally {
          store.close();
        }
        stderr(`auth status=reauth_required\nhint: ${REAUTH_HINT}\n`);
        exitCode = 2;
      } else {
        const message = error instanceof Error ? error.message : "auth failed";
        stderr(`${scrub(message, config)}\n`);
        exitCode = 1;
      }
    }
  }
  const recipesDir = input.recipesDir ?? defaultRecipesDir();
  const markdown = readFileSync(recipePath(recipesDir, values.preset), "utf8");
  const prompt = renderRoutinePrompt(
    extractRoutinePrompt(markdown),
    values.environmentId,
    values.autoEnrollProjectId,
  );
  stdout(`preset ${values.preset}\n`);
  stdout(`\n${prompt}\n\n`);
  stdout("next: npm start -- doctor\n");
  stdout("next: npm start -- service install\n");
  stdout("next: npm start -- run\n");
  return exitCode;
}
