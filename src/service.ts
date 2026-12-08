/**
 * macOS autostart: one LaunchAgent per bridge instance.
 *
 * `npm start` needs a terminal, so a reboot (or a logout) silently ends the
 * bridge and Feishu messages pile up unread. A LaunchAgent fixes that: launchd
 * starts the same entry `npm start` runs, at login, with `KeepAlive` bringing it
 * back after a crash.
 *
 * Per instance, not one shared agent: the label is derived from the checkout
 * path (`com.suveng.orca-feishu-bridge.<sha256(realpath(dir))[0..8]>`), the
 * plist lives in the usual `~/Library/LaunchAgents/`, and `uninstall` only ever
 * touches that one label — two checkouts on one machine must not be able to
 * unload each other. (pi-feishu-bridge registers workspaces in one shared
 * registry behind a single supervisor label; that needs a supervisor process
 * and a registry file. Here the ownership is expressed by launchd itself.)
 *
 * Nothing in this module loads or unloads launchd on its own: every launchctl
 * call goes through `launchctl`, which tests replace with a stub. A real
 * `service install` is an owner action (README §6).
 *
 * Logs: `<instance>/logs/bridge.log` for both stdout and stderr, rotated with
 * copy-truncate at start (see `rotateLogIfNeeded`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandHome, normalizeDir, repoRoot } from "./instance.ts";

/** Reverse-DNS prefix; the instance hash below it makes the label unique per checkout. */
export const SERVICE_LABEL_PREFIX = "com.suveng.orca-feishu-bridge";
/** Rotate bridge.log once it passes this size (BRIDGE_LOG_MAX_BYTES overrides). */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** KeepAlive respawn throttle: a crashing bridge must not spin at 100% CPU. */
const THROTTLE_INTERVAL_SECONDS = 10;

export type LaunchctlResult = { ok: boolean; output: string };
/** Replaced by tests; args are the tail after `launchctl`, e.g. `["print", "gui/501/…"]`. */
export type LaunchctlRunner = (args: string[]) => LaunchctlResult;

export type ServicePaths = {
  /** Realpath-normalised checkout the agent runs in. */
  instanceDir: string;
  label: string;
  plistPath: string;
  logPath: string;
  logsDir: string;
  /** The `.env` the agent loads (`--env-file-if-exists`). */
  envFile: string;
  /** Where `BRIDGE_ENV_FILE` pointed at install time, if anywhere. */
  envFileOverride?: string;
};

export type ServiceOptions = {
  instanceDir: string;
  env?: NodeJS.ProcessEnv;
  /** Tests: a temp `.../Library/LaunchAgents`. */
  launchAgentsDir?: string;
  /** Tests: replace `/bin/launchctl`. */
  launchctl?: LaunchctlRunner;
  /** Tests: fake `gui/<uid>` domain. */
  uid?: number;
};

export type LaunchAgentSpec = {
  label: string;
  nodeBin: string;
  entryPath: string;
  workingDirectory: string;
  logPath: string;
  /** Passed as `--env-file-if-exists=<path>`; absolute so cwd cannot change it. */
  envFile: string;
  /** Exported into the agent's environment (currently only BRIDGE_ENV_FILE). */
  env?: Record<string, string>;
  pathHint?: string;
};

/** `com.suveng.orca-feishu-bridge.<8 hex of sha256(realpath(instanceDir))>`. */
export function serviceLabel(instanceDir: string): string {
  const digest = createHash("sha256").update(normalizeDir(instanceDir)).digest("hex").slice(0, 8);
  return `${SERVICE_LABEL_PREFIX}.${digest}`;
}

/** `~/Library/LaunchAgents`, overridable for tests with BRIDGE_LAUNCH_AGENTS_DIR. */
export function launchAgentsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BRIDGE_LAUNCH_AGENTS_DIR?.trim();
  return override ? resolve(expandHome(override)) : join(homedir(), "Library", "LaunchAgents");
}

export function servicePaths(options: ServiceOptions): ServicePaths {
  const env = options.env ?? process.env;
  const instance = normalizeDir(options.instanceDir);
  const label = serviceLabel(instance);
  const dir = options.launchAgentsDir ?? launchAgentsDir(env);
  const logsDir = join(instance, "logs");
  const envOverride = env.BRIDGE_ENV_FILE?.trim();
  return {
    instanceDir: instance,
    label,
    plistPath: join(dir, `${label}.plist`),
    logPath: join(logsDir, "bridge.log"),
    logsDir,
    envFile: envOverride ? resolve(expandHome(envOverride)) : join(instance, ".env"),
    ...(envOverride ? { envFileOverride: resolve(expandHome(envOverride)) } : {}),
  };
}

