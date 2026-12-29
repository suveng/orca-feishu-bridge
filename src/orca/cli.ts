/**
 * The Orca CLI, as the bridge's only way to drive agent sessions.
 *
 * A plugin worker cannot read a structured chat's transcript through the host API
 * (`agents.list` gives status, not text), but the CLI exposes exactly that:
 * `agent launch --surface chat`, `agent send` + `agent wait`, and `agent read`.
 */
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type OrcaReadEntry =
  | { kind: 'message'; role: string; text: string }
  | { kind: 'tool'; name: string; state?: string }
  | { kind: 'other' }

export type OrcaReadResult = {
  sessionId: string
  state: 'working' | 'done' | 'blocked' | 'waiting' | 'unknown'
  entries: OrcaReadEntry[]
  limited: boolean
}

export type OrcaAgentSummary = {
  sessionId: string
  kind: 'chat' | 'terminal'
  agent: string
  state: string
  title: string | null
  workspace: string | null
  worktreeId: string | null
  lastAssistantMessage: string | null
  updatedAt: number
}

export type OrcaLaunchResult = {
  sessionId: string | null
  handle: string | null
  kind: 'structured' | 'terminal'
  worktreeId: string | null
  detail: string
}

type Envelope<T> = {
  ok?: boolean
  result?: T
  error?: { code?: string; message?: string; data?: unknown }
}

export class OrcaCliError extends Error {
  readonly code: string

  constructor(message: string, code = 'action_failed') {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
  }
}

const STRIPPED_ENV = ['ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE'] as const

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function candidatePaths(): string[] {
  const home = os.homedir()
  const out: string[] = []
  const configured = process.env.ORCA_CLI_COMMAND?.trim()
  if (configured) out.push(configured)

  // The app that runs this worker ships its own CLI right next to itself.
  const exec = process.execPath
  if (process.platform === 'darwin') {
    out.push(path.join(path.dirname(exec), '..', 'Resources', 'bin', 'orca'))
    out.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  if (process.platform === 'win32') {
    for (const name of ['orca.exe', 'orca.cmd']) {
      out.push(path.join(path.dirname(exec), 'resources', 'bin', name))
    }
  }
  if (process.platform === 'linux') {
    out.push(path.join(path.dirname(exec), 'resources', 'bin', 'orca-ide'))
    out.push('/opt/stably-orca/resources/bin/orca-ide')
  }

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extraDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin'
  ]
  for (const dir of [...pathDirs, ...extraDirs]) {
    for (const name of process.platform === 'win32' ? ['orca.exe', 'orca.cmd'] : ['orca', 'orca-ide']) {
      out.push(path.join(dir, name))
    }
  }
  return [...new Set(out)]
}

export class OrcaCli {
  private resolved: string | null | undefined
  private readonly log: (message: string) => void

  constructor(log: (message: string) => void) {
    this.log = log
  }

