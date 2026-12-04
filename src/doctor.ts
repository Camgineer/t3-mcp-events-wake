import { statSync } from "node:fs";

import { REAUTH_HINT } from "./auth-state.ts";
import { isChannelConfigured, normalizeNtfyUrl, postChannelWake } from "./channels.ts";
import { systemClock, type Clock } from "./clock.ts";
import { defaultChannelConfig, redactionSecrets, resolveWebhookDelivery, type Config } from "./config.ts";
import { REQUIRED_EVENT_TYPES, type DaemonPingBody } from "./domain.ts";
import { isAllowedServiceUrl, isUuid } from "./init.ts";
import { inspectInstanceLock } from "./lock.ts";
import type { ListedEventType } from "./protocol.ts";
import { redact } from "./redact.ts";
import { ReauthRequiredError } from "./session.ts";
import { connectInteractive, type ReadinessReport } from "./sdk-session.ts";
import { Store } from "./store.ts";
import type { FetchLike } from "./webhook.ts";

export type CheckStatus = "ok" | "warn" | "fail";

export type DoctorCheck = {
  name: string;
  status: CheckStatus;
  detail: string;
};

export type DoctorSession = {
  readiness(): Promise<ReadinessReport>;
  close(): Promise<void>;
};

export type DoctorSessionFactory = (config: Config) => Promise<DoctorSession>;

export type DoctorInput = {
  config: Config;
  offline: boolean;
  ping: boolean;
  json: boolean;
  sessionFactory?: DoctorSessionFactory;
  fetchImpl?: FetchLike;
  clock?: Clock;
  platform?: NodeJS.Platform;
  stdout?: (text: string) => void;
};

function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function scrub(text: string, config: Config): string {
  const secrets = [config.webhookSecret, config.webhookUrl, config.t3McpUrl, ...redactionSecrets(config)]
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);
  let output = text;
  for (const secret of secrets) output = output.split(secret).join("[redacted]");
  return redact(output, []);
}

export function webhookDeliveryOf(listed: readonly ListedEventType[]): "advertised" | "partial" | "absent" {
  let hits = 0;
  for (const required of REQUIRED_EVENT_TYPES) {
    const found = listed.find((event) => event.name === required);
    if (found?.delivery.includes("webhook")) hits += 1;
  }
  if (hits === 0) return "absent";
  if (hits === REQUIRED_EVENT_TYPES.length) return "advertised";
  return "partial";
}

function isHttpsNoUserinfo(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

function webhookProblems(config: Config): string[] {
  const kind = config.webhookKind ?? "bearer";
  if (kind === "bearer") {
    const problems: string[] = [];
    if (!config.webhookUrl) problems.push("GROK_BOT_WEBHOOK_URL");
    else if (!isAllowedServiceUrl(config.webhookUrl)) problems.push("GROK_BOT_WEBHOOK_URL (invalid)");
    if (!config.webhookSecret) problems.push("GROK_BOT_WEBHOOK_SECRET");
    return problems;
  }
  if (kind === "telegram") {
    const problems: string[] = [];
    if (!config.webhookSecret) problems.push("GROK_BOT_WEBHOOK_SECRET");
    if (!(config.webhookChatId ?? "").trim()) problems.push("WEBHOOK_CHAT_ID");
    return problems;
  }
  if (kind === "ntfy") {
    if (!config.webhookUrl.trim()) return ["GROK_BOT_WEBHOOK_URL"];
    if (!normalizeNtfyUrl(config.webhookUrl)) return ["GROK_BOT_WEBHOOK_URL (invalid)"];
    return [];
  }
  if (!config.webhookUrl.trim()) return ["GROK_BOT_WEBHOOK_URL"];
  if (!isHttpsNoUserinfo(config.webhookUrl.trim())) return ["GROK_BOT_WEBHOOK_URL (invalid)"];
  return [];
}

function checkConfig(config: Config): DoctorCheck {
  const problems: string[] = [];
  if (!config.t3McpUrl) problems.push("T3_MCP_URL");
  else if (!isAllowedServiceUrl(config.t3McpUrl)) problems.push("T3_MCP_URL (invalid)");
  problems.push(...webhookProblems(config));
  if (!config.environmentId) problems.push("ENVIRONMENT_ID");
  else if (!isUuid(config.environmentId)) problems.push("ENVIRONMENT_ID (invalid)");
  if (problems.length > 0) {
    return { name: "config", status: "fail", detail: `missing or invalid ${problems.join(", ")}` };
  }
  return { name: "config", status: "ok", detail: "required settings are set" };
}

function checkTokenFile(config: Config, platform: NodeJS.Platform): DoctorCheck {
  let mode = 0;
  try {
    const info = statSync(config.oauthTokenPath);
    if (!info.isFile()) {
      return { name: "oauth_token_file", status: "warn", detail: "token file is missing" };
    }
    mode = info.mode;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return { name: "oauth_token_file", status: "warn", detail: "token file is missing" };
    }
    return { name: "oauth_token_file", status: "warn", detail: "token file is not readable" };
  }
  if (platform !== "win32" && (mode & 0o077) !== 0) {
    return { name: "oauth_token_file", status: "warn", detail: "permissions are looser than 0600" };
  }
  if (platform === "win32") {
    return { name: "oauth_token_file", status: "ok", detail: "token file is present" };
  }
  return { name: "oauth_token_file", status: "ok", detail: "mode 0600" };
}

