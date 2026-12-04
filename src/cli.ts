import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import { noteAuth, REAUTH_HINT } from "./auth-state.ts";
import { isChannelConfigured, postChannelWake } from "./channels.ts";
import { systemClock, type Clock } from "./clock.ts";
import {
  assertAuthConfig,
  assertRuntimeConfig,
  defaultChannelConfig,
  loadConfig,
  redactionSecrets,
  resolveWebhookDelivery,
  type Config,
} from "./config.ts";
import { runDoctor } from "./doctor.ts";
import type { Registration, ReauthAlertBody } from "./domain.ts";
import { runCfInit } from "./cf-init.ts";
import { runInit } from "./init.ts";
import { acquireInstanceLock } from "./lock.ts";
import { runCycles } from "./loop.ts";
import { replayFailed } from "./replay.ts";
import { writeRegistry } from "./registry.ts";
import { createLogger, type Logger } from "./redact.ts";
import { runService, type ServiceAction } from "./service.ts";
import { ReauthRequiredError, TransientError } from "./session.ts";
import { connectInteractive } from "./sdk-session.ts";
import { emptyRegistration, Store } from "./store.ts";

type Command =
  | "auth"
  | "register"
  | "unregister"
  | "run"
  | "status"
  | "replay"
  | "init"
  | "cf-init"
  | "doctor"
  | "service"
  | "help";

type Parsed = {
  command: Command;
  args: string[];
  flags: Map<string, string | true>;
};

export function parse(argv: readonly string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") continue;
    if (token === "-y") {
      flags.set("yes", true);
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equals = body.indexOf("=");
      if (equals >= 0) {
        flags.set(body.slice(0, equals), body.slice(equals + 1));
      } else {
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith("--") && next !== "-y") {
          flags.set(body, next);
          index += 1;
        } else {
          flags.set(body, true);
        }
      }
    } else {
      positional.push(token);
    }
  }
  const name = positional[0] ?? "run";
  const args = positional.slice(1);
  if (name === "help" || flags.has("help")) return { command: "help", args, flags };
  if (
    name === "auth" ||
    name === "register" ||
    name === "unregister" ||
    name === "run" ||
    name === "status" ||
    name === "replay" ||
    name === "init" ||
    name === "cf-init" ||
    name === "doctor" ||
    name === "service"
  ) {
    return { command: name, args, flags };
  }
  if (name === "retry-failed") return { command: "replay", args, flags };
  throw new Error(`unknown command ${name}`);
}

