#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, "src", "cli.ts");
const child = spawn(process.execPath, ["--experimental-strip-types", cli, ...process.argv.slice(2)], {
  stdio: "inherit",
});

let forwarded = false;

function forward(signal) {
  if (forwarded) return;
  forwarded = true;
  try {
    child.kill(signal);
  } catch {
    // The child has already exited. The exit handler reports its code.
  }
}

process.on("SIGINT", () => {
  forward("SIGINT");
});

process.on("SIGTERM", () => {
  forward("SIGTERM");
});

child.on("error", () => {
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (typeof code === "number") {
    process.exit(code);
    return;
  }
  if (signal === "SIGINT" || signal === "SIGTERM") {
    process.exit(0);
    return;
  }
  process.exit(1);
});
