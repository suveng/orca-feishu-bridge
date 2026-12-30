/**
 * The plugin's sidebar panel: everything is drawn with Orca's own components, so it follows the
 * app theme and needs no build step (Orca compiles this TSX when it loads it).
 */
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import { filterModels } from './shared/models.ts'
import { formatDateTime, formatStamp } from './shared/text.ts'
import type {
  BotDraft,
  BotView,
  FeishuDomain,
  GroupTrigger,
  RunRecord,
  SessionScope,
  Snapshot
} from './shared/types.ts'

type Form = {
  id: string | null
  name: string
  appId: string
  appSecret: string
  domain: FeishuDomain
  enabled: boolean
  workspaceId: string
  agent: string
  model: string
  effort: string
  groupTrigger: GroupTrigger
  keywords: string
  allowSenders: string
  allowChats: string
  sessionScope: SessionScope
  systemPrompt: string
}

const snapshot = atom<Snapshot | null>(null)
const tab = atom('tab', 'overview', { persist: 'plugin' })
// Not persisted: a stale draft (say sessionScope 'thread') would contradict the bot it is
// supposed to describe. Opening the panel starts a blank form; a chip loads a real bot.
const form = atom<Form>('draftForm', emptyForm())
const busy = atom<string | null>(null)
const notice = atom<{ tone: 'neutral' | 'success' | 'warning' | 'danger'; title: string; body: string } | null>(null)
const confirmingDelete = atom<string | null>(null)
const catalog = atom<{ agent: string; models: { id: string; name: string }[]; efforts: string[]; error?: string }>(
  'modelCatalog',
  { agent: '', models: [], efforts: [] }
)

const NOT_SET = '__not_set__'
const modelQuery = atom('modelQuery', '')

