import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const KEY = /[A-Z][A-Z0-9_]*_[A-Z0-9_]+/g;

function walkTs(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(path, out);
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
}

/** Env names the process actually reads. Operator-chosen secretEnv values are not listed. */
export function codeEnvKeys(root: string): Map<string, string[]> {
  const files: string[] = [];
  walkTs(join(root, "src"), files);
  const found = new Map<string, Set<string>>();
  const add = (key: string, file: string) => {
    const rel = relative(root, file).replaceAll("\\", "/");
    const bucket = found.get(key) ?? new Set<string>();
    bucket.add(rel);
    found.set(key, bucket);
  };
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)) {
      const key = match[1];
      if (key) add(key, file);
    }
    for (const match of source.matchAll(/envString\(\s*env\s*,\s*"([A-Z][A-Z0-9_]*)"/g)) {
      const key = match[1];
      if (key) add(key, file);
    }
  }
  return new Map([...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, files]) => [key, [...files].sort()]));
}

export function renderConfigReference(root: string): string {
  const keys = codeEnvKeys(root);
  const lines = [
    "# Config reference",
    "",
    "Generated from `env.NAME` and `envString(env, \"NAME\")` reads under `src/`.",
    "Do not edit by hand. `test/agent-text-contract.test.ts` fails when this file drifts.",
    "",
    "| Key | Read in |",
    "| --- | --- |",
  ];
  for (const [key, files] of keys) {
    lines.push(`| \`${key}\` | ${files.map((file) => `\`${file}\``).join(", ")} |`);
  }
  lines.push("");
  return lines.join("\n");
}

export function envTokensInText(text: string): string[] {
  return [...new Set(text.match(KEY) ?? [])].sort();
}
