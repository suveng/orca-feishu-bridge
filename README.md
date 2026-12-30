# orca-feishu-bridge

在飞书 / Lark 里直接和 **Orca** 的 Coding Agent 对话：一条长连接收消息，把提问交给 Orca 的 **Chat 会话**，回复以流式卡片写回飞书。

这是 Orca 的一个插件（`trusted-worker` 插件 + 侧边栏面板），不是独立服务：装好后由 Orca 托管 worker，机器人连接、会话绑定、卡片状态都在插件面板里看得到。

```
飞书用户 ──长连接(WebSocket)──▶ 插件 worker ──orca CLI──▶ Orca Chat（Codex / Pi / Claude …）
    ▲                              │                          │
    └──── CardKit 流式卡片 ◀───────┴──── agent read 轮询 ◀─────┘
```

## 为什么又写一个

| | Orca 原生 Feishu 连接器 | 社区 feishu-agent-bridge | 这个插件 |
|---|---|---|---|
| 归属 | 内置 Bots/Connectors | 第三方插件 | 第三方插件 |
| 谁能提问 | 主人 + 邀请名单 | 允许名单 | 允许名单 / 允许群，可按 bot 配 |
| 会话粒度 | 私聊 / 话题线程 | 话题隔离，可整群共享 | `auto` 按群类型自动判定，也可强制 |
| 绑定的运行时 | Orca bot | 终端 Agent 会话 | **Orca Chat 会话**（结构化，可 `agent read`） |
| 每聊工作区 / Agent / 模型 | 跟随 bot | 可配 | 可配，飞书里还能用 `/agent`、`/workspace` 换 |
| 回复形态 | 卡片 | 卡片 / Markdown / 文本 | CardKit 流式卡片，超长自动附 `reply.md` |
| 停止 | 卡片按钮 | 卡片按钮（尽力） | 卡片按钮 = 停止跟踪（见「限制」） |
| 依赖 | Orca 内置 | 自己 bundle SDK | 只依赖 `orca` CLI 与飞书开放平台 |