function flag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function helpText(): string {
  return [
    "t3-mcp-events-wake",
    "",
    "  auth                 Authorize against T3 with OAuth and save tokens locally",
    "  register             Add a thread or run to the local registry",
    "  unregister           Remove a thread or run from the local registry",
    "  run                  Poll MCP Events and POST wakes",
    "  status               Show cursor age, last poll, outbox counts, and auth state",
    "                       --json prints one JSON object and omits raw cursors and secrets",
    "  replay               Re-attempt failed outbox rows. retry-failed is an alias",
    "  init                 Write a .env and print the routine prompt for a preset",
    "  cf-init              Write wrangler.local.toml and optionally deploy the Worker",
    "  doctor               Check config, token file, lock, store, and MCP readiness",
    "  service              Print, install, or remove a user service unit",
    "",
    "register and unregister flags:",
    "  --environment-id     Environment id. Defaults to ENVIRONMENT_ID",
    "  --thread-id          Thread id",
    "  --run-id             Run id. Omit to watch the thread",
    "  --project-id         Project id",
    "  --title              Optional title",
    "  --link               Optional official thread link",
    "  --chat-id            Optional chat routing id",
    "  --conversation-id    Optional conversation routing id",
    "  --session-id         Optional session routing id",
    "  --reply-to           Optional reply target",
    "  --webhook-target     Named webhook target. Falls back to project, environment, then the default URL",
    "",
    "replay flags:",
    "  --id                 Re-attempt one failed outbox id",
    "  --limit              Maximum failed rows. Default 20",
    "  --dry-run            Print matching rows and do not POST",
    "",
    "init flags:",
    "  --t3-mcp-url         T3 MCP URL. https, or http on localhost or 127.0.0.1",
    "  --webhook-url        Webhook URL. https, or http on localhost or 127.0.0.1",
    "  --webhook-secret     Webhook bearer secret. Written to the env file only",
    "  --environment-id     Environment UUID",
    "  --auto-enroll-prefix Optional title prefix",
    "  --auto-enroll-project-id Optional project UUID",
    "  --auto-enroll-environment-id Optional environment UUID",
    "  --auto-enroll-all    Set AUTO_ENROLL_ENVIRONMENT_IDS to the environment id",
    "  --preset             notify-only, assist, or autopilot. Default notify-only",
    "  --out                Env file path. Default .env in the working directory",
    "  --force              Overwrite an existing env file",
    "  --skip-auth          Do not run OAuth after writing the env file",
    "  --yes                Do not prompt. -y is the short form",
    "",
    "cf-init flags:",
    "  --t3-mcp-url         T3 MCP URL. Must be https://",
    "  --public-base-url    Worker origin. Must be https://. A trailing slash is removed",
    "  --environment-id     Environment UUID",
    "  --worker-name        Defaults from a workers.dev host, otherwise t3-mcp-events-wake",
    "  --out                Config path. Default wrangler.local.toml in the working directory",
    "  --auto-enroll-all    Write AUTO_ENROLL_ENVIRONMENT_IDS. This is the default",
    "  --no-auto-enroll     Omit AUTO_ENROLL_ENVIRONMENT_IDS",
    "  --enable-mcp-proxy   Set ENABLE_MCP_PROXY to true",
    "  --deny-tools         Comma-separated MCP_PROXY_DENY_TOOLS. Default empty",
    "  --webhook-url        Wake URL. Required with --deploy. Must be https://",
    "  --webhook-secret     Wake secret. Required with --deploy. Never written to the toml",
    "  --deploy             Deploy, push secrets on stdin, ping, and print the OAuth URL",
    "  --force              Overwrite an existing output file",
    "  --yes                Do not prompt. -y is the short form",
    "",
    "doctor flags:",
    "  --json               Print one JSON object",
    "  --offline            Skip the MCP network probe",
    "  --ping               POST daemon.ping to the default webhook",
    "",
    "service subcommands:",
    "  service print        Render the unit or plist",
    "  service install      Write the unit or plist and print the activation command",
    "  service uninstall    Remove the unit or plist",
    "",
    "service flags:",
    "  --platform           linux or darwin. Default is this operating system",
    "  --env-file           Env file path. Default .env in the working directory",
    "  --dir                Service directory. Tests should pass a temporary directory",
    "  --dry-run            Print the target path and rendered text",
    "  --apply              Run systemctl --user or launchctl",
  ].join("\n");
}

function serviceAction(args: readonly string[]): ServiceAction {
  const action = args[0];
  if (args.length > 1 || (action !== "print" && action !== "install" && action !== "uninstall")) {
    throw new Error("service requires print, install, or uninstall");
  }
  return action;
}

function openStore(config: Config): Store {
  return new Store(config.databasePath);
}