/**
 * Node to run the agent with. `process.execPath` is the node that is running
 * right now (fnm-resolved); `BRIDGE_NODE_BIN` pins a stable path when the
 * fnm/volta shim changes with the next version bump.
 */
export function resolveNodeBinary(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.BRIDGE_NODE_BIN?.trim();
  if (explicit) return resolve(expandHome(explicit));
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

/** The bridge entry, same file `npm start` runs (`node src/index.ts`). */
export function resolveEntryPath(instanceDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.BRIDGE_ENTRY?.trim();
  if (explicit) return resolve(expandHome(explicit));
  // The repo this module was loaded from: correct even when BRIDGE_ENV_FILE
  // points the config at another directory.
  return join(repoRoot(), "src", "index.ts");
}

export function launchAgentSpec(paths: ServicePaths, env: NodeJS.ProcessEnv = process.env): LaunchAgentSpec {
  return {
    label: paths.label,
    nodeBin: resolveNodeBinary(env),
    entryPath: resolveEntryPath(paths.instanceDir, env),
    workingDirectory: paths.instanceDir,
    logPath: paths.logPath,
    envFile: paths.envFile,
    // A GUI-launched agent gets a short PATH; `orca` lives in ~/.pi/agent/bin
    // on this machine and /usr/local/bin is the Intel Homebrew prefix.
    pathHint: env.BRIDGE_SERVICE_PATH?.trim()
      || join(homedir(), ".pi", "agent", "bin") + ":/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    ...(paths.envFileOverride ? { env: { BRIDGE_ENV_FILE: paths.envFileOverride } } : {}),
  };
}

/** XML text escape: paths may contain `&`, `<`, quotes. */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Render the LaunchAgent plist.
 *
 * - `RunAtLoad`: start at login, not only after the next crash-restart.
 * - `KeepAlive=true`: restart whenever it exits (crash or `Ctrl-C` under
 *   launchd); the connection lock keeps a manual `npm start` from running
 *   alongside it.
 * - `ThrottleInterval`: at most one respawn per 10 s, so a broken `.env`
 *   cannot flood the log.
 * - `ProgramArguments` is the absolute node + the absolute entry, with
 *   `--env-file-if-exists=<abs .env>`: launchd's cwd is `WorkingDirectory`, but
 *   an absolute path means the agent still loads the right file if the plist is
 *   copied elsewhere.
 */
export function renderLaunchAgentPlist(spec: LaunchAgentSpec): string {
  const envEntries = Object.entries({
    PATH: spec.pathHint ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    ...(spec.env ?? {}),
  });
  const envXml = envEntries
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple Computer//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(spec.nodeBin)}</string>
    <string>--env-file-if-exists=${xmlEscape(spec.envFile)}</string>
    <string>${xmlEscape(spec.entryPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(spec.workingDirectory)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${THROTTLE_INTERVAL_SECONDS}</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(spec.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(spec.logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>
`;
}

/**
 * Structural validation of a rendered plist (no XML parser dependency): the
 * required keys, absolute paths, balanced dict/array tags and an XML-safe label.
 * Returns the problems; an empty array means valid.
 */
export function validateLaunchAgentPlist(xml: string, expectedLabel?: string): string[] {
  const problems: string[] = [];
  if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) problems.push("missing XML declaration");
  if (!xml.includes('<plist version="1.0">')) problems.push('missing <plist version="1.0">');
  if (!xml.trimEnd().endsWith("</plist>")) problems.push("missing closing </plist>");

  for (const tag of ["dict", "array"]) {
    const open = [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "g"))].length;
    const close = [...xml.matchAll(new RegExp(`</${tag}>`, "g"))].length;
    if (open !== close) problems.push(`unbalanced <${tag}>: ${open} open, ${close} close`);
  }

  const stringForKey = (key: string): string | undefined => {
    const match = new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`).exec(xml);
    return match?.[1];
  };

  const label = stringForKey("Label");
  if (!label) problems.push("missing Label");
  else if (!/^[A-Za-z0-9._-]+$/.test(label)) problems.push(`Label is not a valid launchd label: ${label}`);
  else if (expectedLabel && label !== expectedLabel) problems.push(`Label is ${label}, expected ${expectedLabel}`);

  if (!/<key>RunAtLoad<\/key>\s*<true\/>/.test(xml)) problems.push("RunAtLoad is not true");
  if (!/<key>KeepAlive<\/key>\s*<true\/>/.test(xml)) problems.push("KeepAlive is not true");
  if (!/<key>ThrottleInterval<\/key>\s*<integer>\d+<\/integer>/.test(xml)) problems.push("missing ThrottleInterval");

  const arrayBody = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1];
  const args = arrayBody ? [...arrayBody.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1] ?? "") : [];
  if (args.length === 0) problems.push("ProgramArguments is empty");
  if (args[0] && !args[0].startsWith("/")) problems.push(`ProgramArguments[0] is not absolute: ${args[0]}`);
  if (!args.some((arg) => arg.startsWith("--env-file-if-exists="))) problems.push("ProgramArguments has no --env-file-if-exists");
  if (!args.some((arg) => arg.endsWith(".ts") || arg.endsWith(".js"))) problems.push("ProgramArguments has no entry file");

  for (const key of ["WorkingDirectory", "StandardOutPath", "StandardErrorPath"]) {
    const value = stringForKey(key);
    if (!value) problems.push(`missing ${key}`);
    else if (!value.startsWith("/")) problems.push(`${key} is not absolute: ${value}`);
  }
  if (!/<key>PATH<\/key>\s*<string>[^<]*\/bin/.test(xml)) problems.push("EnvironmentVariables has no usable PATH");
  return problems;
}

export type InstallResult = {
  ok: boolean;
  label: string;
  plistPath: string;
  logPath: string;
  /** True when an already-loaded agent was restarted (`kickstart -k`). */
  reloaded: boolean;
  error?: string;
};

/** True when launchd has this label in the user's GUI domain. */
function launchAgentLoaded(label: string, uid: number, run: LaunchctlRunner): boolean {
  return run(["print", `${guiDomain(uid)}/${label}`]).ok;
}

function guiDomain(uid: number): string {
  return `gui/${uid}`;
}

function currentUid(options: ServiceOptions): number {
  if (typeof options.uid === "number") return options.uid;
  return typeof process.getuid === "function" ? process.getuid() : Number(process.env.UID ?? 0);
}

function realLaunchctl(args: string[]): LaunchctlResult {
  const result = spawnSync("/bin/launchctl", args, { encoding: "utf8" });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, output };
}