  /** The CLI path, or null when Orca's CLI cannot be found on this machine. */
  resolve(): string | null {
    if (this.resolved !== undefined) return this.resolved
    for (const candidate of candidatePaths()) {
      if (candidate && isExecutable(candidate)) {
        this.resolved = candidate
        this.log(`orca cli: ${candidate}`)
        return candidate
      }
    }
    this.resolved = null
    return null
  }

  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of STRIPPED_ENV) delete env[key]
    return env
  }

  private run(
    args: string[],
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<{ stdout: string; stderr: string; code: number | null; aborted: boolean }> {
    const bin = this.resolve()
    if (!bin) {
      return Promise.reject(new OrcaCliError('找不到 orca CLI，无法驱动 Orca 会话', 'cli_missing'))
    }
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve({ stdout: '', stderr: '', code: null, aborted: true })
        return
      }
      const child = spawn(bin, args, {
        cwd: os.homedir(),
        env: this.env(),
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      let aborted = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let killTimer: ReturnType<typeof setTimeout> | undefined

      const stop = (): void => {
        aborted = true
        try {
          child.kill('SIGTERM')
        } catch {
          /* already gone */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already gone */
          }
        }, 3000)
        killTimer.unref?.()
      }

      options.signal?.addEventListener('abort', stop, { once: true })
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(stop, options.timeoutMs)
        timer.unref?.()
      }

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (error) => {
        if (timer) clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        options.signal?.removeEventListener('abort', stop)
        reject(new OrcaCliError(`调用 orca ${args.slice(0, 2).join(' ')} 失败：${error.message}`))
      })
      child.on('close', (code) => {
        if (timer) clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        options.signal?.removeEventListener('abort', stop)
        resolve({ stdout, stderr, code, aborted })
      })
    })
  }

  private async runJson<T>(
    args: string[],
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<T> {
    const result = await this.run([...args, '--json'], options)
    if (result.aborted) throw new OrcaCliError('已取消', 'cancelled')
    const raw = result.stdout.trim()
    if (!raw) {
      throw new OrcaCliError(
        result.stderr.trim() || `orca ${args.slice(0, 2).join(' ')} 没有输出（exit ${result.code}）`
      )
    }
    let envelope: Envelope<T>
    try {
      envelope = JSON.parse(raw) as Envelope<T>
    } catch {
      throw new OrcaCliError(result.stderr.trim() || raw.slice(0, 200))
    }
    if (envelope.ok === false) {
      throw new OrcaCliError(
        envelope.error?.message ?? (result.stderr.trim() || 'orca 命令失败'),
        envelope.error?.code ?? 'action_failed'
      )
    }
    return (envelope.result ?? ({} as T)) as T
  }

  async version(): Promise<string | null> {
    try {
      const result = await this.run(['--version'], { timeoutMs: 8000 })
      return result.stdout.trim().split('\n')[0] || null
    } catch {
      return null
    }
  }

  async listInstalledAgents(): Promise<{ id: string; name: string; isDefault: boolean }[]> {
    const result = await this.runJson<{ agents?: { id: string; name: string; default?: boolean }[] }>(
      ['agent', 'installed', '--environment', 'local'],
      { timeoutMs: 15_000 }
    )
    return (result.agents ?? [])
      .filter((agent) => typeof agent?.id === 'string')
      .map((agent) => ({ id: agent.id, name: agent.name || agent.id, isDefault: agent.default === true }))
  }

  async listModels(agent: string, workspacePath?: string | null): Promise<{ id: string; name?: string }[]> {
    const args = ['agent', 'models', '--agent', agent, '--environment', 'local']
    if (workspacePath) args.push('--worktree', `path:${workspacePath}`)
    const result = await this.runJson<{ models?: { id: string; name?: string }[] }>(args, {
      timeoutMs: 20_000
    })
    return result.models ?? []
  }

  /** Orchestration runs on this host, newest first, as `orca orchestration run-list` prints them. */
  async listRuns(): Promise<{ id: string; objective: string }[]> {
    const result = await this.runJson<{ runs?: { id?: string; objective?: string }[] }>(
      ['orchestration', 'run-list', '--environment', 'local'],
      { timeoutMs: 20_000 }
    )
    return (result.runs ?? [])
      .filter((run) => typeof run?.id === 'string')
      .map((run) => ({ id: run.id as string, objective: run.objective ?? '' }))
  }

  /** The supervised workers of one Run, which is where a dispatched worker's state shows up. */
  async listWorkers(runId: string): Promise<{ taskId: string; state: string; liveness: string }[]> {
    const result = await this.runJson<{
      workers?: { taskId?: string; state?: string; liveness?: string }[]
    }>(['orchestration', 'worker-list', '--run', runId, '--environment', 'local'], {
      timeoutMs: 20_000
    })
    return (result.workers ?? [])
      .filter((worker) => typeof worker?.taskId === 'string')
      .map((worker) => ({
        taskId: worker.taskId as string,
        state: worker.state ?? 'unknown',
        liveness: worker.liveness ?? ''
      }))
  }

  async listAgents(): Promise<OrcaAgentSummary[]> {
    const result = await this.runJson<{
      agents?: {
        orcaSessionId?: string
        kind?: string
        agent?: string
        state?: string
        title?: string | null
        workspace?: string | null
        worktreeId?: string | null
        lastAssistantMessage?: string | null
        updatedAt?: number
      }[]
    }>(['agent', 'list', '--environment', 'local'], { timeoutMs: 20_000 })
    const out: OrcaAgentSummary[] = []
    for (const item of result.agents ?? []) {
      if (!item?.orcaSessionId) continue
      out.push({
        sessionId: item.orcaSessionId,
        kind: item.kind === 'terminal' ? 'terminal' : 'chat',
        agent: item.agent ?? '',
        state: item.state ?? 'unknown',
        title: item.title ?? null,
        workspace: item.workspace ?? null,
        worktreeId: item.worktreeId ?? null,
        lastAssistantMessage: item.lastAssistantMessage ?? null,
        updatedAt: item.updatedAt ?? 0
      })
    }
    return out
  }

  /** Starts a structured chat in `workspacePath` and delivers the first prompt. */
  async launchChat(input: {
    workspacePath: string
    agent: string
    prompt: string
    model?: string | null
    effort?: string | null
    signal?: AbortSignal
  }): Promise<OrcaLaunchResult> {
    const args = [
      'agent',
      'launch',
      '--agent',
      input.agent,
      '--surface',
      'chat',
      '--worktree',
      `path:${input.workspacePath}`,
      '--prompt',
      input.prompt,
      '--environment',
      'local'
    ]
    if (input.model) {
      args.push('--model', input.model)
      if (input.effort) args.push('--effort', input.effort)
    }
    const result = await this.runJson<{
      outcome?: { kind?: string; handle?: string; sessionId?: string }
      worktreeId?: string
      receipt?: { detail?: string }
      prompt?: { outcome?: string }
      warning?: string
    }>(args, { signal: input.signal, timeoutMs: 120_000 })

    const kind = result.outcome?.kind === 'structured' ? 'structured' : 'terminal'
    const sessionId = result.outcome?.sessionId ?? null
    return {
      sessionId,
      handle: result.outcome?.handle ?? null,
      kind,
      worktreeId: result.worktreeId ?? null,
      detail: result.receipt?.detail ?? result.warning ?? ''
    }
  }

  async sendMessage(sessionId: string, text: string, signal?: AbortSignal): Promise<string> {
    const result = await this.runJson<{
      status?: string
      receipt?: { requestId?: string; orcaSessionId?: string }
      requestId?: string
    }>(['agent', 'send', this.address(sessionId), text, '--environment', 'local'], {
      signal,
      timeoutMs: 60_000
    })
    const requestId = result.receipt?.requestId ?? result.requestId
    if (!requestId) throw new OrcaCliError('Orca 没有返回 requestId，无法确认这一轮已投递')
    return requestId
  }

  /** Waits for a `send`'s turn to end; resolves false on timeout instead of throwing. */
  async waitTurn(
    requestId: string,
    options: { timeoutSec: number; signal?: AbortSignal }
  ): Promise<{ ok: boolean; status: string }> {
    // `orca agent wait` accepts at most 600 seconds; longer turns keep polling `agent read`.
    const seconds = Math.min(600, Math.max(5, Math.round(options.timeoutSec)))
    const result = await this.run(
      ['agent', 'wait', requestId, '--timeout', String(seconds), '--environment', 'local', '--json'],
      { signal: options.signal, timeoutMs: (seconds + 30) * 1000 }
    )
    const raw = result.stdout.trim()
    if (raw) {
      try {
        const envelope = JSON.parse(raw) as Envelope<{ status?: string; outcome?: string }>
        const status = envelope.result?.status ?? (envelope.ok === false ? 'refused' : 'done')
        return { ok: status === 'done' || status === 'shared', status }
      } catch {
        /* fall through to exit codes */
      }
    }
    if (result.code === 0) return { ok: true, status: 'done' }
    if (result.code === 2) return { ok: false, status: 'timed_out' }
    return { ok: false, status: result.stderr.trim() || 'failed' }
  }

  async readSession(sessionId: string, limit = 30): Promise<OrcaReadResult> {
    const result = await this.runJson<{
      orcaSessionId?: string
      state?: string
      limited?: boolean
      entries?: { kind?: string; role?: string; text?: string; name?: string; state?: string }[]
    }>(['agent', 'read', this.address(sessionId), '--limit', String(limit), '--environment', 'local'], {
      timeoutMs: 30_000
    })
    const entries: OrcaReadEntry[] = []
    for (const entry of result.entries ?? []) {
      if (entry.kind === 'message' && typeof entry.text === 'string') {
        entries.push({ kind: 'message', role: entry.role ?? 'assistant', text: entry.text })
      } else if (entry.kind === 'tool') {
        entries.push({ kind: 'tool', name: entry.name ?? 'tool', state: entry.state })
      } else {
        entries.push({ kind: 'other' })
      }
    }
    const state = result.state
    return {
      sessionId: result.orcaSessionId ?? sessionId,
      state:
        state === 'working' || state === 'done' || state === 'blocked' || state === 'waiting'
          ? state
          : 'unknown',
      entries,
      limited: result.limited === true
    }
  }

  /** Accepts a bare uuid or an already-prefixed address. */
  address(sessionId: string): string {
    return sessionId.startsWith('orca_session_id:') ? sessionId : `orca_session_id:${sessionId}`
  }
}