export function installStopHandlers(abort: () => void): () => void {
  let stopped = false;
  const onStop = () => {
    if (stopped) {
      process.exit(0);
      return;
    }
    stopped = true;
    abort();
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  return () => {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  };
}

function requireThread(flags: Map<string, string | true>, config: Config): {
  environmentId: string;
  threadId: string;
  runId: string | null;
  projectId: string | null;
  title: string | null;
  link: string | null;
  chatId: string | null;
  conversationId: string | null;
  sessionId: string | null;
  replyTo: string | null;
  webhookTarget: string | null;
} {
  const environmentId = flag(flags, "environment-id") ?? config.environmentId;
  const threadId = flag(flags, "thread-id");
  if (!environmentId) throw new Error("--environment-id or ENVIRONMENT_ID is required");
  if (!threadId) throw new Error("--thread-id is required");
  return {
    environmentId,
    threadId,
    runId: flag(flags, "run-id") ?? null,
    projectId: flag(flags, "project-id") ?? null,
    title: flag(flags, "title") ?? null,
    link: flag(flags, "link") ?? null,
    chatId: flag(flags, "chat-id") ?? null,
    conversationId: flag(flags, "conversation-id") ?? null,
    sessionId: flag(flags, "session-id") ?? null,
    replyTo: flag(flags, "reply-to") ?? null,
    webhookTarget: flag(flags, "webhook-target") ?? null,
  };
}

function positiveFlag(flags: Map<string, string | true>, name: string, fallback: number): number {
  const raw = flag(flags, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive integer`);
  return parsed;
}

const STARTUP_RECONNECT_MAX_DELAY_MS = 30_000;
const REAUTH_ALERT_WINDOW_MS = 86_400_000;

export async function connectWithStartupRetry<T>(input: {
  interactive: boolean;
  maxAttempts: number;
  signal?: AbortSignal;
  clock: Clock;
  log: Logger;
  connect: () => Promise<T>;
}): Promise<T> {
  let delay = 1_000;
  let retries = 0;
  for (;;) {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error
        ? input.signal.reason
        : new DOMException("aborted", "AbortError");
    }
    try {
      return await input.connect();
    } catch (error) {
      if (input.signal?.aborted) throw error;
      if (input.interactive || !(error instanceof TransientError)) throw error;
      if (retries >= input.maxAttempts) throw error;
      retries += 1;
      input.log.log(`startup reconnect attempt=${retries} delayMs=${delay}`);
      await input.clock.sleep(delay, input.signal);
      delay = Math.min(delay * 2, STARTUP_RECONNECT_MAX_DELAY_MS);
    }
  }
}

function publicRegistration(row: Registration) {
  return {
    environmentId: row.environmentId,
    threadId: row.threadId,
    runId: row.runId,
    projectId: row.projectId,
    title: row.title,
    link: row.link,
    chatId: row.chatId,
    conversationId: row.conversationId,
    sessionId: row.sessionId,
    replyTo: row.replyTo,
    webhookTarget: row.webhookTarget,
    registeredAt: row.registeredAt,
    lastEventType: row.lastEventType,
    lastKnownStatus: row.lastKnownStatus,
    lastOutcome: row.lastOutcome,
    lastNoticeClass: row.lastNoticeClass,
  };
}

async function maybeSendReauthAlert(
  config: Config,
  store: Store,
  log: Logger,
  status: 401 | 403,
  at: string,
): Promise<void> {
  if (!config.reauthAlertEnabled) return;
  const previous = store.reauthAlertSentAt();
  if (previous !== null) {
    const then = Date.parse(previous);
    if (!Number.isNaN(then) && Date.parse(at) - then < REAUTH_ALERT_WINDOW_MS) return;
  }
  const body: ReauthAlertBody = {
    schemaVersion: 1,
    source: "daemon",
    eventType: "daemon.reauth_required",
    occurredAt: at,
    environmentId: config.environmentId,
    httpStatus: status,
    hint: REAUTH_HINT,
    untrusted: true,
  };
  try {
    const delivery = resolveWebhookDelivery(config, null);
    const channel = delivery
      ? (defaultChannelConfig(config, delivery) ?? {
          kind: "bearer" as const,
          url: delivery.url,
          secret: delivery.secret,
        })
      : undefined;
    if (!delivery || !channel || !isChannelConfigured(channel)) {
      log.log("reauth alert failed");
      return;
    }
    const result = await postChannelWake({
      channel,
      body,
      dedupKey: `reauth:${config.environmentId}`,
      fetchImpl: globalThis.fetch,
      clock: systemClock,
      log,
      timeoutMs: config.webhookTimeoutMs,
    });
    if (result.outcome === "accepted") {
      store.markReauthAlertSent(at);
    } else {
      log.log("reauth alert failed");
    }
  } catch {
    log.log("reauth alert failed");
  }
}

function printAuthStatus(store: Store): void {
  const auth = store.authView();
  if (auth.status === "reauth_required") {
    process.stdout.write(
      `auth status=reauth_required http=${auth.httpStatus ?? "unknown"} at=${auth.at ?? "unknown"}\n`,
    );
    process.stdout.write(`hint: ${REAUTH_HINT}\n`);
    return;
  }
  process.stdout.write(`auth status=${auth.status}\n`);
}

function logReauth(log: { log(line: string): void }, status: 401 | 403): void {
  log.log(`auth_status=reauth_required auth_error_status=${status} hint=${REAUTH_HINT}`);
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  const parsed = parse(argv);
  if (parsed.command === "help") {
    process.stdout.write(`${helpText()}\n`);
    return 0;
  }
  if (parsed.command === "init") {
    return runInit({
      flags: parsed.flags,
      cwd,
      env,
      interactive: process.stdin.isTTY === true,
    });
  }
  if (parsed.command === "cf-init") {
    return runCfInit({
      flags: parsed.flags,
      cwd,
      interactive: process.stdin.isTTY === true,
    });
  }
  if (parsed.command === "service") {
    return runService({
      action: serviceAction(parsed.args),
      cwd,
      env,
      platform: flag(parsed.flags, "platform"),
      envFile: flag(parsed.flags, "env-file"),
      dir: flag(parsed.flags, "dir"),
      dryRun: parsed.flags.has("dry-run"),
      apply: parsed.flags.has("apply"),
    });
  }
  const config = loadConfig(env, { cwd });
  if (parsed.command === "doctor") {
    return runDoctor({
      config,
      offline: parsed.flags.has("offline"),
      ping: parsed.flags.has("ping"),
      json: parsed.flags.has("json"),
    });
  }
  if (parsed.command === "auth") assertAuthConfig(config);
  if (parsed.command === "run" || parsed.command === "replay") assertRuntimeConfig(config);
  const log = createLogger(redactionSecrets(config));
  if (parsed.command === "register" || parsed.command === "unregister" || parsed.command === "status") {
    const store = openStore(config);
    try {
      if (parsed.command === "status") {
        const now = Date.now();
        const cursors = store.cursorViews();
        if (parsed.flags.has("json")) {
          const body = {
            cursors: cursors.map((cursor) => {
              const updated = cursor.updatedAt ? Date.parse(cursor.updatedAt) : Number.NaN;
              return {
                eventType: cursor.eventType,
                present: cursor.cursor !== null,
                ageMs: Number.isNaN(updated) ? null : now - updated,
              };
            }),
            lastPollAt: store.lastPollAt(),
            outbox: store.counts(),
            registrations: store.listRegistrations().map(publicRegistration),
            auth: store.authView(),
          };
          process.stdout.write(`${JSON.stringify(body)}\n`);
          return 0;
        }
        if (cursors.length === 0) process.stdout.write("cursor none\n");
        for (const cursor of cursors) {
          const updated = cursor.updatedAt ? Date.parse(cursor.updatedAt) : Number.NaN;
          const age = Number.isNaN(updated) ? "unknown" : String(now - updated);
          process.stdout.write(
            `cursor ${cursor.eventType} present=${cursor.cursor === null ? "no" : "yes"} ageMs=${age}\n`,
          );
        }
        process.stdout.write(`lastPollAt=${store.lastPollAt() ?? "none"}\n`);
        const counts = store.counts();
        process.stdout.write(
          `outbox pending=${counts.pending} accepted=${counts.accepted} failed=${counts.failed}\n`,
        );
        process.stdout.write(`registrations=${store.listRegistrations().length}\n`);
        printAuthStatus(store);
        return 0;
      }
      const target = requireThread(parsed.flags, config);
      const now = new Date().toISOString();
      if (parsed.command === "register") {
        store.upsertRegistration({
          ...emptyRegistration({
            environmentId: target.environmentId,
            threadId: target.threadId,
            runId: target.runId,
            projectId: target.projectId,
            title: target.title,
            link: target.link,
            registeredAt: now,
          }),
          chatId: target.chatId,
          conversationId: target.conversationId,
          sessionId: target.sessionId,
          replyTo: target.replyTo,
          webhookTarget: target.webhookTarget,
        });
        store.clearRetiredThread(target.environmentId, target.threadId);
      } else {
        const removed = store.removeRegistration(target.environmentId, target.threadId, target.runId);
        if (!removed) {
          process.stderr.write("registration not found\n");
          return 1;
        }
      }
      writeRegistry(config.registryPath, store.listRegistrations(), now);
      process.stdout.write(`${parsed.command} ok\n`);
      return 0;
    } finally {
      store.close();
    }
  }
  const interactive = process.stdin.isTTY === true;
  if (parsed.command === "auth") {
    try {
      const session = await connectInteractive(
        config,
        log,
        (url) => {
          process.stdout.write(`${url.toString()}\n`);
        },
        { interactive },
      );
      await session.close();
      const authStore = openStore(config);
      try {
        noteAuth(authStore, { kind: "ok" });
      } finally {
        authStore.close();
      }
      process.stdout.write("auth ok\n");
      return 0;
    } catch (error) {
      if (error instanceof ReauthRequiredError) {
        const authStore = openStore(config);
        try {
          noteAuth(authStore, { kind: "reauth", status: error.status, at: new Date().toISOString() });
        } finally {
          authStore.close();
        }
        logReauth(log, error.status);
        return 2;
      }
      throw error;
    }
  }
  if (parsed.command === "replay") {
    const store = openStore(config);
    try {
      const idRaw = flag(parsed.flags, "id");
      let id: number | undefined;
      if (idRaw !== undefined) {
        const parsedId = Number(idRaw);
        if (!Number.isInteger(parsedId) || parsedId <= 0) throw new Error("--id must be a positive integer");
        id = parsedId;
      }
      const result = await replayFailed({
        store,
        config,
        log,
        fetchImpl: globalThis.fetch,
        clock: systemClock,
        id,
        limit: positiveFlag(parsed.flags, "limit", 20),
        dryRun: parsed.flags.has("dry-run"),
      });
      for (const item of result.items) {
        process.stdout.write(`replay id=${item.id} target=${item.target} result=${item.action}\n`);
      }
      if (result.items.length === 0 && !result.stoppedForRateLimit) process.stdout.write("replay none\n");
      if (result.stoppedForRateLimit) process.stdout.write("replay stopped, rate limit reached\n");
      return 0;
    } finally {
      store.close();
    }
  }
  const lockPath = `${config.databasePath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const held = acquireInstanceLock(lockPath);
  const stop = new AbortController();
  const removeStopHandlers = installStopHandlers(() => stop.abort());
  let store: Store | undefined;
  let session: Awaited<ReturnType<typeof connectInteractive>> | undefined;
  try {
    store = openStore(config);
    session = await connectWithStartupRetry({
      interactive,
      maxAttempts: config.startupReconnectMaxAttempts,
      signal: stop.signal,
      clock: systemClock,
      log,
      connect: () =>
        connectInteractive(
          config,
          log,
          (url) => {
            process.stdout.write(`${url.toString()}\n`);
          },
          { interactive, signal: stop.signal },
        ),
    });
    await runCycles({
      config,
      session,
      store,
      clock: systemClock,
      log,
      fetchImpl: globalThis.fetch,
      maxCycles: Number.POSITIVE_INFINITY,
      signal: stop.signal,
      reconnect: async () => {
        const next = await connectInteractive(config, log, () => undefined, {
          interactive: false,
          signal: stop.signal,
        });
        session = next;
        return next;
      },
    });
    return 0;
  } catch (error) {
    if (stop.signal.aborted) return 0;
    if (error instanceof ReauthRequiredError && store) {
      const at = new Date().toISOString();
      noteAuth(store, { kind: "reauth", status: error.status, at });
      logReauth(log, error.status);
      await maybeSendReauthAlert(config, store, log, error.status, at);
      return env.T3_WAKE_SUPERVISED === "launchd" ? 0 : 2;
    }
    const message = error instanceof Error ? error.message : "run failed";
    log.log(message);
    return 1;
  } finally {
    removeStopHandlers();
    await session?.close().catch(() => undefined);
    store?.close();
    held.release();
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2), process.env, process.cwd())
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "failed";
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}