/**
 * Install (or refresh) the LaunchAgent for one instance. Idempotent: an agent
 * that is already loaded is restarted so it picks up the new plist; an agent
 * that is not loaded is bootstrapped. The plist is validated before it is
 * written, so a broken spec never reaches `~/Library/LaunchAgents`.
 */
export function installService(options: ServiceOptions): InstallResult {
  const env = options.env ?? process.env;
  const run = options.launchctl ?? realLaunchctl;
  const paths = servicePaths(options);
  const spec = launchAgentSpec(paths, env);
  const uid = currentUid(options);

  const plist = renderLaunchAgentPlist(spec);
  const problems = validateLaunchAgentPlist(plist, paths.label);
  if (problems.length > 0) {
    return {
      ok: false,
      label: paths.label,
      plistPath: paths.plistPath,
      logPath: paths.logPath,
      reloaded: false,
      error: `refusing to install an invalid plist: ${problems.join("; ")}`,
    };
  }

  mkdirSync(paths.logsDir, { recursive: true });
  // Rotate before launchd opens the file, so this start begins on an empty log.
  rotateLogIfNeeded({ logPath: paths.logPath, maxBytes: logMaxBytes(env) });

  mkdirSync(dirname(paths.plistPath), { recursive: true });
  const tmp = `${paths.plistPath}.tmp`;
  writeFileSync(tmp, plist, { encoding: "utf8", mode: 0o644 });
  renameSync(tmp, paths.plistPath);

  if (launchAgentLoaded(paths.label, uid, run)) {
    const kick = run(["kickstart", "-k", `${guiDomain(uid)}/${paths.label}`]);
    return {
      ok: kick.ok,
      label: paths.label,
      plistPath: paths.plistPath,
      logPath: paths.logPath,
      reloaded: true,
      ...(kick.ok ? {} : { error: kick.output || "launchctl kickstart failed" }),
    };
  }

  const boot = run(["bootstrap", guiDomain(uid), paths.plistPath]);
  if (boot.ok) {
    return { ok: true, label: paths.label, plistPath: paths.plistPath, logPath: paths.logPath, reloaded: false };
  }
  // Race: `print` said not loaded but launchd disagrees. Restart it instead.
  if (/already|exists|bootstrapped|loaded/i.test(boot.output)) {
    const kick = run(["kickstart", "-k", `${guiDomain(uid)}/${paths.label}`]);
    if (kick.ok) {
      return { ok: true, label: paths.label, plistPath: paths.plistPath, logPath: paths.logPath, reloaded: true };
    }
  }
  return {
    ok: false,
    label: paths.label,
    plistPath: paths.plistPath,
    logPath: paths.logPath,
    reloaded: false,
    error: boot.output || "launchctl bootstrap failed",
  };
}