/** Ask Orca which models this agent offers in this workspace; the pickers read the answer. */
async function loadModels(agent?: string, workspaceId?: string): Promise<void> {
  const current = read(form)
  const wantedAgent = agent ?? current.agent
  const wantedWorkspace = workspaceId ?? current.workspaceId
  const input: { agent?: string; workspaceId?: string } = {}
  if (wantedAgent) input.agent = wantedAgent
  if (wantedWorkspace) input.workspaceId = wantedWorkspace
  try {
    const answer = await plugin.request('models.list', input)
    set(catalog, answer)
  } catch (error) {
    set(catalog, {
      agent: wantedAgent,
      models: [],
      efforts: [],
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

function emptyForm(): Form {
  return {
    id: null,
    name: '',
    appId: '',
    appSecret: '',
    domain: 'feishu',
    enabled: true,
    workspaceId: '',
    agent: '',
    model: '',
    effort: '',
    groupTrigger: 'mention',
    keywords: '',
    allowSenders: '',
    allowChats: '',
    sessionScope: 'auto',
    systemPrompt: ''
  }
}

function formFrom(bot: BotView): Form {
  return {
    id: bot.id,
    name: bot.name,
    appId: bot.appId,
    appSecret: '',
    domain: bot.domain,
    enabled: bot.enabled,
    workspaceId: bot.workspaceId ?? '',
    agent: bot.agent ?? '',
    model: bot.model ?? '',
    effort: bot.effort ?? '',
    groupTrigger: bot.groupTrigger,
    keywords: bot.keywords.join(', '),
    allowSenders: bot.allowSenders.join(', '),
    allowChats: bot.allowChats.join(', '),
    sessionScope: bot.sessionScope,
    systemPrompt: bot.systemPrompt
  }
}

async function refresh(): Promise<Snapshot | null> {
  try {
    const next = await plugin.request('bridge.snapshot')
    set(snapshot, next)
    return next
  } catch (error) {
    set(notice, {
      tone: 'danger',
      title: '读取插件状态失败',
      body: error instanceof Error ? error.message : String(error)
    })
    return null
  }
}

function setField<K extends keyof Form>(key: K, value: Form[K]): void {
  update(form, (current) => ({ ...current, [key]: value }))
}

async function act<T>(key: string, run: () => Promise<T>): Promise<T | null> {
  set(busy, key)
  try {
    return await run()
  } catch (error) {
    const shaped = error as Error & { code?: string }
    set(notice, {
      tone: 'danger',
      title: '操作失败',
      body: `${shaped?.message ?? String(error)}${shaped?.code ? `（${shaped.code}）` : ''}`
    })
    return null
  } finally {
    set(busy, null)
  }
}

async function save(): Promise<void> {
  const current = read(form)
  // A plugin request's input must be plain JSON: an `undefined` field is refused by Orca.
  const draft: BotDraft = {
    ...(current.id ? { id: current.id } : {}),
    ...(current.appSecret ? { appSecret: current.appSecret } : {}),
    name: current.name,
    appId: current.appId,
    domain: current.domain,
    enabled: current.enabled,
    workspaceId: current.workspaceId || null,
    agent: current.agent || null,
    model: current.model || null,
    effort: current.effort || null,
    groupTrigger: current.groupTrigger,
    keywords: current.keywords,
    allowSenders: current.allowSenders,
    allowChats: current.allowChats,
    sessionScope: current.sessionScope,
    systemPrompt: current.systemPrompt
  }
  const result = await act('save', () => plugin.request('bot.save', { draft }))
  if (!result) return
  if (!result.ok) {
    set(notice, { tone: 'danger', title: '保存失败', body: result.error ?? '未知错误' })
    return
  }
  const label = current.name.trim() || current.appId.trim()
  set(notice, {
    tone: 'success',
    title: current.id ? '已保存' : '已创建',
    body: `${label} · ${current.appId.trim()}`
  })
  set(form, { ...current, id: result.id ?? null, appSecret: '' })
  await refresh()
}

async function testConnection(): Promise<void> {
  const current = read(form)
  if (!current.id) {
    set(notice, { tone: 'warning', title: '先保存', body: '保存后才能测试这组凭证。' })
    return
  }
  const result = await act('test', () => plugin.request('bot.test', { id: current.id as string }))
  if (!result) return
  set(notice, {
    tone: result.ok ? 'success' : 'danger',
    title: result.ok ? '凭证可用' : '凭证不可用',
    body: result.detail
  })
}

async function removeBot(id: string): Promise<void> {
  if (read(confirmingDelete) !== id) {
    set(confirmingDelete, id)
    set(notice, { tone: 'warning', title: '再点一次确认删除', body: '删除会断开这个机器人的长连接。' })
    return
  }
  set(confirmingDelete, null)
  await act('remove', () => plugin.request('bot.remove', { id }))
  set(form, emptyForm())
  await refresh()
}

async function startRegister(): Promise<void> {
  const current = read(form)
  const name = current.name.trim()
  const result = await act('register', () =>
    plugin.request('bot.register.start', name ? { name, domain: current.domain } : { domain: current.domain })
  )
  if (!result) return
  if (!result.ok || !result.url) {
    set(notice, { tone: 'danger', title: '没能创建应用', body: result.error ?? '没有拿到授权链接' })
    return
  }
  set(notice, {
    tone: 'neutral',
    title: '在浏览器里确认创建应用',
    body: result.url
  })
  await refresh()
}

function startNewForm(): void {
  const data = read(snapshot)
  set(form, { ...emptyForm(), workspaceId: data?.focusedWorkspace?.id ?? '' })
}

async function toggleBot(bot: BotView): Promise<void> {
  await act(`toggle:${bot.id}`, () =>
    plugin.request('bot.setEnabled', { id: bot.id, enabled: !bot.enabled })
  )
  await refresh()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.changed', () => {
      void refresh()
    })
  )
  ctx.subscriptions.push(
    plugin.on('bot.register.update', (payload) => {
      if (payload.status === 'success') {
        set(notice, { tone: 'success', title: '机器人已创建', body: payload.message ?? '' })
        set(form, emptyForm())
      } else if (payload.status === 'error') {
        set(notice, { tone: 'danger', title: '创建失败', body: payload.message ?? '' })
      } else {
        set(notice, { tone: 'neutral', title: '等待确认', body: payload.url ?? '' })
      }
      void refresh()
    })
  )
  // Open on the bot that is already configured; a person who starts typing keeps their draft.
  void refresh().then((data) => {
    const draft = read(form)
    const untouched = !draft.id && !draft.appId && !draft.name
    if (data && untouched && data.bots[0]) {
      set(form, formFrom(data.bots[0]))
      void loadModels(data.bots[0].agent ?? undefined, data.bots[0].workspaceId ?? undefined)
    } else {
      void loadModels()
    }
  })
}

const SECTIONS: readonly { value: string; label: string }[] = [
  { value: 'overview', label: '概览' },
  { value: 'bots', label: '飞书应用' },
  { value: 'bindings', label: '会话' },
  { value: 'runs', label: '回合' },
  { value: 'logs', label: '日志' }
]

export default function Panel() {
  const data = read(snapshot)
  const current = read(tab)
  if (!data) {
    return (
      <Stack gap="sm">
        <Spinner label="读取插件状态…" />
      </Stack>
    )
  }
  const hint = read(notice)
  return (
    <Box direction="column" gap="sm" height="100%">
      <Row justify="between" align="center">
        <Heading level={2}>Feishu Agent Bridge</Heading>
        <Button size="sm" variant="ghost" icon="refresh" onPress={() => void refresh()}>
          刷新
        </Button>
      </Row>
      <Row gap="xs" wrap>
        {SECTIONS.map((section) => (
          <Button
            key={section.value}
            size="sm"
            variant={current === section.value ? 'solid' : 'ghost'}
            onPress={() => set(tab, section.value)}
          >
            {section.label}
          </Button>
        ))}
      </Row>
      {current === 'bots' ? <AppsHeader data={data} /> : null}
      <Separator />
      <Box direction="column" gap="sm" grow scroll="y">
      {hint ? (
        <Callout tone={hint.tone} title={hint.title}>
          <Text size="xs">{hint.body}</Text>
        </Callout>
      ) : null}
      {current === 'overview' ? <Overview data={data} /> : null}
      {current === 'bots' ? <Bots data={data} /> : null}
      {current === 'bindings' ? <Bindings data={data} /> : null}
      {current === 'runs' ? <Runs data={data} /> : null}
      {current === 'logs' ? <Logs data={data} /> : null}
      </Box>
    </Box>
  )
}

function Overview({ data }: { data: Snapshot }) {
  const register = data.register
  const focused = data.focusedWorkspace
  return (
    <Stack gap="md">
      <Text size="xs" muted>
        当前项目：{focused ? focused.name : '（没有聚焦的工作区）'}
        {focused?.remote ? '（在远程主机上，回合只能在本地工作区跑）' : ''}
      </Text>
      {data.bots.length === 0 ? (
        <EmptyState
          title="还没有配置飞书应用"
          description={
            focused
              ? `这里列的是插件里的飞书应用，和 Orca 侧边栏的 Bots（agent 人格）不是一回事。点下面「新建」会自动绑定当前项目 ${focused.name}。`
              : '这里列的是插件里的飞书应用，和 Orca 侧边栏的 Bots（agent 人格）不是一回事。到「飞书应用」页填一个自建应用的 App ID / App Secret，或生成应用创建链接。'
          }
          icon="bot"
        />
      ) : null}
      {register ? (
        <Card title="等待确认创建应用" description="在浏览器里完成确认后，机器人会自动加进来">
          <Stack gap="xs">
            <Text size="xs" muted>
              {register.url}
            </Text>
            <Row gap="xs">
              <Button size="sm" onPress={() => void shell.openExternal(register.url)}>
                打开授权页
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onPress={async () => {
                  await act('cancel-register', () => plugin.request('bot.register.cancel'))
                  await refresh()
                }}
              >
                取消
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {data.bots.map((bot) => (
        <Card key={bot.id} title={bot.name} description={bot.appId}>
          <Stack gap="xs">
            <Row gap="xs" align="center">
              <Badge tone={statusTone(bot)}>{statusText(bot)}</Badge>
              <Text size="xs" muted>
                {bot.domain === 'lark' ? 'Lark 国际版' : '飞书'}
              </Text>
              {focused && bot.workspaceId === focused.id ? <Badge tone="accent">本项目</Badge> : null}
              {bot.secretSet ? null : <Badge tone="danger">缺 Secret</Badge>}
            </Row>
            <Text size="xs" muted>
              工作区：{workspaceName(data, bot.workspaceId) || focused?.name || '当前项目'} · Agent：
              {bot.agent || String(data.settings.defaultAgent || '') || 'Orca 默认'}
            </Text>
            <Row gap="xs">
              <Button
                size="sm"
                variant="ghost"
                onPress={async () => {
                  await act(`reconnect:${bot.id}`, () => plugin.request('bridge.reconnect'))
                  await refresh()
                }}
              >
                重连
              </Button>
              <Button size="sm" variant="ghost" onPress={() => void toggleBot(bot)}>
                {bot.enabled ? '停用' : '启用'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onPress={() => {
                  set(form, formFrom(bot))
                  set(tab, 'bots')
                }}
              >
                编辑
              </Button>
            </Row>
          </Stack>
        </Card>
      ))}

      <Card title="运行统计">
        <Stack gap="xs">
          <Row gap="sm">
            <Text size="xs" muted>
              回合
            </Text>
            <Text size="xs">{data.stats.turns}</Text>
            <Text size="xs" muted>
              错误
            </Text>
            <Text size="xs">{data.stats.errors}</Text>
            {data.stats.lastTurnAt ? <RelativeTime at={data.stats.lastTurnAt} muted /> : null}
          </Row>
          {data.stats.lastError ? (
            <Text size="xs" tone="danger">
              {data.stats.lastError}
            </Text>
          ) : null}
          <Row gap="xs">
            <Button
              size="sm"
              variant="ghost"
              onPress={async () => {
                await act('stop-all', () => plugin.request('bridge.stopAll'))
                await refresh()
              }}
            >
              停止全部回合
            </Button>
          </Row>
        </Stack>
      </Card>

      <Callout tone="neutral" title="飞书后台需要什么">
        <Text size="xs">
          自建应用 → 开启机器人能力；事件订阅选「长连接」，加 im.message.receive_v1；回调配置选长连接，加
          card.action.trigger；权限至少 im:message、im:message:send_as_bot、im:resource、cardkit:card:write。群里要免 @
          的话再加 im:message.group_msg（敏感权限）并在机器人设置里选「所有群消息」。
        </Text>
      </Callout>

      <Text size="xs" muted>
        插件 v{data.pluginVersion} · 构建于 {data.pluginCommit} · Orca CLI：{data.orcaVersion ?? '未找到（会话无法启动）'}
      </Text>
    </Stack>
  )
}

function AppsHeader({ data }: { data: Snapshot }) {
  const current = read(form)
  const pending = read(busy)
  const botOptions = [
    { value: '__new__', label: '新建（未保存）' },
    ...data.bots.map((bot) => ({ value: bot.id, label: `${bot.name} · ${bot.appId}` }))
  ]
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Text size="xs" muted>
          正在编辑
        </Text>
        <Select
          label="正在编辑"
          labelHidden
          value={current.id ?? '__new__'}
          options={botOptions}
          onChange={(value) => {
            const bot = data.bots.find((item) => item.id === value)
            set(form, bot ? formFrom(bot) : emptyForm())
            if (bot) void loadModels(bot.agent ?? undefined, bot.workspaceId ?? undefined)
          }}
        />
        <IconButton icon="add" label="新建" tooltip="新建一个飞书应用" onPress={() => startNewForm()} />
        <IconButton
          icon="link"
          label="生成应用创建链接"
          tooltip="在浏览器里创建飞书应用，自动带回凭证"
          onPress={() => void startRegister()}
        />
      </Row>
      <Row gap="xs" justify="between" align="center">
        <Row gap="xs">
          <Button size="sm" onPress={() => void save()} disabled={pending === 'save'} icon="check">
            保存
          </Button>
          <Button size="sm" variant="outline" onPress={() => void testConnection()} disabled={pending === 'test'}>
            测试连接
          </Button>
          {current.id ? (
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              onPress={() => void removeBot(current.id as string)}
              disabled={pending === 'remove'}
            >
              删除
            </Button>
          ) : null}
        </Row>
        {/* 启用放在顶部：它决定这个应用此刻连不连飞书，和「保存」写在一起最不容易漏。 */}
        <Switch label="启用" checked={current.enabled} onChange={(checked) => setField('enabled', checked)} />
      </Row>
    </Stack>
  )
}

function Bots({ data }: { data: Snapshot }) {
  const current = read(form)
  const models = read(catalog)
  const query = read(modelQuery)
  const filtered = filterModels(models.models, query)
  const effortOptions = [
    { value: NOT_SET, label: '不设置' },
    ...models.efforts.map((effort) => ({ value: effort, label: effort }))
  ]
  const AUTO = '__auto__'
  const agentOptions = [
    { value: AUTO, label: '跟随插件默认' },
    ...data.agents.filter((agent) => agent.id).map((agent) => ({ value: agent.id, label: agent.name }))
  ]
  const workspaces = data.workspaces.filter(
    (workspace) => workspace.hostId === null || workspace.hostId === 'local'
  )
  const workspaceOptions = [
    { value: AUTO, label: '自动（当前项目）' },
    ...workspaces
      .filter((workspace) => workspace.id)
      .map((workspace) => ({
        value: workspace.id,
        label: `${workspace.name} · ${prettyPath(workspace.path)}`
      }))
  ]
  return (
    <Stack gap="sm">
      <Input
        label="显示名称"
        value={current.name}
        placeholder="例如 Orca 助手"
        onChange={(value) => setField('name', value)}
      />
      <Input
        label="App ID"
        value={current.appId}
        placeholder="cli_xxxxxxxxxxxx"
        onChange={(value) => setField('appId', value)}
      />
      <Input
        label="App Secret"
        type="password"
        value={current.appSecret}
        placeholder={current.id ? '留空则不修改已保存的 Secret' : '只存进 Orca 的加密密钥库'}
        onChange={(value) => setField('appSecret', value)}
      />
      <Select
        label="平台"
        value={current.domain}
        options={[
          { value: 'feishu', label: '飞书（中国大陆）' },
          { value: 'lark', label: 'Lark（国际版）' }
        ]}
        onChange={(value) => setField('domain', value === 'lark' ? 'lark' : 'feishu')}
      />
      <Select
        label="工作区"
        value={current.workspaceId || '__auto__'}
        options={workspaceOptions}
        onChange={(value) => {
          const workspaceId = value === '__auto__' ? '' : value
          setField('workspaceId', workspaceId)
          void loadModels(undefined, workspaceId)
        }}
      />
      <Select
        label="Agent"
        value={current.agent || '__auto__'}
        options={agentOptions}
        onChange={(value) => {
          const agent = value === '__auto__' ? '' : value
          setField('agent', agent)
          void loadModels(agent)
        }}
      />
      <Collapsible
        title={`模型：${current.model || '跟随 Agent 默认'}`}
        description={`${models.models.length} 个可选（${models.agent || 'Agent'}）`}
      >
        <Stack gap="xs">
          <Input
            label="搜索模型"
            type="search"
            value={read(modelQuery)}
            placeholder="输入模型 id / provider 过滤，例如 deepseek、gpt-6"
            onChange={(value) => set(modelQuery, value)}
          />
          <Box maxHeight={260} scroll="y" border radius="sm" padding="xs">
            <List label="可选模型">
              <ListItem
                title="跟随 Agent 默认"
                description="不传 --model，由 Agent 自己选"
                current={!current.model}
                onPress={() => setField('model', '')}
              />
              {current.model && !models.models.some((model) => model.id === current.model) ? (
                <ListItem
                  title={current.model}
                  description="当前保存的模型（不在列表里）"
                  current
                  onPress={() => undefined}
                />
              ) : null}
              {filtered.map((model) => (
                <ListItem
                  key={model.id}
                  title={model.id}
                  description={model.name !== model.id ? model.name : undefined}
                  current={current.model === model.id}
                  onPress={() => setField('model', model.id)}
                />
              ))}
            </List>
          </Box>
          <Text size="xs" muted>
            {query ? `匹配 ${filtered.length} 个` : `共 ${models.models.length} 个，输入关键词过滤`}
          </Text>
        </Stack>
      </Collapsible>
      {models.error ? (
        <Text size="xs" tone="warning">
          读不到模型列表：{models.error}
        </Text>
      ) : null}
      <Select
        label="思考强度（需先选模型）"
        value={current.effort || NOT_SET}
        options={effortOptions}
        disabled={!current.model || models.efforts.length === 0}
        onChange={(value) => setField('effort', value === NOT_SET ? '' : value)}
      />
      <Select
        label="群聊触发"
        value={current.groupTrigger}
        options={[
          { value: 'mention', label: '被 @ 或命中关键词' },
          { value: 'open', label: '群里所有消息' }
        ]}
        onChange={(value) => setField('groupTrigger', value === 'open' ? 'open' : 'mention')}
      />
      <Select
        label="会话范围"
        value={current.sessionScope}
        options={[
          { value: 'auto', label: '自动（话题群按话题，普通群整群）' },
          { value: 'chat', label: '整个群共用一个会话' },
          { value: 'thread', label: '每条话题/回复链一个会话' }
        ]}
        onChange={(value) =>
          setField('sessionScope', value === 'chat' ? 'chat' : value === 'thread' ? 'thread' : 'auto')
        }
      />
      <Collapsible title="高级：关键词、白名单、附加指令" defaultOpen={false}>
        <Stack gap="sm">
          <Input
            label="群里触发关键词"
            value={current.keywords}
            placeholder="逗号分隔，例如：日报, 部署, 看一下"
            onChange={(value) => setField('keywords', value)}
          />
          <Text size="xs" muted>
            群聊里命中这些词就不需要 @ 机器人；私聊永远不看关键词。前提是飞书应用有「获取群组中所有消息」权限（im:message.group_msg），
            否则飞书根本不会把没 @ 的群消息推给机器人。
          </Text>
          <Input
            label="允许的发送者（open_id）"
            value={current.allowSenders}
            placeholder="留空 = 所有人；逗号分隔"
            onChange={(value) => setField('allowSenders', value)}
          />
          <Input
            label="允许的群（chat_id）"
            value={current.allowChats}
            placeholder="留空 = 机器人所在的每个群"
            onChange={(value) => setField('allowChats', value)}
          />
          <Textarea
            label="附加指令（只注入每个会话的第一轮）"
            rows={4}
            value={current.systemPrompt}
            placeholder="例如：这个仓库用 pnpm，不要跑部署脚本。"
            onChange={(value) => setField('systemPrompt', value)}
          />
        </Stack>
      </Collapsible>
      <Collapsible title="怎么拿到 App ID / App Secret" defaultOpen={false}>
        <Text size="xs" muted>
          打开 open.feishu.cn（国际版 open.larksuite.com）→ 开发者后台 → 创建企业自建应用 → 添加「机器人」能力 →
          在「凭证与基础信息」里复制 App ID / App Secret → 在「事件与回调」里把订阅方式和回调方式都选成长连接 →
          添加 im.message.receive_v1 事件和 card.action.trigger 回调 → 「权限管理」开消息收发、资源下载和卡片权限 →
          创建版本并发布 → 把机器人拉进群或直接私聊。
        </Text>
      </Collapsible>
    </Stack>
  )
}

function Bindings({ data }: { data: Snapshot }) {
  if (data.bindings.length === 0) {
    return <EmptyState title="还没有会话" description="用户在飞书里发第一条消息后，这里会出现它绑定的 Orca 会话。" icon="link" />
  }
  return (
    <Stack gap="xs">
      {data.bindings.map((binding) => {
        const kind = binding.key.startsWith('p2p:')
          ? '私聊'
          : binding.key.startsWith('thread:')
            ? '话题'
            : '群聊'
        const tail = binding.chatId.slice(-6)
        const name = binding.title?.trim() || (kind === '私聊' ? `用户 ${tail}` : `群 ${tail}`)
        return (
          <Box key={binding.key} border radius="md" padding="sm">
            <Stack gap="xs">
              <Row justify="between" gap="xs" align="center">
                <Text size="sm" weight="medium" truncate>
                  {kind} | {name} | {formatStamp(binding.createdAt)}
                </Text>
                <RelativeTime at={binding.lastUsedAt} muted />
              </Row>
              <Collapsible title="详情" defaultOpen={false}>
                <Stack gap="xs">
                  <Text size="xs" muted>
                    类型：{kind} · Agent：{binding.agent} · {binding.turns} 轮
                  </Text>
                  <Text size="xs" muted>
                    创建：{formatDateTime(binding.createdAt)} · 最近：{formatDateTime(binding.lastUsedAt)}
                  </Text>
                  <Text size="xs" muted truncate>
                    工作区：{binding.workspacePath}
                  </Text>
                  <Text size="xs" muted truncate>
                    Orca 会话：{binding.orcaSessionId}
                  </Text>
                  <Text size="xs" muted truncate>
                    会话键：{binding.key}
                  </Text>
                  <Row>
                    <Button
                      size="sm"
                      variant="ghost"
                      onPress={async () => {
                        await act(`forget:${binding.key}`, () =>
                          plugin.request('binding.forget', { key: binding.key })
                        )
                        await refresh()
                      }}
                    >
                      忘记这个会话
                    </Button>
                  </Row>
                </Stack>
              </Collapsible>
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

function Runs({ data }: { data: Snapshot }) {
  if (data.runs.length === 0) {
    return <EmptyState title="还没有回合" description="每一条飞书提问都会在这里留下一条记录。" icon="activity" />
  }
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text size="xs" muted>
          每条飞书提问一条记录：状态、工作区、Agent、走的是新会话还是续聊、回复字数。running 的可以停止跟踪。
        </Text>
        <Button
          size="sm"
          variant="ghost"
          onPress={async () => {
            await act('clear-runs', () => plugin.request('runs.clear'))
            await refresh()
          }}
        >
          清空
        </Button>
      </Row>
      {data.runs.map((run) => (
        <RunRow key={run.id} run={run} />
      ))}
    </Stack>
  )
}

function RunRow({ run }: { run: RunRecord }) {
  const active = run.state === 'running' || run.state === 'launching' || run.state === 'queued'
  return (
    <Box border radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text size="sm" truncate>
            {run.question.split('\n')[0] || '（空消息）'}
          </Text>
          <Badge tone={runTone(run)}>{run.state}</Badge>
        </Row>
        <Text size="xs" muted truncate>
          {run.workspaceName ?? '-'} · {run.agent ?? '-'} · {run.via ?? '-'}
          {run.answerChars ? ` · ${run.answerChars} 字` : ''}
        </Text>
        {run.error ? (
          <Text size="xs" tone="danger">
            {run.error}
          </Text>
        ) : null}
        <Row gap="xs" align="center">
          <RelativeTime at={run.startedAt} muted />
          {active ? (
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              onPress={async () => {
                await act(`stop:${run.id}`, () => plugin.request('run.stop', { runId: run.id }))
                await refresh()
              }}
            >
              停止跟踪
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Box>
  )
}

function Logs({ data }: { data: Snapshot }) {
  const text = data.logs
    .map((line) => `${new Date(line.at).toLocaleTimeString()} [${line.scope}] ${line.message}`)
    .join('\n')
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text size="xs" muted>
          {data.logs.length} 行（最多 200 行）
        </Text>
        <Button
          size="sm"
          variant="ghost"
          onPress={async () => {
            await act('clear-logs', () => plugin.request('logs.clear'))
            await refresh()
          }}
        >
          清空
        </Button>
      </Row>
      {text ? <CodeView code={text} label="bridge.log" wrap maxHeight="lg" /> : <EmptyState title="还没有日志" />}
    </Stack>
  )
}

function statusTone(bot: BotView): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (bot.status.state) {
    case 'connected':
      return 'success'
    case 'connecting':
    case 'reconnecting':
      return 'warning'
    case 'failed':
      return 'danger'
    default:
      return bot.enabled ? 'warning' : 'neutral'
  }
}

function statusText(bot: BotView): string {
  switch (bot.status.state) {
    case 'connected':
      return '已连接'
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'failed':
      return `失败：${bot.status.detail ?? ''}`
    default:
      return bot.enabled ? '未连接' : '已停用'
  }
}

function runTone(run: RunRecord): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (run.state) {
    case 'done':
      return 'success'
    case 'running':
    case 'launching':
      return 'accent'
    case 'queued':
      return 'neutral'
    case 'timeout':
      return 'warning'
    default:
      return 'danger'
  }
}

function prettyPath(path: string): string {
  if (!path) return '未知路径'
  // /Users/<someone>/rest and /home/<someone>/rest both read as ~/rest.
  const match = /^(?:\/Users\/[^/]+|\/home\/[^/]+)(?:\/(.*))?$/.exec(path)
  if (match) return match[1] ? `~/${match[1]}` : '~'
  return path
}

function workspaceName(data: Snapshot, id: string | null): string {
  if (!id) return ''
  return data.workspaces.find((workspace) => workspace.id === id)?.name ?? id
}
