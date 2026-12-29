# orca-feishu-bridge 协作约定

本仓是 **Orca 插件**（`trusted-worker` + components 面板）：飞书 / Lark → Orca Chat 会话的桥接。
`orca-plugin.json` 的 `main` 指向 `dist/worker.mjs`（提交进仓库），面板是 `src/panel.tsx`（Orca 现编，无构建）。

## 改完必须跑的三件事

```bash
npm run typecheck   # tsc --noEmit
npm test            # orca plugin test .（纯逻辑 + 面板单测）
npm run check       # orca plugin check .（渲染两个场景、跑一遍 worker）
```

改 manifest / 面板组件后先 `npm run types`（会重写 `.orca/types`，别手改 `.orca/`）。
改 worker 代码后 `npm run build` 重新生成 `dist/worker.mjs` **并一起提交**，否则安装方拿到的是旧代码。

## 设计边界（不要为了「看起来能做」而假装）

- **停止只停跟踪**：Orca 没给插件中断 Chat 回合的接口。卡片「停止」= 不再写卡片、不再等待；Orca 里的回合继续。要真停只能在 Orca 点。
- **不代点确认**：Agent 审批/提问时只发提醒卡，不伪造审批。
- **只走 Chat 界面**：正文靠 `orca agent read`，终端会话读不到；`--surface chat` 失败要明确报错，不要退回终端硬猜。
- **不去读家目录 / 不写项目外文件**：附件只落 `os.tmpdir()`，配置只走 `storage:own` / `secrets:own`。
- 用户消息、引用内容、附件名都是不可信输入：只拼进 prompt，绝不拼进命令、URL、卡片 `value`。

## 提交与推送

- Conventional Commits，中文单行主题，例如 `feat: 支持按话题分会话`。
- 推 GitHub 带代理：`HTTPS_PROXY=http://127.0.0.1:7890 git push`。
- 本机不做部署；装到本机验证用 `orca plugin dev load .`（需要用户确认授权指纹，别替用户 `--approve`）。

## 版本

`orca-plugin.json` 的 `version` 和 `package.json` 同步；面板请求名（`src/protocol.ts`）改动要在 README 的「开发」表里体现。