export type UninstallResult = {
  ok: boolean;
  label: string;
  plistPath: string;
  /** True when a plist file was actually removed. */
  removed: boolean;
  error?: string;
};

/**
 * Unload and remove **only this instance's** agent. The label is derived from
 * the instance dir, so another checkout's agent is never touched. A missing
 * agent is not an error (idempotent uninstall).
 */
export function uninstallService(options: ServiceOptions): UninstallResult {
  const run = options.launchctl ?? realLaunchctl;
  const paths = servicePaths(options);
  const uid = currentUid(options);

  const boot = run(["bootout", `${guiDomain(uid)}/${paths.label}`]);
  const existed = existsSync(paths.plistPath);
  if (existed) rmSync(paths.plistPath, { force: true });

  // bootout fails when nothing was loaded; only a still-loaded agent is a problem.
  if (!boot.ok && launchAgentLoaded(paths.label, uid, run)) {
    return { ok: false, label: paths.label, plistPath: paths.plistPath, removed: existed, error: boot.output };
  }
  return { ok: true, label: paths.label, plistPath: paths.plistPath, removed: existed };
}

export type ServiceStatus = {
  label: string;
  plistPath: string;
  logPath: string;
  instanceDir: string;
  /** The plist file exists on disk. */
  installed: boolean;
  /** launchd currently has the label loaded. */
  loaded: boolean;
  logBytes: number;
  programArguments: string[];
  workingDirectory: string;
};

export function serviceStatus(options: ServiceOptions): ServiceStatus {
  const env = options.env ?? process.env;
  const run = options.launchctl ?? realLaunchctl;
  const paths = servicePaths(options);
  const spec = launchAgentSpec(paths, env);
  const uid = currentUid(options);
  let logBytes = 0;
  try {
    logBytes = statSync(paths.logPath).size;
  } catch {
    logBytes = 0;
  }
  return {
    label: paths.label,
    plistPath: paths.plistPath,
    logPath: paths.logPath,
    instanceDir: paths.instanceDir,
    installed: existsSync(paths.plistPath),
    loaded: launchAgentLoaded(paths.label, uid, run),
    logBytes,
    programArguments: [spec.nodeBin, `--env-file-if-exists=${spec.envFile}`, spec.entryPath],
    workingDirectory: spec.workingDirectory,
  };
}

/** BRIDGE_LOG_MAX_BYTES, when it parses to a positive integer. */
export function logMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BRIDGE_LOG_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_LOG_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_LOG_MAX_BYTES;
}

export type RotationResult = {
  rotated: boolean;
  /** Size before rotation, in bytes. */
  size: number;
  /** Where the previous log was kept (only when rotated). */
  rotatedTo?: string;
};

/**
 * Size-based rotation on start: past `maxBytes`, copy `bridge.log` to
 * `bridge.log.1` and truncate the original in place.
 *
 * Copy-truncate, not rename: launchd (and a shell `>>`) opens the log **before**
 * node runs, so the file descriptor is already on that inode. Renaming would
 * leave the bridge writing into the rotated file; truncating in place keeps the
 * descriptor valid and starts the new log empty. One generation is kept — this
 * is a bridge log, not an audit trail.
 */
export function rotateLogIfNeeded(options: { logPath: string; maxBytes?: number }): RotationResult {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  let size = 0;
  try {
    size = statSync(options.logPath).size;
  } catch {
    return { rotated: false, size: 0 };
  }
  if (size <= maxBytes) return { rotated: false, size };

  const rotatedTo = `${options.logPath}.1`;
  copyFileSync(options.logPath, rotatedTo);
  truncateSync(options.logPath, 0);
  return { rotated: true, size, rotatedTo };
}
