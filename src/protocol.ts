/**
 * The panel ↔ worker contract, declared once for both sides.
 * `src/panel.tsx` and `src/worker.ts` both read these names, typed end to end.
 */
import type { BotDraft, FeishuDomain, Snapshot } from './shared/types.ts'

export type SaveResult = { ok: boolean; id?: string; error?: string }
export type SimpleResult = { ok: boolean; error?: string }

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel draws: bots, bindings, runs, logs, workspaces and agents. */
    'bridge.snapshot': { output: Snapshot }
    'bot.save': { input: { draft: BotDraft }; output: SaveResult }
    'bot.remove': { input: { id: string }; output: SimpleResult }
    'bot.setEnabled': { input: { id: string; enabled: boolean }; output: SimpleResult }
    'bot.test': { input: { id: string }; output: { ok: boolean; detail: string } }
    /** The model ids Orca lists for an agent in a workspace, for the panel's pickers. */
    'models.list': {
      input: { agent?: string; workspaceId?: string }
      output: { agent: string; models: { id: string; name: string }[]; efforts: string[]; error?: string }
    }
    /** Opens Feishu's app-creation page and adds the app once it is confirmed. */
    'bot.register.start': { input: { name?: string; domain: FeishuDomain }; output: { ok: boolean; url?: string; error?: string } }
    'bot.register.cancel': { output: SimpleResult }
    'bridge.reconnect': { output: { ok: boolean; restarted: number } }
    'bridge.stopAll': { output: { stopped: number } }
    'binding.forget': { input: { key: string }; output: SimpleResult }
    'run.stop': { input: { runId: string }; output: SimpleResult }
    'runs.clear': { output: SimpleResult }
    'logs.clear': { output: SimpleResult }
  }
  interface PluginPanelEvents {
    /** Something changed; the panel refetches the snapshot. */
    'bridge.changed': { at: number }
    /** Progress of the link/QR app registration. */
    'bot.register.update': { status: 'waiting' | 'success' | 'error'; url?: string; message?: string }
  }
}
