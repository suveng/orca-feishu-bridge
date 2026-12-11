/**
 * The `orca` CLI, as this bridge's only way to touch automations.
 *
 * Orca owns scheduled automations (they run in Orca, from Orca's scheduler), so
 * the bridge never keeps its own copy: it reads with `orca automations list
 * --json` / `show <id> --json` and mutates with `edit` / `remove`. Nothing here
 * writes to a local file.
 *
 * Every command is spawned with an argv array and no shell, so a prompt that
 * contains quotes, newlines or `$(…)` is passed through literally and can never
 * be interpreted. `--json` is appended by the caller-facing helpers; the CLI
 * prints one JSON document per run and exits non-zero on failure:
 *
 *   {"id":"…","ok":true,"result":{…},"_meta":{…}}
 *   {"id":"…","ok":false,"error":{"code":"runtime_error","message":"…"}}
 *
 * The runner is injectable, which is how the tests use a stub instead of a real
 * Orca: developing against `automations edit` would change the owner's tasks.
 */
import { spawn } from "node:child_process";

/** How long one CLI call may take before it is killed. */
export const DEFAULT_CLI_TIMEOUT_MS = 20_000;

export type OrcaRunResult = {
  /** Exit code; null when the process was killed (timeout). */
  code: number | null;
  stdout: string;
  stderr: string;
};

/** One CLI invocation. The runner owns spawn/env/timeout; callers own the args. */
export type OrcaRunner = (args: string[], options?: { timeoutMs?: number }) => Promise<OrcaRunResult>;

/** A CLI call that did not produce a usable result. */
export class OrcaCliError extends Error {
  readonly args: string[];
  /** `error.code` from the CLI envelope, when it said why. */
  readonly cliCode?: string;
  readonly exitCode?: number | null;
  readonly stderr?: string;

  constructor(message: string, details: { args: string[]; cliCode?: string; exitCode?: number | null; stderr?: string } = { args: [] }) {
    super(message);
    this.name = "OrcaCliError";
    this.args = details.args;
    this.cliCode = details.cliCode;
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
  }
}

/** Spawn `bin` (default `orca`, from ORCA_CLI) and collect its output. */
export function createSpawnRunner(bin = "orca", env: NodeJS.ProcessEnv = process.env): OrcaRunner {
  return async (args, options = {}) => {
    assertNotOrchestrationSend(args);
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    return await new Promise<OrcaRunResult>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (error.code === "ENOENT") {
          reject(
            new OrcaCliError(
              `orca CLI not found (${bin}); install Orca or point ORCA_CLI at it`,
              { args, exitCode: null },
            ),
          );
          return;
        }
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: timedOut
            ? `${Buffer.concat(stderr).toString("utf8")}\ntimed out after ${timeoutMs}ms`
            : Buffer.concat(stderr).toString("utf8"),
        });
      });
    });
  };
}

export type OrcaEnvelope<T> = {
  ok: boolean;
  result?: T;
  error?: { code?: string; message?: string };
};

/**
 * Parse the CLI's single JSON document. A CLI too old to know `--json` prints
 * prose instead; that is reported as a plain error, not a crash.
 */
export function parseEnvelope<T = unknown>(stdout: string, args: string[] = []): OrcaEnvelope<T> {
  const text = (stdout ?? "").trim();
  if (!text) {
    throw new OrcaCliError("orca printed nothing (see `orca automations list --json`)", { args });
  }
  try {
    return JSON.parse(text) as OrcaEnvelope<T>;
  } catch {
    const preview = text.replace(/\s+/g, " ").slice(0, 200);
    throw new OrcaCliError(`orca did not print JSON: ${preview}`, { args });
  }
}

/**
 * The bridge must NEVER run `orca orchestration send`: it is a LaunchAgent
 * with no Orca caller identity (no terminal, no ORCA_AGENT_SESSION_ID), so
 * the CLI refuses it ("Could not determine the calling terminal"), and a
 * borrowed terminal handle is fenced as a different caller. Creating chats is
 * the automation run's job (the /new rotate branch, README §4). Enforced here
 * at the spawn seam AND in callOrca, so no code path can reach it.
 */
function assertNotOrchestrationSend(args: string[]): void {
  if (args[0] === "orchestration" && args[1] === "send") {
    throw new OrcaCliError(
      "the bridge must never run `orca orchestration send` (it has no Orca caller identity); the /new rotation is executed by the automation run, see README §4 rotate branch",
      { args },
    );
  }
}

/** Run one command and return `result`, or throw OrcaCliError with the CLI's message. */
export async function callOrca<T = unknown>(run: OrcaRunner, args: string[], options: { timeoutMs?: number } = {}): Promise<T> {
  assertNotOrchestrationSend(args);
  const fullArgs = [...args, "--json"];
  const result = await run(fullArgs, options);
  let envelope: OrcaEnvelope<T>;
  try {
    envelope = parseEnvelope<T>(result.stdout, fullArgs);
  } catch (error) {
    const hint = (result.stderr ?? "").trim();
    if (hint && error instanceof OrcaCliError) {
      throw new OrcaCliError(`${error.message} (stderr: ${hint.replace(/\s+/g, " ").slice(0, 200)})`, {
        args: fullArgs,
        exitCode: result.code,
        stderr: result.stderr,
      });
    }
    throw error;
  }
  if (!envelope.ok) {
    throw new OrcaCliError(envelope.error?.message || `orca ${args.slice(0, 2).join(" ")} failed`, {
      args: fullArgs,
      cliCode: envelope.error?.code,
      exitCode: result.code,
      stderr: result.stderr,
    });
  }
  // A killed process can still have printed a valid envelope; trust the envelope.
  return (envelope.result ?? {}) as T;
}