它真正借鉴的是 [pi-feishu-bridge](https://github.com/suveng/pi-feishu-bridge) 的**机制**：长连接 + 按会话隔离上下文 + 单会话串行队列 + 流式卡片 + 斜杠指令 + 附件落盘 + 超长回复转 `reply.md`。区别是运行时换成了 Orca：不再直接跑 pi SDK，而是驱动 Orca 的 Chat 会话，因此会话同时出现在 Orca 界面里，人和飞书可以接着同一个上下文聊。

## 能力

- **长连接接入**：官方 `WSClient`（pbbp2 帧、重连、心跳由 SDK 负责），本机不需要公网地址、不需要内网穿透。
- **多个机器人**：一个插件里可以跑多个飞书 / Lark 应用，各自独立 App Secret、独立开关、独立工作区 / Agent。
- **扫码或链接创建应用**：面板里点「生成应用创建链接」，浏览器确认后自动带回 App ID / App Secret 并开始连接（免手填）。
- **会话模型**：私聊一个会话；普通群整群一个会话；话题群按话题分会话（`auto`，也支持强制整群 / 强制按话题）。
- **群聊触发**：被 `@`、命中关键词、或整群开放三选一；允许发送者 / 允许群双重白名单。
- **流式卡片**：CardKit `streaming_mode` 逐字打印；运行中显示 `⏳ 已用 8 秒 · 已执行 5 步 · bash ×3 · read`，并带一个可展开的「执行过程」面板（逐条工具、失败打 ✗，默认折叠）；结束换成常驻卡片，底部带工作区 · Agent · 耗时 · 会话 id。
- **表情回复**：收到消息先贴 `OnIt`，结束后换成 `DONE` / `ERROR`，扫一眼群就知道哪条还在跑。
- **续报**：`agent wait` 说这一轮结束，不代表 Agent 不会继续写（派出去的子任务回来、定时唤醒）。回合结束后插件继续盯这个会话，出现新内容就发一张「Orca · 续报」卡；这一轮派出去的 orchestration Worker 还在跑就一直跟（走 `worker-list` 轮询，启停各发一张卡），回合结束后新派的 Run 也会被纳入（靠「哪个会话正在动」归属）；全部结束再从最后一次活动算 `followUpMinutes` 收尾。只有一种硬停：Worker 一直声称在跑但计数 `3 × followUpMinutes` 没动过，发一张「停止续报」卡收尾。你一发新消息就自动停止上个续报。
- **停止按钮**：卡片上的「停止」立即停止飞书侧的跟踪与写入。
- **附件进**：图片 / 文件 / 语音 / 视频 / 富文本（post）里的图片都会下载到本机临时目录，把路径写进 prompt，交给 Agent 自己读。
- **附件出**：回复里单独成行的本机绝对路径会被当成附件发出去——图片直接显示，其它作为文件（每条最多 3 个、单个 ≤20MB）；只允许工作区或系统临时目录里的真实文件（`realpath` 后校验），所以 Agent 编的路径或指向 `~/.ssh` 的链接会被丢掉。回复超 20,000 字时，卡片给摘要，完整正文作为 `reply.md` 发送。
- **引用上下文**：回复某条消息时，把被引用消息的正文作为引用块一起交给 Agent。
- **斜杠指令**：`/new`、`/stop`、`/status`、`/agent <id>`、`/workspace <名称>`、`/help`。
- **面板**「会话」页按人/群展示：`王小二 · 私聊 · 3 分钟前`、`运营&项目沟通 · 群聊 · 1 小时前`；工作区、会话 id、轮次折在「详情」里。（新增 / 编辑 / 测试 / 启停 / 删除）、会话（绑定列表、忘记绑定）、回合（历史、停止跟踪）、日志（最近 200 行）。新建时工作区默认取当前聚焦的项目；**模型和思考强度是下拉**，选项由 `orca agent models` 按所选 Agent / 工作区现取。
- **状态栏**：`Feishu 2/3 · 1` 表示 3 个机器人里 2 个已连接、1 个回合进行中。

## 安装

```bash
# 从 Git 安装（需要 Orca 1.4.248 及以上）
orca plugin install suveng/orca-feishu-bridge
```

安装会要求授权（`trusted-worker` 会运行插件自己的 Node 代码）。插件申请的权限：

| 权限 | 用途 |
|---|---|
| `storage:own` | 机器人配置、会话绑定、回合记录、统计 |
| `secrets:own` | App Secret 存进 Orca 的加密密钥库，不落明文文件 |
| `settings:own` | 读插件设置（默认 Agent、超时、并发、刷新间隔等） |
| `notifications:show` | Agent 需要人确认时发桌面通知 |
| `workspace:read` | 列工作区，给机器人选绑定的工作区 |
| `agent:read` | 监听 `agent.status.changed`，判断一轮结束 / 需要人 |

装好后打开 Orca 右侧边栏的 **Feishu** 面板（或命令面板搜 `Feishu Bridge: 连接状态`）。

> **面板里的「飞书应用」和 Orca 侧边栏的 Bots 是两套东西。** Orca 的 Bot 是一个 agent 人格（`github`、`swg`…，有自己的 SOUL/记忆/工具），这个插件不创建也不修改 Bot；它管的是**飞书自建应用**（App ID / App Secret）。一个飞书应用绑定一个 Orca 工作区 + Agent，消息进来后在那个工作区里开 Chat 会话，所以会话会出现在 Orca 里，也能接着聊。
>
> 面板顶部会显示**当前项目**（Orca 里聚焦的工作区），绑在它上面的飞书应用带「本项目」标签；点「新建」时工作区默认就是当前项目。当前项目在 Orca 里没有 Bot 是正常的——和这里有没有飞书应用无关。

## 配置飞书应用

### 方式 A：让插件帮你建（推荐）

面板 →「机器人」→「生成应用创建链接」→ 在浏览器打开/手机飞书扫码确认 → 插件自动拿到凭证、加进列表并连接。
链接里预填的权限：`im:message`、`im:chat:read`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、`im:resource`、`cardkit:card:write`；事件 `im.message.receive_v1`；回调 `card.action.trigger`。

### 方式 B：手动填

1. [飞书开放平台](https://open.feishu.cn/app)（国际版 [Lark](https://open.larksuite.com/app)）→ 创建**企业自建应用** → 「添加应用能力」里开 **机器人**。
2. 「权限管理」开通：
   - `im:message`（发消息）
   - `im:message:send_as_bot`
   - `im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`（收私聊 / 群 @）
   - `im:resource`（下载消息里的图片文件）
   - `im:chat:read`（读群名、判断是不是话题群）
   - `contact:user.base:readonly`（私聊会话显示对方名字；没有也能用，面板里退化成 `私聊 xxxxxx`）
   - `cardkit:card:write`（流式卡片；没有也能用，会自动降级成普通卡片）
   - `im:message.reactions:write_only`（在你发的消息上贴「处理中 / 完成 / 失败」表情）
   - 想让群里不 @ 也回答：再加敏感权限 `im:message.group_msg`，并把机器人的群聊触发设成「群里所有消息」。
3. 「事件与回调」→ 订阅方式选 **使用长连接接收事件** → 添加 `im.message.receive_v1`。
4. 「回调配置」→ 同样选 **长连接** → 添加 `card.action.trigger`（卡片按钮 / 停止）。
5. 「版本管理与发布」→ 创建版本并发布。
6. 回到面板：填 App ID / App Secret（Secret 只写进 Orca 密钥库）→ 选工作区和 Agent → 保存。
7. 在飞书里私聊机器人，或在群里 `@机器人 你好`。

## 在飞书里怎么用

- **私聊**：直接发消息就是提问，不需要 `/`。连续发就是同一个会话的后续。
- **群聊**：默认要 `@机器人`；可以在机器人设置里配**群触发关键词**（例如「日报」「部署」），群里消息包含这些词就不需要 @；也可以开「群里所有消息」。关键词只在群里生效，私聊不看；而且前提是应用有 `im:message.group_msg`（获取群组中所有消息），没有这个权限飞书不会把未 @ 的群消息推过来，关键词也就无从命中。
- **话题群**：`auto` 模式下每个话题一个独立会话，话题之间上下文不串；普通群整群共用一个会话。
- **引用回复**：引用某条消息再提问，被引用的正文会作为引用块进入 prompt。
- **附件**：图片 / 文件 / 语音 / 视频直接发；富文本里的图片也会被收。文件落到本机临时目录，路径写进 prompt。
- **长回复**：超过 20,000 字时卡片只放摘要，完整正文作为 `reply.md` 发过来。
- **停止**：卡片上的「停止」= 不再往这张卡片写内容、这一轮不再等待。

指令：

| 指令 | 作用 |
|---|---|
| `/new` | 丢掉当前绑定，下一条消息在同一工作区新开 Orca 会话 |
| `/stop` | 停止跟踪当前会话正在跑的那一轮 |
| `/status` | 当前绑定、工作区、Agent、会话 id、连接状态 |
| `/agent <id>` | 换 Agent（`/agent pi`），**下一条消息新会话生效** |
| `/workspace <名称>` | 换工作区（按名字或路径匹配），**下一条消息新会话生效** |
| `/help` | 指令卡片 |

## 设置（Orca → 设置 → 插件 → Feishu Agent Bridge）

| 键 | 默认 | 说明 |
|---|---|---|
| `defaultAgent` | 空 | 机器人没指定 Agent 时用它；留空 = 用 Orca 当前的默认 Agent |
| `turnTimeoutSec` | `1800` | 单轮最长等待；到点后卡片标超时，Orca 会话继续 |
| `maxConcurrent` | `3` | 同时进行的回合数；其余按会话排队 |
| `pollIntervalMs` | `1500` | 多久读一次会话推进卡片 |
| `cardStreaming` | `true` | 关闭则整卡刷新，不逐字打印 |
| `notifyNeedsInput` | `true` | Agent `blocked`/`waiting` 时发飞书提醒 + 桌面通知 |
| `followUpMinutes` | `10` | 最后一次活动（正文续报或 Worker 状态变化）之后还跟多久；Worker 在跑时不受限，只有 `3 ×` 这个值都没变化才算卡住并收尾；0 = 关 |
| `preamble` | `off` | 发给 Orca 时附加多少说明：`off` 只发你的原话；`compact` 加一行卡片格式提示；`full` 额外带工作区和详细规则。这些东西在 Orca 里会显示成你说的话，所以默认不加 |
| `debugLog` | `false` | 把触发原因等细节写进插件日志 |

## 让飞书会话不打扰 Orca 的标签栏

Orca 没有「无标签的 chat」：`orca agent launch` 一定会开一个标签页，CLI 也没有隐藏或关闭 chat 的开关。但**标签是按工作区布局存的**，所以推荐：

1. 在 Orca 里新建一个目录工作区，比如 `~/orca-feishu`（专门给飞书会话用）；
2. 面板 →「飞书应用」→ 工作区选它。之后飞书发起的会话标签都在那个工作区里，你切回自己的项目就看不到它们了。

每个飞书会话只对应**一个** Orca chat（私聊/群/话题各自一个），不会每问一句开一个新标签；插件也从不抢焦点（launch 不带 `--focus`）。

真要完全不在 Orca 出现，只能另跑一个 `orca serve` 独立 profile（`--environment` 指过去），代价是那个 runtime 有自己的一套工作区，而且你在桌面端完全看不到会话——一般不值得。

## 会话模型

会话键（面板「会话」页能看到）：

```
p2p:<chat_id>                   私聊
group:<chat_id>                 普通群（整群）
thread:<chat_id>:<thread_id>    话题 / 回复链
```

`auto`（默认）：私聊永远按私聊；群聊先问一次 `im.chat.get`（缓存 10 分钟）判断是不是话题群，话题群按话题分，普通群按整群分。检测失败时退回整群，不会把同一条提问拆成两次。

绑定在**第一次成功启动会话**后写入，之后一直复用；`/new`、`/agent`、`/workspace` 会清掉绑定，下一条消息新开。工作区被删掉时也会自动重开。

## 权限与隐私

- App Secret 只在 `secrets:own`（Orca 的加密密钥库）里，面板不回显；一次性迁移不会写进设置或普通存储。
- 附件下载到 `os.tmpdir()/orca-feishu-bridge/<bot>/<message>/`，超过 3 天的目录在插件启动时清掉；不写用户家目录。
- 日志只留最近 200 行，只在插件自己的存储里，不含 App Secret。
- 插件不接管飞书以外的任何网络访问；所有 Feishu 请求都是 `https://open.feishu.cn` / `https://open.larksuite.com`。
- 群里谁能提问由「允许的发送者 / 允许的群」控制。留空表示该机器人所在的任何群、任何人（前提是触发规则命中）。

## 限制（都是宿主或平台的边界，不打算假装能做到）

1. **停止 ≠ 中断**：Orca 没有给插件「打断一个 Chat 回合」的接口（`agent send --now` 只能排队/引导，不能取消）。所以卡片上的「停止」只停止飞书侧的跟踪，Orca 里的那一轮会继续跑。要真停，去 Orca 里点停止。
2. **不能替 Agent 点确认**：Agent 进入审批 / 提问时，插件只能提醒你「去 Orca 处理」，不能代按。宿主 API 没有给插件回答审批的能力。
3. **必须是 Chat 界面**：插件靠 `orca agent read` 读会话正文。如果同一个 Agent 在 Orca 里被设置成 CLI/终端界面，`agent launch --surface chat` 会失败或退化成终端，插件会明确提示把界面切成 Chat。
4. **Orca CLI 必须能找到**：worker 先看 `ORCA_CLI_COMMAND`，再找同一个 App 里的 `Resources/bin/orca`，最后找 `PATH`。找不到时面板会显示「Orca CLI：未找到」。
5. **单轮超过 10 分钟**：`orca agent wait` 最多等 600 秒，之后插件靠 `agent read` 继续轮询到 `turnTimeoutSec`，代价是尾部实时性略降。
6. **重启期间的消息**：重连后 5 秒前的积压消息会丢弃；重启前正在跑的回合不会自动接回（Orca 会话本身还在，`/new` 之后可以直接接着问）。

## 开发

```bash
npm install
npm run types      # 生成 .orca/types（改完 manifest / 组件后跑）
npm run typecheck  # tsc --noEmit
npm run build      # esbuild → dist/worker.mjs（提交到仓库，安装方不需要构建）
npm test           # orca plugin test .（纯逻辑 + 面板单测）
npm run check      # orca plugin check .（渲染面板、跑 worker 一次）
npm run dev        # build + orca plugin dev watch . --check
npm run update-plugin             # 沿用已有授权就直接装；需要新授权时打印指纹并以退出码 3 停下
npm run update-plugin -- ap1-xxx  # 用确认过的指纹更新已安装的插件
```

插件可以两种方式跑：

- **dev 插件**：`npm run dev` 或 `orca plugin dev load .`，改完 `orca plugin reload`/直接 reload，数据在 `plugins-data/local.feishu-bridge`；
- **Git 安装**：`orca plugin install https://github.com/suveng/orca-feishu-bridge`，装成 `suveng.feishu-bridge`，数据在 `plugins-data/suveng.feishu-bridge`。有仓库副本的机器用 `npm run update-plugin`；只有插件、没有仓库的机器用 `orca plugin update suveng.feishu-bridge`（同样会问指纹时脚本/命令都不替你 `--approve`）。

  更新只对**按 tag 或按分支跟踪**的安装生效：

  ```bash
  orca plugin update suveng.feishu-bridge    # 从 vX.Y.Z tag 装 → 取最新 tag；分支装 → 取最新提交
  ```

  `v0.1.0` 时期装的插件被**钉在某个提交**上（当时仓库还没有 tag），这种 pin 不会动、详情页也没有「检查更新」入口，只能重装一次：

  ```bash
  orca plugin install https://github.com/suveng/orca-feishu-bridge   # 取最新 vX.Y.Z tag，授权沿用
  ```

两边数据目录不同，切之前把 `storage.json` / `secrets.json.enc` / `panel-state.json` 拷过去，否则就是空白插件。

代码结构：

```
src/worker.ts             activate：命令 / 事件 / 面板请求 → BridgeService
src/panel.tsx             components 面板（无构建步骤，Orca 现编）
src/protocol.ts           面板 ↔ worker 的类型化契约
src/bridge/service.ts     机器人生命周期、设置、日志、并发槽、扫码建应用
src/bridge/bot.ts         一个飞书应用：长连接、消息解析、白名单、队列、卡片动作
src/bridge/turn.ts        一轮回合：建卡 → launch/send → 轮询 read → 收尾
src/bridge/rules.ts       纯规则：会话键、触发、指令、prompt、正文提取
src/bridge/store.ts       Orca storage 持久化
src/feishu/api.ts         飞书 REST（token / 消息 / 资源 / CardKit）
src/feishu/parse.ts       im.message.receive_v1 → InboundMessage
src/feishu/card.ts        卡片 2.0 JSON
src/feishu/card-session.ts CardKit 卡片，失败降级普通卡片 / 文本
src/orca/cli.ts           orca CLI：launch / send / wait / read / installed
```

`dist/worker.mjs` 是提交进仓库的：worker 要用 `@larksuiteoapi/node-sdk` 的长连接和 `ws`，而 Orca 只负责转译 `.ts`，不装依赖；安装方从 Git 拉下来就应该能直接跑。面板不需要 bundle。

## 排错

| 现象 | 先看 |
|---|---|
| 面板显示「失败：…」 | 「日志」页；多半是 App ID / Secret 不对，或应用没发布 |
| 长连接一直「连接中」 | 应用是否开了长连接订阅、是否创建并发布了版本、网络是否能到 open.feishu.cn |
| 群里不回答 | 触发规则（要不要 @、关键词、是否开了「所有消息」）；白名单；缺 `im:message.group_msg` 时飞书根本不会推送未 @ 的消息 |
| 卡片不更新、只有一条「已交给 Orca」 | `cardkit:card:write` 权限缺失时已自动降级为普通卡片；再看日志里的 `卡片更新失败` |
| 执行过程只有工具名、没有命令内容 | 这是宿主边界：`orca agent read` 只给工具名和状态；`agent.tool.*` 钩子只对终端 Agent 触发，Chat 会话不触发（实测）。想看到命令就让 Agent 在回复里写出来 |
| 「Orca CLI：未找到」 | 命令面板跑 `Feishu Bridge: 连接状态`；或设 `ORCA_CLI_COMMAND=/path/to/orca` |
| 回合很快「出错：…」 | 绑定工作区被删、Agent 未安装、Agent 被设成终端界面、Agent 的 chat 启动失败（例如 `Codex stopped before it finished starting`）；换一个 Agent：`/agent pi` |
| 卡片一直「处理中」到 30 分钟超时 | Agent 的 Chat 在 Orca 里没真正开起来；看 Orca 里那个会话，或换 Agent/界面后 `/new` 重来 |

## 许可

MIT
