import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ServicePlatform = "linux" | "darwin";
export type ServiceAction = "print" | "install" | "uninstall";

export type CommandRunner = (file: string, args: readonly string[]) => Promise<number>;

export type ServiceSpec = {
  platform: ServicePlatform;
  cwd: string;
  envFile: string;
  nodePath: string;
  binPath: string;
  cliPath: string;
  dataDir?: string;
};

export type ServiceInput = {
  action: ServiceAction;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: string;
  envFile?: string;
  dir?: string;
  dryRun?: boolean;
  apply?: boolean;
  nodePath?: string;
  binPath?: string;
  cliPath?: string;
  runCommand?: CommandRunner;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  uid?: number;
};

type PlannedCommand = {
  file: string;
  args: readonly string[];
};

export const LINUX_UNIT_NAME = "t3-mcp-events-wake.service";
export const DARWIN_PLIST_NAME = "com.t3-mcp-events-wake.plist";
export const DARWIN_LABEL = "com.t3-mcp-events-wake";

export function normalizePlatform(value: string | undefined): ServicePlatform {
  const raw = value ?? process.platform;
  if (raw === "linux" || raw === "darwin") return raw;
  throw new Error(`unsupported platform ${raw}`);
}

export function defaultServiceDirectory(platform: ServicePlatform, env: NodeJS.ProcessEnv): string {
  if (platform === "darwin") {
    const home = env.HOME;
    if (!home) throw new Error("HOME is required to locate LaunchAgents");
    return join(home, "Library", "LaunchAgents");
  }
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.trim() !== "") return join(xdg, "systemd", "user");
  const home = env.HOME;
  if (!home) throw new Error("HOME or XDG_CONFIG_HOME is required to locate the systemd user unit");
  return join(home, ".config", "systemd", "user");
}

export function serviceFileName(platform: ServicePlatform): string {
  return platform === "linux" ? LINUX_UNIT_NAME : DARWIN_PLIST_NAME;
}

function assertSingleLine(value: string, label: string): void {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error(`${label} must not contain CR or LF`);
  }
}

