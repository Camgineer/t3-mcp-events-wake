import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as sharedChannels from "../src/channels.ts";
import * as cfChannels from "../src/cf/channels.ts";
import type { Clock } from "../src/clock.ts";
import { assertRuntimeConfig, loadConfig, type Config } from "../src/config.ts";
import type { WebhookBody } from "../src/domain.ts";
import { runCycles } from "../src/loop.ts";
import type { PollSelection } from "../src/protocol.ts";
import { replayFailed } from "../src/replay.ts";
import type { EventsSession } from "../src/session.ts";
import { Store } from "../src/store.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENV = "00000000-0000-4000-8000-000000000001";
const THREAD = "00000000-0000-4000-8000-000000000002";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const BEARER_SECRET = "fixture-bearer-secret-9f3c";
const ALERT_SECRET = "fixture-alert-secret-aa11";
const ALERT_URL = "https://example.invalid/hooks/alerts";
const TOKEN = "12345:telegram-bot-secret";
const NODE_IMPORT = /(?:from\s+|require\(\s*|import\(\s*)["']node:/;

const baseEnv = {
  T3_MCP_URL: "https://example.invalid/mcp",
  ENVIRONMENT_ID: ENV,
  GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
  GROK_BOT_WEBHOOK_SECRET: BEARER_SECRET,
};

function clockAt(start: number): Clock {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function baseConfig(dir: string, overrides?: Partial<Config>): Config {
  return {
    t3McpUrl: "https://example.invalid/mcp",
    oauthTokenPath: join(dir, "oauth-tokens.json"),
    oauthCallbackPort: 9,
    oauthRedirectUrl: "http://127.0.0.1:9/callback",
    oauthTimeoutMs: 1000,
    webhookUrl: "https://example.invalid/hooks/routine",
    webhookSecret: BEARER_SECRET,
    databasePath: join(dir, "wake.sqlite"),
    registryPath: join(dir, "registry.json"),
    environmentId: ENV,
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
    webhookTargets: { alerts: { url: ALERT_URL, secret: ALERT_SECRET } },
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    autoEnrollIntervalMs: 30_000,
    outboxMaxAttempts: 5,
    startupReconnectMaxAttempts: 5,
    reauthAlertEnabled: false,
    retentionDays: 30,
    ...overrides,
  };
}

function inputBody(eventId: string): WebhookBody {
  return {
    schemaVersion: 1,
    source: "events",
    eventType: "thread.needs_input",
    eventId,
    occurredAt: WHEN,
    environmentId: ENV,
    projectId: null,
    threadId: THREAD,
    runId: null,
    requestId: eventId,
    outcome: null,
    kind: "user_input",
    untrusted: true,
    notice: { class: "user_question", requestId: eventId },
    title: "Need a decision",
  };
}

const ready: PollSelection = {
  pollTypes: ["thread.run_settled", "thread.needs_input"],
  watch: "absent",
  unknownNames: [],
};

const session: EventsSession = {
  async assertReady() {
    return ready;
  },
  async poll() {
    throw new Error("poll was not expected");
  },
  async readThread() {
    return { available: false };
  },
  async listThreads() {
    return { available: false };
  },
  async close() {},
};

type Hit = { url: string; headers: Record<string, string>; body: string };

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key.toLowerCase()] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) record[key.toLowerCase()] = value;
    return record;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) record[key.toLowerCase()] = String(value);
  }
  return record;
}

function outboxStates(path: string): string[] {
  const db = new DatabaseSync(path);
  const rows = db.prepare("SELECT state FROM outbox ORDER BY id").all() as Array<{ state: string }>;
  db.close();
  return rows.map((row) => row.state);
}