function checkLock(config: Config): DoctorCheck {
  const inspected = inspectInstanceLock(`${config.databasePath}.lock`);
  if (inspected.state === "none") return { name: "instance_lock", status: "ok", detail: "none" };
  if (inspected.state === "alive") {
    return { name: "instance_lock", status: "ok", detail: `alive pid=${inspected.pid}` };
  }
  const pid = inspected.pid === null ? "unknown" : String(inspected.pid);
  return { name: "instance_lock", status: "warn", detail: `stale pid=${pid}` };
}

function checkStore(config: Config): DoctorCheck {
  let store: Store;
  try {
    store = new Store(config.databasePath);
  } catch {
    return { name: "store", status: "fail", detail: "store could not be opened" };
  }
  try {
    const counts = store.counts();
    const auth = store.authView();
    const lastPollAt = store.lastPollAt() ?? "none";
    let detail =
      `registrations=${store.listRegistrations().length}` +
      ` pending=${counts.pending} sending=${counts.sending} accepted=${counts.accepted} failed=${counts.failed}` +
      ` lastPollAt=${lastPollAt} auth=${auth.status}`;
    if (auth.status === "reauth_required") {
      detail += ` http=${auth.httpStatus ?? "unknown"} hint=${REAUTH_HINT}`;
      return { name: "store", status: "fail", detail };
    }
    return { name: "store", status: "ok", detail };
  } catch {
    return { name: "store", status: "fail", detail: "store could not be read" };
  } finally {
    store.close();
  }
}

async function defaultSessionFactory(config: Config): Promise<DoctorSession> {
  const session = await connectInteractive(config, { log() {} }, () => undefined, { interactive: false });
  return {
    readiness: () => session.readinessReport(),
    close: () => session.close(),
  };
}

async function checkMcp(
  config: Config,
  offline: boolean,
  sessionFactory: DoctorSessionFactory,
): Promise<{ check: DoctorCheck; reauth: boolean }> {
  if (offline) {
    return { check: { name: "t3_mcp", status: "ok", detail: "skipped (offline)" }, reauth: false };
  }
  if (!config.t3McpUrl || !isAllowedServiceUrl(config.t3McpUrl)) {
    return {
      check: { name: "t3_mcp", status: "fail", detail: "T3_MCP_URL is missing or invalid" },
      reauth: false,
    };
  }
  let session: DoctorSession | undefined;
  try {
    session = await sessionFactory(config);
    const report = await session.readiness();
    const webhookDelivery = webhookDeliveryOf(report.listed);
    const pollTypes = report.selection.pollTypes.join(",");
    return {
      reauth: false,
      check: {
        name: "t3_mcp",
        status: "ok",
        detail: `pollTypes=${pollTypes} watch=${report.selection.watch} webhookDelivery=${webhookDelivery}`,
      },
    };
  } catch (error) {
    if (error instanceof ReauthRequiredError) {
      return {
        reauth: true,
        check: {
          name: "t3_mcp",
          status: "fail",
          detail: `re-authorization is required; ${REAUTH_HINT}`,
        },
      };
    }
    const message = error instanceof Error ? error.message : "mcp probe failed";
    return {
      reauth: false,
      check: { name: "t3_mcp", status: "fail", detail: scrub(message, config) },
    };
  } finally {
    await session?.close().catch(() => undefined);
  }
}

async function checkPing(config: Config, fetchImpl: FetchLike, clock: Clock): Promise<DoctorCheck> {
  const delivery = resolveWebhookDelivery(config, null);
  const channel = delivery
    ? (defaultChannelConfig(config, delivery) ?? {
        kind: "bearer" as const,
        url: delivery.url,
        secret: delivery.secret,
      })
    : undefined;
  if (!delivery || !channel || !isChannelConfigured(channel)) {
    return { name: "webhook_ping", status: "fail", detail: "webhook settings are missing" };
  }
  const occurredAt = new Date(clock.now()).toISOString();
  const body: DaemonPingBody = {
    schemaVersion: 1,
    source: "daemon",
    eventType: "daemon.ping",
    occurredAt,
    environmentId: config.environmentId,
    untrusted: true,
  };
  try {
    const result = await postChannelWake({
      channel,
      body,
      dedupKey: `ping:${clock.now()}`,
      fetchImpl,
      clock,
      log: { log() {} },
      timeoutMs: config.webhookTimeoutMs,
    });
    if (result.outcome === "accepted") {
      return { name: "webhook_ping", status: "ok", detail: "accepted" };
    }
    return { name: "webhook_ping", status: "fail", detail: scrub(result.error, config) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "ping failed";
    return { name: "webhook_ping", status: "fail", detail: scrub(message, config) };
  }
}

function render(checks: readonly DoctorCheck[], exitCode: number, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ ok: exitCode === 0, exitCode, checks })}\n`;
  }
  return `${checks.map((check) => `${check.name} ${check.status} ${check.detail}`).join("\n")}\n`;
}

export async function runDoctor(input: DoctorInput): Promise<number> {
  const stdout = input.stdout ?? ((text: string) => process.stdout.write(text));
  const platform = input.platform ?? process.platform;
  const checks: DoctorCheck[] = [
    checkConfig(input.config),
    checkTokenFile(input.config, platform),
    checkLock(input.config),
    checkStore(input.config),
  ];
  const mcp = await checkMcp(input.config, input.offline, input.sessionFactory ?? defaultSessionFactory);
  checks.push(mcp.check);
  if (input.ping) {
    checks.push(await checkPing(input.config, input.fetchImpl ?? globalThis.fetch, input.clock ?? systemClock));
  }
  const failed = checks.some((check) => check.status === "fail");
  const exitCode = mcp.reauth ? 2 : failed ? 1 : 0;
  const safe = checks.map((check) => ({ ...check, detail: scrub(check.detail, input.config) }));
  stdout(render(safe, exitCode, input.json));
  return exitCode;
}