function systemdWord(value: string): string {
  assertSingleLine(value, "service path");
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    // replaceAll treats $$ as one literal $, so four dollars are required.
    .replaceAll("$", "$$$$");
  if (/[\s"'\\#;%$]/.test(value)) return `"${escaped}"`;
  return escaped;
}

function xmlEscape(value: string): string {
  assertSingleLine(value, "service path");
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function dataDirectory(spec: ServiceSpec): string {
  return spec.dataDir ?? join(spec.cwd, "data");
}

export function renderService(spec: ServiceSpec): string {
  if (spec.platform === "linux") {
    return [
      "# Exit status 2 means re-authorization is required.",
      "# RestartPreventExitStatus=2 keeps Restart=on-failure from looping on that status.",
      "# RestartSec and StartLimitIntervalSec=0 throttle restarts without a start-limit window.",
      "",
      "[Unit]",
      "Description=T3 MCP events wake daemon",
      "After=network-online.target",
      "Wants=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `WorkingDirectory=${systemdWord(spec.cwd)}`,
      `EnvironmentFile=${systemdWord(spec.envFile)}`,
      `ExecStart=${systemdWord(spec.nodePath)} ${systemdWord(spec.binPath)} run`,
      "Restart=on-failure",
      "RestartSec=5",
      "StartLimitIntervalSec=0",
      "RestartPreventExitStatus=2",
      "NoNewPrivileges=true",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
  }
  const envArg = xmlEscape(`--env-file=${spec.envFile}`);
  const logs = dataDirectory(spec);
  const stdoutPath = xmlEscape(join(logs, "launchd.stdout.log"));
  const stderrPath = xmlEscape(join(logs, "launchd.stderr.log"));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(DARWIN_LABEL)}</string>`,
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(spec.cwd)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(spec.nodePath)}</string>`,
    `    <string>${envArg}</string>`,
    "    <string>--experimental-strip-types</string>",
    `    <string>${xmlEscape(spec.cliPath)}</string>`,
    "    <string>run</string>",
    "  </array>",
    "  <!-- exit status 2 means re-authorization is required. SuccessfulExit false restarts only after a non-zero exit. T3_WAKE_SUPERVISED=launchd makes that exit 0 so launchd does not loop. -->",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${stdoutPath}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${stderrPath}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>T3_WAKE_SUPERVISED</key>",
    "    <string>launchd</string>",
    "  </dict>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function defaultBinaries(): { nodePath: string; binPath: string; cliPath: string } {
  return {
    nodePath: process.execPath,
    binPath: fileURLToPath(new URL("../bin/t3-mcp-events-wake.js", import.meta.url)),
    cliPath: fileURLToPath(new URL("./cli.ts", import.meta.url)),
  };
}

function resolveInputPath(cwd: string, value: string): string {
  return isAbsolute(value) ? value : resolve(cwd, value);
}

function writePrivateFile(path: string, contents: string, mode: number): void {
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

function formatCommand(command: PlannedCommand): string {
  return [command.file, ...command.args].map(systemdWord).join(" ");
}

function activationCommands(platform: ServicePlatform, target: string, uid: number): PlannedCommand[] {
  if (platform === "linux") {
    return [
      { file: "systemctl", args: ["--user", "daemon-reload"] },
      { file: "systemctl", args: ["--user", "enable", "--now", LINUX_UNIT_NAME] },
    ];
  }
  return [
    { file: "launchctl", args: ["bootstrap", `gui/${uid}`, target] },
    { file: "launchctl", args: ["kickstart", "-k", `gui/${uid}/${DARWIN_LABEL}`] },
  ];
}

function removalCommands(platform: ServicePlatform, target: string, uid: number): PlannedCommand[] {
  if (platform === "linux") {
    return [
      { file: "systemctl", args: ["--user", "disable", "--now", LINUX_UNIT_NAME] },
      { file: "systemctl", args: ["--user", "daemon-reload"] },
    ];
  }
  return [{ file: "launchctl", args: ["bootout", `gui/${uid}`, target] }];
}

async function defaultRunCommand(file: string, args: readonly string[]): Promise<number> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(file, [...args], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => resolvePromise(code ?? 1));
  });
}

async function runPlanned(
  commands: readonly PlannedCommand[],
  apply: boolean,
  runCommand: CommandRunner,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<number> {
  for (const command of commands) {
    stdout(`${formatCommand(command)}\n`);
    if (!apply) continue;
    try {
      const code = await runCommand(command.file, command.args);
      if (code !== 0) {
        stderr(`command exited ${code}\n`);
        return code;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "command failed";
      stderr(`${message}\n`);
      return 1;
    }
  }
  return 0;
}

export async function runService(input: ServiceInput): Promise<number> {
  const stdout = input.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = input.stderr ?? ((text: string) => process.stderr.write(text));
  const platform = normalizePlatform(input.platform);
  const binaries = defaultBinaries();
  const spec: ServiceSpec = {
    platform,
    cwd: resolve(input.cwd),
    envFile: resolveInputPath(input.cwd, input.envFile ?? ".env"),
    nodePath: input.nodePath ?? binaries.nodePath,
    binPath: input.binPath ?? binaries.binPath,
    cliPath: input.cliPath ?? binaries.cliPath,
  };
  const content = renderService(spec);
  const uid = input.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const runCommand = input.runCommand ?? defaultRunCommand;
  if (input.action === "print") {
    stdout(content);
    return 0;
  }
  const directory = input.dir
    ? resolveInputPath(input.cwd, input.dir)
    : defaultServiceDirectory(platform, input.env);
  const target = join(directory, serviceFileName(platform));
  const commands =
    input.action === "install"
      ? activationCommands(platform, target, uid)
      : removalCommands(platform, target, uid);
  if (input.dryRun) {
    stdout(`dry-run ${target}\n`);
    if (input.action === "install") stdout(content);
    for (const command of commands) stdout(`${formatCommand(command)}\n`);
    return 0;
  }
  if (input.action === "install") {
    writePrivateFile(target, content, 0o644);
    stdout(`installed ${target}\n`);
    return runPlanned(commands, input.apply === true, runCommand, stdout, stderr);
  }
  const stop = platform === "linux" ? commands.slice(0, 1) : commands;
  const reload = platform === "linux" ? commands.slice(1) : [];
  let code = 0;
  if (input.apply === true) {
    code = await runPlanned(stop, true, runCommand, stdout, stderr);
  }
  if (existsSync(target)) {
    unlinkSync(target);
    stdout(`removed ${target}\n`);
  } else {
    stdout(`absent ${target}\n`);
  }
  if (input.apply === true) {
    const reloaded = await runPlanned(reload, true, runCommand, stdout, stderr);
    return code === 0 ? reloaded : code;
  }
  for (const command of commands) stdout(`${formatCommand(command)}\n`);
  return 0;
}
