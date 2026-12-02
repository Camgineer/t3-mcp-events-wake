import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { installStopHandlers, main } from "../src/cli.ts";

const ENV_ID = "00000000-0000-4000-8000-000000000001";

function withUntty<T>(run: () => Promise<T>): Promise<T> {
  const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
  const previous = stdin.isTTY;
  Object.defineProperty(stdin, "isTTY", { value: false, configurable: true });
  return run().finally(() => {
    Object.defineProperty(stdin, "isTTY", { value: previous, configurable: true });
  });
}

test("auth without T3_MCP_URL fails before connect", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-auth-"));
  try {
    await assert.rejects(
      () => main(["auth"], { GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine" }, dir),
      /T3_MCP_URL is required/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auth and run exit 2 on HTTP 401 when stdin is not a terminal", { concurrency: false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-auth-http-"));
  const server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("auth mock has no port");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  try {
    await withUntty(async () => {
      const authCode = await Promise.race([
        main(["auth"], { T3_MCP_URL: url }, dir),
        new Promise<number>((_resolve, reject) => {
          setTimeout(() => reject(new Error("auth hung")), 8_000);
        }),
      ]);
      assert.equal(authCode, 2);
      const runCode = await Promise.race([
        main(
          ["run"],
          {
            T3_MCP_URL: url,
            GROK_BOT_WEBHOOK_URL: "https://example.invalid/hooks/routine",
            GROK_BOT_WEBHOOK_SECRET: "fixture-bearer-secret-9f3c",
            ENVIRONMENT_ID: ENV_ID,
          },
          dir,
        ),
        new Promise<number>((_resolve, reject) => {
          setTimeout(() => reject(new Error("run hung")), 8_000);
        }),
      ]);
      assert.equal(runCode, 2);
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("the first stop signal aborts and a removed handler does not", { concurrency: false }, () => {
  const controller = new AbortController();
  const remove = installStopHandlers(() => controller.abort());
  try {
    process.emit("SIGTERM");
    assert.equal(controller.signal.aborted, true);
  } finally {
    remove();
  }
  const later = new AbortController();
  process.emit("SIGTERM");
  assert.equal(later.signal.aborted, false);
});
