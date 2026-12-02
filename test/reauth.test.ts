import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { noteAuth, REAUTH_HINT } from "../src/auth-state.ts";
import type { Clock } from "../src/clock.ts";
import type { Config } from "../src/config.ts";
import { main } from "../src/cli.ts";
import { runCycles } from "../src/loop.ts";
import { createLogger } from "../src/redact.ts";
import type { EventsSession } from "../src/session.ts";
import { Store } from "../src/store.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";
const SECRET = "fixture-bearer-secret-9f3c";

function withUntty<T>(run: () => Promise<T>): Promise<T> {
  const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
  const previous = stdin.isTTY;
  Object.defineProperty(stdin, "isTTY", { value: false, configurable: true });
  return run().finally(() => {
    Object.defineProperty(stdin, "isTTY", { value: previous, configurable: true });
  });
}

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await run();
    return { code, out, err };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

async function listen(status: 401 | 403): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("auth mock has no port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

test("HTTP 401 and 403 record reauth state and status prints the hint", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-reauth-"));
  const server = await listen(401);
  const forbidden = await listen(403);
  const env = {
    T3_MCP_URL: server.url,
    GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
    GROK_BOT_WEBHOOK_SECRET: SECRET,
    ENVIRONMENT_ID: ENV_ID,
    DATABASE_PATH: join(dir, "wake.sqlite"),
    REGISTRY_PATH: join(dir, "registry.json"),
  };
  try {
    await withUntty(async () => {
      const auth = await capture(() => Promise.race([
        main(["auth"], env, dir),
        new Promise<number>((_resolve, reject) => {
          setTimeout(() => reject(new Error("auth hung")), 8_000);
        }),
      ]));
      assert.equal(auth.code, 2);
      assert.match(auth.err, new RegExp(`auth_error_status=401`));
      assert.match(auth.err, new RegExp(REAUTH_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.equal(auth.err.includes(SECRET), false);
      const status = await capture(() => main(["status"], env, dir));
      assert.equal(status.code, 0);
      assert.match(status.out, /auth status=reauth_required http=401 /);
      assert.match(status.out, /hint: run npm start -- auth/);
      assert.equal(status.out.includes(SECRET), false);

      const again = await capture(() => Promise.race([
        main(["auth"], { ...env, T3_MCP_URL: forbidden.url }, dir),
        new Promise<number>((_resolve, reject) => {
          setTimeout(() => reject(new Error("auth hung")), 8_000);
        }),
      ]));
      assert.equal(again.code, 2);
      const after = await capture(() => main(["status"], { ...env, T3_MCP_URL: forbidden.url }, dir));
      assert.match(after.out, /auth status=reauth_required http=403 /);
    });
  } finally {
    await server.close();
    await forbidden.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("run HTTP 401 records reauth state", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-reauth-run-"));
  const server = await listen(401);
  const env = {
    T3_MCP_URL: server.url,
    GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
    GROK_BOT_WEBHOOK_SECRET: SECRET,
    ENVIRONMENT_ID: ENV_ID,
    DATABASE_PATH: join(dir, "wake.sqlite"),
    REGISTRY_PATH: join(dir, "registry.json"),
  };
  try {
    await withUntty(async () => {
      const run = await capture(() => Promise.race([
        main(["run"], env, dir),
        new Promise<number>((_resolve, reject) => {
          setTimeout(() => reject(new Error("run hung")), 8_000);
        }),
      ]));
      assert.equal(run.code, 2);
      assert.match(run.err, /auth_error_status=401/);
      assert.match(run.err, /run npm start -- auth/);
      const status = await capture(() => main(["status"], env, dir));
      assert.match(status.out, /auth status=reauth_required http=401 /);
    });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("successful auth bookkeeping and a successful connect clear reauth state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-reauth-clear-"));
  const databasePath = join(dir, "wake.sqlite");
  const store = new Store(databasePath);
  try {
    store.setAuthFailure(403, "2026-11-01T00:00:00.000Z");
    noteAuth(store, { kind: "ok" });
    assert.equal(store.authView().status, "ok");
    assert.equal(store.authView().httpStatus, null);
    store.setAuthFailure(401, "2026-11-01T00:00:00.000Z");
    const config: Config = {
      t3McpUrl: "https://example.invalid/mcp",
      oauthTokenPath: join(dir, "oauth-tokens.json"),
      oauthCallbackPort: 9,
      oauthRedirectUrl: "http://127.0.0.1:9/callback",
      oauthTimeoutMs: 1000,
      webhookUrl: "https://example.invalid/hooks/routine",
      webhookSecret: SECRET,
      databasePath,
      registryPath: join(dir, "registry.json"),
      environmentId: ENV_ID,
      whitelist: { environmentIds: [], threadIds: [], runIds: [] },
      workflowRunIds: [],
      pollIntervalMs: 0,
      pollMinIntervalMs: 0,
      pollMaxEvents: 50,
      pollMaxAgeMs: null,
      includeSubagentChildren: false,
      maxSendsPerHour: 60,
      mcpRequestTimeoutMs: 30_000,
      webhookTimeoutMs: 15_000,
      webhookTargets: {},
      webhookTargetByProject: {},
      webhookTargetByEnvironment: {},
      enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
      autoUnregister: false,
      autoEnrollIntervalMs: 30_000,
      outboxMaxAttempts: 5,
      startupReconnectMaxAttempts: 5,
      reauthAlertEnabled: false,
      retentionDays: 30,
    };
    const session: EventsSession = {
      async assertReady() {
        return {
          pollTypes: ["thread.run_settled", "thread.needs_input"],
          watch: "absent",
          unknownNames: [],
        };
      },
      async poll() {
        return { events: [], cursor: "quiet", hasMore: false, truncated: false, nextPollMs: null };
      },
      async readThread() {
        return { available: false };
      },
      async listThreads() {
        return { available: false };
      },
      async close() {},
    };
    const clock: Clock = { now: () => Date.parse("2026-11-01T00:00:00.000Z"), sleep: async () => undefined };
    await runCycles({
      config,
      session,
      store,
      clock,
      log: createLogger([SECRET], () => undefined),
      fetchImpl: async () => new Response("{}", { status: 200 }),
      maxCycles: 1,
    });
    assert.equal(store.authView().status, "ok");
    assert.equal(store.authView().httpStatus, null);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