async function deliver(
  mode: "loop" | "replay",
  config: Config,
  rows: ReadonlyArray<{ eventId: string; target: string | null }>,
): Promise<{ hits: Hit[]; lines: string[] }> {
  const store = new Store(config.databasePath);
  const hits: Hit[] = [];
  const lines: string[] = [];
  try {
    for (const row of rows) {
      const accepted = store.acceptWake(
        { dedupKey: `input:${THREAD}:${row.eventId}`, body: inputBody(row.eventId) },
        WHEN,
        row.target,
      );
      assert.equal(accepted, true);
      if (mode === "replay") {
        const pending = store.pendingOutbox(20).find((item) => item.dedupKey.endsWith(row.eventId));
        if (!pending) throw new Error("missing outbox row");
        store.markOutbox(pending.id, "failed", WHEN, "delivery failed");
      }
    }
    const fetchImpl = async (url: string, init?: RequestInit) => {
      hits.push({
        url,
        headers: headerRecord(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(null, { status: 204 });
    };
    const log = { log: (line: string) => lines.push(line) };
    if (mode === "loop") {
      await runCycles({
        config,
        session,
        store,
        clock: clockAt(NOW),
        log,
        fetchImpl,
        maxCycles: 1,
      });
    } else {
      await replayFailed({
        store,
        config,
        log,
        fetchImpl,
        clock: clockAt(NOW),
        limit: 20,
        dryRun: false,
      });
    }
  } finally {
    store.close();
  }
  return { hits, lines };
}

test("shared channels module is Workers-safe and the Cloudflare file re-exports it", async () => {
  const channelsText = await readFile(join(ROOT, "src", "channels.ts"), "utf8");
  const reexportText = await readFile(join(ROOT, "src", "cf", "channels.ts"), "utf8");
  assert.equal(NODE_IMPORT.test(channelsText), false);
  assert.equal(NODE_IMPORT.test(reexportText), false);
  assert.match(reexportText, /export \* from ["']\.\.\/channels\.ts["'];/);
  assert.equal(cfChannels.postChannelWake, sharedChannels.postChannelWake);
  assert.equal(cfChannels.normalizeNtfyUrl, sharedChannels.normalizeNtfyUrl);
  assert.equal(cfChannels.normalizeT3McpUrl, sharedChannels.normalizeT3McpUrl);
  assert.equal(cfChannels.normalizeWebhookSecret, sharedChannels.normalizeWebhookSecret);
  assert.equal(cfChannels.formatHumanWake, sharedChannels.formatHumanWake);
  assert.equal(cfChannels.isReceiverKind, sharedChannels.isReceiverKind);
  assert.equal(cfChannels.isChannelConfigured, sharedChannels.isChannelConfigured);
  assert.equal(cfChannels.normalizeNtfyUrl("desk-alerts"), "https://ntfy.sh/desk-alerts");
});

test("node env example documents the optional channel settings", async () => {
  const example = await readFile(join(ROOT, "deploy", "node.env.example"), "utf8");
  assert.match(example, /^# WEBHOOK_KIND=bearer$/m);
  assert.match(example, /^# WEBHOOK_CHAT_ID=$/m);
  assert.equal(example.includes("\nWEBHOOK_KIND="), false);
  assert.equal(example.includes("\nWEBHOOK_CHAT_ID="), false);
});

test("bearer stays the default and still requires a URL and secret", () => {
  const config = loadConfig(baseEnv);
  assert.equal(config.webhookKind, "bearer");
  assert.equal(config.webhookChatId, "");
  assert.equal(config.webhookSecret, BEARER_SECRET);
  assert.doesNotThrow(() => assertRuntimeConfig(config));
  const prefixed = loadConfig({ ...baseEnv, GROK_BOT_WEBHOOK_SECRET: "Bearer keep-me" });
  assert.equal(prefixed.webhookSecret, "Bearer keep-me");
  assert.equal(loadConfig({ ...baseEnv, WEBHOOK_KIND: "" }).webhookKind, "bearer");
  assert.throws(
    () => assertRuntimeConfig(loadConfig({ ...baseEnv, GROK_BOT_WEBHOOK_URL: "" })),
    /GROK_BOT_WEBHOOK_URL is required/,
  );
  assert.throws(
    () => assertRuntimeConfig(loadConfig({ ...baseEnv, GROK_BOT_WEBHOOK_SECRET: "" })),
    /GROK_BOT_WEBHOOK_SECRET is required/,
  );
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          T3_MCP_URL: baseEnv.T3_MCP_URL,
          WEBHOOK_KIND: "bearer",
          GROK_BOT_WEBHOOK_URL: baseEnv.GROK_BOT_WEBHOOK_URL,
          GROK_BOT_WEBHOOK_SECRET: BEARER_SECRET,
        }),
      ),
    /ENVIRONMENT_ID is required/,
  );
});

test("ntfy accepts a bare topic and an optional secret", () => {
  const config = loadConfig({
    ...baseEnv,
    WEBHOOK_KIND: " ntfy ",
    GROK_BOT_WEBHOOK_URL: " desk-alerts ",
    GROK_BOT_WEBHOOK_SECRET: "",
  });
  assert.equal(config.webhookKind, "ntfy");
  assert.equal(config.webhookUrl, "https://ntfy.sh/desk-alerts");
  assert.equal(config.webhookSecret, "");
  assert.doesNotThrow(() => assertRuntimeConfig(config));
  const withToken = loadConfig({
    ...baseEnv,
    WEBHOOK_KIND: "ntfy",
    GROK_BOT_WEBHOOK_URL: "https://ntfy.example/team",
    GROK_BOT_WEBHOOK_SECRET: "Bearer ntfy-token",
  });
  assert.equal(withToken.webhookUrl, "https://ntfy.example/team");
  assert.equal(withToken.webhookSecret, "ntfy-token");
  assert.doesNotThrow(() => assertRuntimeConfig(withToken));
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          ...baseEnv,
          WEBHOOK_KIND: "ntfy",
          GROK_BOT_WEBHOOK_URL: "",
          GROK_BOT_WEBHOOK_SECRET: "",
        }),
      ),
    /GROK_BOT_WEBHOOK_URL is required/,
  );
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          ...baseEnv,
          WEBHOOK_KIND: "ntfy",
          GROK_BOT_WEBHOOK_URL: "http://ntfy.sh/alerts",
          GROK_BOT_WEBHOOK_SECRET: "",
        }),
      ),
    /GROK_BOT_WEBHOOK_URL must be https/,
  );
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          ...baseEnv,
          WEBHOOK_KIND: "ntfy",
          GROK_BOT_WEBHOOK_URL: "https://user:pass@ntfy.example/team",
          GROK_BOT_WEBHOOK_SECRET: "",
        }),
      ),
    /GROK_BOT_WEBHOOK_URL must be https/,
  );
});