/**
 * The automation fields this bridge cares about. `rrule` really does carry the
 * schedule (a cron expression for the presets, `FREQ=…` for a real RRULE);
 * `nextRunAt`/`dtstart` are epoch milliseconds.
 */
export type Automation = {
  id: string;
  name: string;
  enabled: boolean;
  /** Cron or RRULE string, when the automation has a schedule. */
  schedule?: string;
  scheduleKind?: "cron" | "rrule" | "event";
  nextRunAt?: number;
  timezone?: string;
  prompt?: string;
  model?: string;
  effort?: string;
};

type RawAutomation = {
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
  rrule?: unknown;
  dtstart?: unknown;
  nextRunAt?: unknown;
  timezone?: unknown;
  prompt?: unknown;
  model?: unknown;
  effort?: unknown;
  agentId?: unknown;
  bot?: { model?: unknown; effort?: unknown; runsIn?: unknown };
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Normalise one automation. A bot automation keeps its model/effort inside
 * `bot`; a project automation would not, so both shapes are read and the one
 * that is present wins.
 */
export function summarizeAutomation(raw: RawAutomation): Automation {
  const schedule = asString(raw.rrule);
  const model = asString(raw.model) ?? asString(raw.bot?.model);
  const effort = asString(raw.effort) ?? asString(raw.bot?.effort);
  return {
    id: asString(raw.id) ?? "",
    name: asString(raw.name) ?? "(unnamed)",
    enabled: raw.enabled !== false,
    ...(schedule ? { schedule, scheduleKind: schedule.startsWith("FREQ=") ? "rrule" as const : "cron" as const } : { scheduleKind: "event" as const }),
    ...(asNumber(raw.nextRunAt) !== undefined ? { nextRunAt: asNumber(raw.nextRunAt) } : {}),
    ...(asString(raw.timezone) ? { timezone: asString(raw.timezone) } : {}),
    ...(asString(raw.prompt) ? { prompt: asString(raw.prompt) } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/** `orca automations list --json` → every automation, unfiltered. */
export async function listAutomations(run: OrcaRunner, options: { timeoutMs?: number } = {}): Promise<Automation[]> {
  const result = await callOrca<{ automations?: RawAutomation[] }>(run, ["automations", "list"], options);
  const items = Array.isArray(result.automations) ? result.automations : [];
  return items.map((item) => summarizeAutomation(item));
}

/** `orca automations show <id> --json` → one automation, including its prompt. */
export async function showAutomation(run: OrcaRunner, id: string, options: { timeoutMs?: number } = {}): Promise<Automation> {
  const result = await callOrca<{ automation?: RawAutomation }>(run, ["automations", "show", id], options);
  if (!result.automation) {
    throw new OrcaCliError(`orca returned no automation for id ${id}`, { args: ["automations", "show", id] });
  }
  return summarizeAutomation(result.automation);
}

export type EditAutomationInput = {
  id: string;
  name?: string;
  prompt?: string;
  /** Exactly one of enabled/disabled is passed; both undefined changes neither. */
  enabled?: boolean;
  model?: string;
  effort?: string;
  /** Any extra flags, appended verbatim (tests use this to prove argv order). */
  extraArgs?: string[];
};

/**
 * Build the argv for `orca automations edit`. Split out so the tests can assert
 * the exact command the bridge shells out with.
 */
export function buildEditArgs(input: EditAutomationInput): string[] {
  const args = ["automations", "edit", input.id];
  if (input.name !== undefined) args.push("--name", input.name);
  if (input.prompt !== undefined) args.push("--prompt", input.prompt);
  if (input.enabled === true) args.push("--enabled");
  if (input.enabled === false) args.push("--disabled");
  if (input.model !== undefined) args.push("--model", input.model);
  if (input.effort !== undefined) args.push("--effort", input.effort);
  if (input.extraArgs?.length) args.push(...input.extraArgs);
  return args;
}

/** `orca automations edit` → the automation as Orca now reports it. */
export async function editAutomation(
  run: OrcaRunner,
  input: EditAutomationInput,
  options: { timeoutMs?: number } = {},
): Promise<Automation | undefined> {
  // Nothing to change: the CLI would be asked for a no-op edit (and refuses it).
  if (input.name === undefined && input.prompt === undefined && input.enabled === undefined
    && input.model === undefined && input.effort === undefined && !input.extraArgs?.length) {
    throw new OrcaCliError("refusing an edit with no changes (nothing was sent to orca)", { args: [] });
  }
  const result = await callOrca<{ automation?: RawAutomation }>(run, buildEditArgs(input), options);
  return result.automation ? summarizeAutomation(result.automation) : undefined;
}

/** `orca automations remove <id> --json` (destructive: also drops its run history). */
export async function removeAutomation(run: OrcaRunner, id: string, options: { timeoutMs?: number } = {}): Promise<void> {
  await callOrca<Record<string, unknown>>(run, ["automations", "remove", id], options);
}
