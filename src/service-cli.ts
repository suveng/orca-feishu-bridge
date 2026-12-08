#!/usr/bin/env node
/**
 * `service install | uninstall | status` — the macOS autostart subcommands.
 *
 *   npm run service -- install     # register this checkout's LaunchAgent
 *   npm run service -- status      # is it installed / loaded, where are the logs
 *   npm run service -- uninstall   # remove only this checkout's agent
 *
 * Same code path as `node src/index.ts service install` (the bin entry), so the
 * packaged CLI and the npm script cannot drift.
 *
 * No launchd calls happen at import time and none are made by tests: the loader
 * is injectable (see `ServiceOptions.launchctl`). Running `install` here really
 * does bootstrap the agent — that is the owner action documented in README §6.
 */
import { resolve } from "node:path";
import {
  installService,
  logMaxBytes,
  serviceStatus,
  uninstallService,
  type ServiceOptions,
} from "./service.ts";
import { expandHome, normalizeDir } from "./instance.ts";

export const SERVICE_USAGE = `Usage: orca-feishu-bridge service <command> [options]

Commands:
  status                 Is this checkout's LaunchAgent installed and loaded? Where are the logs?
  install                Write the LaunchAgent, bootstrap it, and start the bridge now.
  uninstall              Unload this checkout's LaunchAgent and delete its plist.
  help                   This text.

Options:
  --instance <dir>       Checkout to register (default: the current directory,
                         or the directory of BRIDGE_ENV_FILE).
  --json                 Machine-readable output (status/install/uninstall).
  -h, --help             This text.

Every checkout gets its own label (com.suveng.orca-feishu-bridge.<hash of the
path>), so installing or removing one instance never touches another.
Env overrides: BRIDGE_ENV_FILE, BRIDGE_NODE_BIN, BRIDGE_ENTRY,
BRIDGE_LAUNCH_AGENTS_DIR (tests), BRIDGE_LOG_MAX_BYTES, BRIDGE_SERVICE_PATH.
`;

export type ServiceCommand = "install" | "uninstall" | "status" | "help";

export type ServiceArgs = {
  command: ServiceCommand;
  instanceDir: string;
  json: boolean;
};

/** Parse `service …` argv (the words after the `service` subcommand). */
export function parseServiceArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): ServiceArgs {
  let command: ServiceCommand = "status";
  let instanceArg: string | undefined;
  let json = false;
  let sawCommand = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      command = "help";
      sawCommand = true;
      continue;
    }
    if (arg === "--instance") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("--instance needs a value");
      instanceArg = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--instance=")) {
      instanceArg = arg.slice("--instance=".length);
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    if (sawCommand) throw new Error(`unexpected argument: ${arg}`);
    if (arg !== "install" && arg !== "uninstall" && arg !== "status" && arg !== "help") {
      throw new Error(`unknown service command: ${arg} (install | uninstall | status | help)`);
    }
    command = arg;
    sawCommand = true;
  }

  const instanceDir = instanceArg
    ? normalizeDir(resolve(expandHome(instanceArg)))
    : normalizeDir(resolve(env.BRIDGE_ENV_FILE?.trim() ? resolve(expandHome(env.BRIDGE_ENV_FILE.trim()), "..") : cwd));

  return { command, instanceDir, json };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Run one `service` subcommand. Returns the process exit code: 0 on success,
 * 1 when launchctl refused (the message carries its output), 2 on bad usage.
 */
export function runServiceCommand(
  argv: string[],
  options: Omit<ServiceOptions, "instanceDir"> & { stdout?: (line: string) => void; stderr?: (line: string) => void } = {},
): number {
  const env = options.env ?? process.env;
  const out = options.stdout ?? ((line: string) => console.log(line));
  const err = options.stderr ?? ((line: string) => console.error(line));
  let args: ServiceArgs;
  try {
    args = parseServiceArgs(argv, env);
  } catch (error) {
    err(`service: ${error instanceof Error ? error.message : String(error)}`);
    err("");
    err(SERVICE_USAGE);
    return 2;
  }

  const serviceOptions: ServiceOptions = {
    ...(options.launchAgentsDir ? { launchAgentsDir: options.launchAgentsDir } : {}),
    ...(options.launchctl ? { launchctl: options.launchctl } : {}),
    ...(typeof options.uid === "number" ? { uid: options.uid } : {}),
    instanceDir: args.instanceDir,
    env,
  };

  if (args.command === "help") {
    out(SERVICE_USAGE.trimEnd());
    return 0;
  }

  if (args.command === "status") {
    const status = serviceStatus(serviceOptions);
    if (args.json) {
      out(JSON.stringify(status, null, 2));
      return 0;
    }
    out(`instance: ${status.instanceDir}`);
    out(`label:    ${status.label}`);
    out(`plist:    ${status.installed ? status.plistPath : `${status.plistPath} (not installed)`}`);
    out(`loaded:   ${status.loaded ? "yes (launchd has it)" : "no"}`);
    out(`log:      ${status.logPath} (${formatBytes(status.logBytes)}, rotates at ${formatBytes(logMaxBytes(env))})`);
    out(`runs:     ${status.programArguments.join(" ")}`);
    out(`cwd:      ${status.workingDirectory}`);
    if (!status.installed) {
      out("");
      out("Autostart is off for this checkout. Turn it on: npm run service -- install");
    }
    return 0;
  }

  if (args.command === "install") {
    const result = installService(serviceOptions);
    if (args.json) {
      out(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      err(`service install failed: ${result.error ?? "unknown error"}`);
      if (/bootstrap|kickstart/i.test(result.error ?? "")) {
        err("The plist was written; check `launchctl print gui/$UID/<label>` and the log above.");
      }
      return 1;
    }
    out(`LaunchAgent ${result.reloaded ? "refreshed" : "installed"}: ${result.label}`);
    out(`  plist: ${result.plistPath}`);
    out(`  log:   ${result.logPath} (rotated at ${formatBytes(logMaxBytes(env))}, one generation kept as bridge.log.1)`);
    out("It starts at login and is running now; KeepAlive restarts it after a crash.");
    out(`Stop it: npm run service -- uninstall   (or launchctl bootout gui/$UID/${result.label})`);
    return 0;
  }

  const result = uninstallService(serviceOptions);
  if (args.json) {
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    err(`service uninstall failed: ${result.error ?? "unknown error"}`);
    return 1;
  }
  out(
    result.removed
      ? `LaunchAgent removed: ${result.label} (${result.plistPath})`
      : `No LaunchAgent installed for this checkout (${result.label}); nothing to remove.`,
  );
  return 0;
}