test("discord, slack, and feishu accept one https URL and no secret", () => {
  for (const kind of ["discord", "slack", "feishu"] as const) {
    const config = loadConfig({
      ...baseEnv,
      WEBHOOK_KIND: kind,
      GROK_BOT_WEBHOOK_URL: `https://${kind}.example/hook/one`,
      GROK_BOT_WEBHOOK_SECRET: "",
    });
    assert.equal(config.webhookKind, kind);
    assert.equal(config.webhookUrl, `https://${kind}.example/hook/one`);
    assert.equal(config.webhookSecret, "");
    assert.doesNotThrow(() => assertRuntimeConfig(config));
  }
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          ...baseEnv,
          WEBHOOK_KIND: "slack",
          GROK_BOT_WEBHOOK_URL: "http://hooks.slack.com/services/T/B/x",
          GROK_BOT_WEBHOOK_SECRET: "",
        }),
      ),
    /GROK_BOT_WEBHOOK_URL must be https/,
  );
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          ...baseEnv,
          WEBHOOK_KIND: "discord",
          GROK_BOT_WEBHOOK_URL: "https://user:pass@discord.example/hook",
          GROK_BOT_WEBHOOK_SECRET: "",
        }),
      ),
    /GROK_BOT_WEBHOOK_URL must be https/,
  );
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          ...baseEnv,
          WEBHOOK_KIND: "feishu",
          GROK_BOT_WEBHOOK_URL: "",
          GROK_BOT_WEBHOOK_SECRET: "",
        }),
      ),
    /GROK_BOT_WEBHOOK_URL is required/,
  );
});

