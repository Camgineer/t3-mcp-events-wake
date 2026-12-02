import { pathToFileURL } from "node:url";

import { noteAuth, REAUTH_HINT } from "./auth-state.ts";
import { systemClock } from "./clock.ts";
import { assertAuthConfig, assertRuntimeConfig, loadConfig, redactionSecrets, type Config } from "./config.ts";
import { emptyRegistration } from "./store.ts";
import { runCycles } from "./loop.ts";
import { replayFailed } from "./replay.ts";
import { writeRegistry } from "./registry.ts";
import { createLogger } from "./redact.ts";
import { ReauthRequiredError } from "./session.ts";
import { connectInteractive } from "./sdk-session.ts";
import { Store } from "./store.ts";

type Command = "auth" | "register" | "unregister" | "run" | "status" | "replay" | "help";

type Parsed = {
  command: Command;
  flags: Map<string, string | true>;
};

function parse(argv: readonly string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") continue;
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equals = body.indexOf("=");
      if (equals >= 0) {
        flags.set(body.slice(0, equals), body.slice(equals + 1));
      } else {
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith("--")) {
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
  if (name === "help" || flags.has("help")) return { command: "help", flags };
  if (
    name === "auth" ||
    name === "register" ||
    name === "unregister" ||
    name === "run" ||
    name === "status" ||
    name === "replay"
  ) {
    return { command: name, flags };
  }
  if (name === "retry-failed") return { command: "replay", flags };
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
    "  replay               Re-attempt failed outbox rows. retry-failed is an alias",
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
  ].join("\n");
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
  const config = loadConfig(env, { cwd });
  if (parsed.command === "auth") assertAuthConfig(config);
  if (parsed.command === "run" || parsed.command === "replay") assertRuntimeConfig(config);
  const log = createLogger(redactionSecrets(config));
  if (parsed.command === "register" || parsed.command === "unregister" || parsed.command === "status") {
    const store = openStore(config);
    try {
      if (parsed.command === "status") {
        const now = Date.now();
        const cursors = store.cursorViews();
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
  const store = openStore(config);
  const stop = new AbortController();
  const removeStopHandlers = installStopHandlers(() => stop.abort());
  let session: Awaited<ReturnType<typeof connectInteractive>> | undefined;
  try {
    session = await connectInteractive(
      config,
      log,
      (url) => {
        process.stdout.write(`${url.toString()}\n`);
      },
      { interactive, signal: stop.signal },
    );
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
    if (error instanceof ReauthRequiredError) {
      noteAuth(store, { kind: "reauth", status: error.status, at: new Date().toISOString() });
      logReauth(log, error.status);
      return 2;
    }
    const message = error instanceof Error ? error.message : "run failed";
    log.log(message);
    return 1;
  } finally {
    removeStopHandlers();
    await session?.close().catch(() => undefined);
    store.close();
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
