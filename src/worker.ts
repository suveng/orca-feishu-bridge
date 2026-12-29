/**
 * The plugin worker. Orca starts it when the plugin is enabled (it holds a status bar item) and
 * keeps it running, which is what the Feishu long connections need.
 */
import type { OrcaWorkerApi } from 'orca/worker'
import type { BotDraft } from './shared/types.ts'
import { BridgeService } from './bridge/service.ts'
import { jsonSafe } from './shared/json.ts'

let service: BridgeService | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const bridge = new BridgeService(orca)
  service = bridge

  orca.commands.register('feishu.status', () => bridge.describe())
  orca.commands.register('feishu.reconnect', async () => {
    const result = await bridge.reconnectAll()
    return `已重连 ${result.restarted} 个机器人`
  })
  orca.commands.register('feishu.stopAll', () => {
    const stopped = bridge.stopAllTurns()
    return stopped > 0 ? `已停止跟踪 ${stopped} 个回合` : '没有进行中的回合'
  })

  orca.events.on('agent.status.changed', async (payload) => {
    await bridge.handleAgentStatus(payload as { sessionId?: string; state?: string }).catch(() => undefined)
  })

  orca.settings.onDidChange(() => {
    void bridge.refreshSettings()
  })

  // Every answer is sanitized: Orca refuses a `plugin.request` result that is not plain JSON.
  orca.panels.handle('bridge.snapshot', async () => jsonSafe(await bridge.snapshot()))
  orca.panels.handle('bot.save', async ({ draft }) => jsonSafe(await bridge.saveBotDraft(draft as BotDraft)))
  orca.panels.handle('bot.remove', async ({ id }) => jsonSafe(await bridge.removeBot(id)))
  orca.panels.handle('bot.setEnabled', async ({ id, enabled }) =>
    jsonSafe(await bridge.setBotEnabled(id, enabled))
  )
  orca.panels.handle('bot.test', async ({ id }) => jsonSafe(await bridge.testBot(id)))
  orca.panels.handle('models.list', async ({ agent, workspaceId }) =>
    jsonSafe(await bridge.listModels({ agent, workspaceId }))
  )
  orca.panels.handle('bot.register.start', async ({ name, domain }) =>
    jsonSafe(await bridge.startRegister({ name, domain }))
  )
  orca.panels.handle('bot.register.cancel', async () => jsonSafe(bridge.cancelRegister()))
  orca.panels.handle('bridge.reconnect', async () => jsonSafe(await bridge.reconnectAll()))
  orca.panels.handle('bridge.stopAll', async () => jsonSafe({ stopped: bridge.stopAllTurns() }))
  orca.panels.handle('binding.forget', async ({ key }) => jsonSafe(await bridge.forgetBinding(key)))
  orca.panels.handle('run.stop', async ({ runId }) => jsonSafe(bridge.stopRun(runId)))
  orca.panels.handle('runs.clear', async () => jsonSafe(await bridge.clearRuns()))
  orca.panels.handle('logs.clear', async () => jsonSafe(bridge.clearLogs()))

  void bridge.start().catch((error: unknown) => {
    orca.log(`启动失败：${error instanceof Error ? error.message : String(error)}`)
  })
}

export async function deactivate(): Promise<void> {
  const current = service
  service = null
  await current?.shutdown().catch(() => undefined)
}