test("telegram requires a bot token and chat id, and does not require a URL", async () => {
  const config = loadConfig({
    T3_MCP_URL: baseEnv.T3_MCP_URL,
    ENVIRONMENT_ID: ENV,
    WEBHOOK_KIND: "telegram",
    GROK_BOT_WEBHOOK_SECRET: `Bearer ${TOKEN}`,
    WEBHOOK_CHAT_ID: " 4242 ",
  });
  assert.equal(config.webhookUrl, "");
  assert.equal(config.webhookSecret, TOKEN);
  assert.equal(config.webhookChatId, "4242");
  assert.doesNotThrow(() => assertRuntimeConfig(config));
  const alias = loadConfig({
    T3_MCP_URL: baseEnv.T3_MCP_URL,
    ENVIRONMENT_ID: ENV,
    WEBHOOK_KIND: "telegram",
    WEBHOOK_SECRET: "12345:alias-token",
    WEBHOOK_CHAT_ID: "77",
  });
  assert.equal(alias.webhookSecret, "12345:alias-token");
  assert.doesNotThrow(() => assertRuntimeConfig(alias));
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          T3_MCP_URL: baseEnv.T3_MCP_URL,
          ENVIRONMENT_ID: ENV,
          WEBHOOK_KIND: "telegram",
          WEBHOOK_SECRET: "12345:alias-token",
        }),
      ),
    /WEBHOOK_CHAT_ID is required/,
  );
  assert.throws(
    () =>
      assertRuntimeConfig(
        loadConfig({
          T3_MCP_URL: baseEnv.T3_MCP_URL,
          ENVIRONMENT_ID: ENV,
          WEBHOOK_KIND: "telegram",
          WEBHOOK_CHAT_ID: "77",
        }),
      ),
    /GROK_BOT_WEBHOOK_SECRET is required/,
  );
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-node-channel-"));
  try {
    await writeFile(join(dir, "token.txt"), `Bearer 999:file-token\n`);
    const fromFile = loadConfig(
      {
        T3_MCP_URL: baseEnv.T3_MCP_URL,
        ENVIRONMENT_ID: ENV,
        WEBHOOK_KIND: "telegram",
        WEBHOOK_CHAT_ID: "12",
        WEBHOOK_SECRET_FILE: "./token.txt",
      },
      { cwd: dir },
    );
    assert.equal(fromFile.webhookSecret, "999:file-token");
    assert.doesNotThrow(() => assertRuntimeConfig(fromFile));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalid WEBHOOK_KIND is rejected and a config file can supply kind and chat id", async () => {
  assert.throws(() => loadConfig({ ...baseEnv, WEBHOOK_KIND: "email" }), /WEBHOOK_KIND must be bearer/);
  assert.throws(() => loadConfig({ ...baseEnv, WEBHOOK_KIND: "Bearer" }), /WEBHOOK_KIND must be bearer/);
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-node-kind-"));
  try {
    await writeFile(
      join(dir, "local.json"),
      JSON.stringify({
        t3McpUrl: baseEnv.T3_MCP_URL,
        environmentId: ENV,
        webhookKind: " feishu ",
        webhookUrl: "https://open.feishu.cn/hook",
        webhookChatId: " file-chat ",
      }),
    );
    const fromFile = loadConfig({ CONFIG_PATH: "local.json" }, { cwd: dir });
    assert.equal(fromFile.webhookKind, "feishu");
    assert.equal(fromFile.webhookUrl, "https://open.feishu.cn/hook");
    assert.equal(fromFile.webhookChatId, "file-chat");
    assert.equal(fromFile.webhookSecret, "");
    assert.doesNotThrow(() => assertRuntimeConfig(fromFile));
    const overridden = loadConfig(
      {
        CONFIG_PATH: "local.json",
        WEBHOOK_KIND: "ntfy",
        WEBHOOK_URL: "alerts",
        WEBHOOK_CHAT_ID: "env-chat",
      },
      { cwd: dir },
    );
    assert.equal(overridden.webhookKind, "ntfy");
    assert.equal(overridden.webhookUrl, "https://ntfy.sh/alerts");
    assert.equal(overridden.webhookChatId, "env-chat");
    await writeFile(join(dir, "bad-kind.json"), JSON.stringify({ webhookKind: 1 }));
    assert.throws(() => loadConfig({ CONFIG_PATH: "bad-kind.json" }, { cwd: dir }), /webhookKind must be a string/);
    await writeFile(join(dir, "bad-chat.json"), JSON.stringify({ webhookChatId: 5 }));
    assert.throws(
      () => loadConfig({ CONFIG_PATH: "bad-chat.json" }, { cwd: dir }),
      /webhookChatId must be a string/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loop and replay post ntfy, feishu, and telegram without a bearer secret", async () => {
  const cases = [
    {
      name: "ntfy",
      config: { webhookKind: "ntfy" as const, webhookUrl: "desk-alerts", webhookSecret: "" },
      expect(hit: Hit) {
        assert.equal(hit.url, "https://ntfy.sh/desk-alerts");
        assert.equal(hit.headers.authorization, undefined);
        assert.equal(hit.headers["content-type"], "text/plain; charset=utf-8");
        assert.equal(hit.body, sharedChannels.formatHumanWake(inputBody("evt-ntfy")).text);
        assert.equal(hit.body.includes(BEARER_SECRET), false);
      },
    },
    {
      name: "feishu",
      config: {
        webhookKind: "feishu" as const,
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
        webhookSecret: "",
      },
      expect(hit: Hit) {
        assert.equal(hit.url, "https://open.feishu.cn/open-apis/bot/v2/hook/abc");
        assert.equal(hit.headers.authorization, undefined);
        assert.equal(hit.headers["content-type"], "application/json");
        assert.deepEqual(JSON.parse(hit.body), {
          msg_type: "text",
          content: { text: sharedChannels.formatHumanWake(inputBody("evt-feishu")).text },
        });
      },
    },
    {
      name: "telegram",
      config: { webhookKind: "telegram" as const, webhookUrl: "", webhookSecret: TOKEN, webhookChatId: "5151" },
      expect(hit: Hit, lines: string[]) {
        assert.equal(hit.url, `https://api.telegram.org/bot${encodeURIComponent(TOKEN)}/sendMessage`);
        assert.equal(hit.headers.authorization, undefined);
        assert.deepEqual(JSON.parse(hit.body), {
          chat_id: "5151",
          text: sharedChannels.formatHumanWake(inputBody("evt-telegram")).text,
          disable_web_page_preview: false,
        });
        const logged = lines.join("\n");
        assert.equal(logged.includes(TOKEN), false);
        assert.equal(logged.includes(encodeURIComponent(TOKEN)), false);
      },
    },
  ];
  for (const mode of ["loop", "replay"] as const) {
    for (const item of cases) {
      const dir = await mkdtemp(join(tmpdir(), `t3-wake-${mode}-${item.name}-`));
      try {
        const config = baseConfig(dir, item.config);
        assert.doesNotThrow(() => assertRuntimeConfig(config));
        const eventId = `evt-${item.name}`;
        const { hits, lines } = await deliver(mode, config, [{ eventId, target: null }]);
        assert.equal(hits.length, 1, `${mode} ${item.name}`);
        const hit = hits[0];
        if (!hit) throw new Error("missing hit");
        item.expect(hit, lines);
        assert.deepEqual(outboxStates(config.databasePath), ["accepted"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
});

test("bearer default and named targets still use the bearer wake POST", async () => {
  for (const mode of ["loop", "replay"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `t3-wake-${mode}-bearer-`));
    try {
      const config = baseConfig(dir, {
        webhookKind: "ntfy",
        webhookUrl: "desk-alerts",
        webhookSecret: "",
      });
      const { hits, lines } = await deliver(mode, config, [
        { eventId: "evt-named", target: "alerts" },
        { eventId: "evt-default", target: null },
      ]);
      assert.equal(hits.length, 2, mode);
      const named = hits[0];
      const fallback = hits[1];
      if (!named || !fallback) throw new Error("missing hit");
      assert.equal(named.url, ALERT_URL);
      assert.equal(named.headers.authorization, `Bearer ${ALERT_SECRET}`);
      assert.equal(named.headers["idempotency-key"], `input:${THREAD}:evt-named`);
      assert.equal(JSON.parse(named.body).eventId, "evt-named");
      assert.equal(fallback.url, "https://ntfy.sh/desk-alerts");
      assert.equal(fallback.headers.authorization, undefined);
      assert.equal(fallback.headers["content-type"], "text/plain; charset=utf-8");
      const logged = lines.join("\n");
      assert.equal(logged.includes(ALERT_SECRET), false);
      assert.equal(logged.includes(BEARER_SECRET), false);
      assert.deepEqual(outboxStates(config.databasePath), ["accepted", "accepted"]);

      const bearerDir = await mkdtemp(join(tmpdir(), `t3-wake-${mode}-default-bearer-`));
      try {
        const bearer = baseConfig(bearerDir);
        const posted = await deliver(mode, bearer, [{ eventId: "evt-bearer", target: null }]);
        assert.equal(posted.hits.length, 1);
        const hit = posted.hits[0];
        if (!hit) throw new Error("missing bearer hit");
        assert.equal(hit.url, bearer.webhookUrl);
        assert.equal(hit.headers.authorization, `Bearer ${BEARER_SECRET}`);
        assert.equal(hit.headers["idempotency-key"], `input:${THREAD}:evt-bearer`);
        assert.equal(JSON.parse(hit.body).eventType, "thread.needs_input");
        assert.equal(posted.lines.join("\n").includes(BEARER_SECRET), false);
      } finally {
        await rm(bearerDir, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
