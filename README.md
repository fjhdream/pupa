# Pupa

Pupa 把每个交付做成一个群。人和 agent 在同一条消息流里说话、派活、汇报。

## 运行

你需要 Node 24 或更高版本、pnpm，以及本机已登录的 Claude Code。

```sh
pnpm install
pnpm start
```

`pnpm start` 先构建界面，再启动服务。打开 <http://127.0.0.1:8787>。

开发时用 `pnpm dev`。它同时启动服务和 Vite，界面在 <http://localhost:5173>，改代码后自动刷新。

## 用法

1. 点「新建交付」，填标题。工作目录填你项目的绝对路径。留空时 Pupa 在数据目录下新建一个空目录。
2. 在交付里点「添加 Agent」，选模型。
3. 在输入框里写 `@claude` 加上要做的事，按 Enter 发送。
4. 消息下方出现运行卡片，实时显示 agent 调用的工具和它的说明。完成后，agent 的回复作为一条普通消息出现在群里。
5. 运行中可以点「停止」。

## 配置

| 环境变量         | 默认值     | 含义                                                                        |
| ---------------- | ---------- | --------------------------------------------------------------------------- |
| `PORT`           | `8787`     | 服务端口。服务只监听 `127.0.0.1`。                                          |
| `PUPA_DATA_DIR`  | `./data`   | 数据目录。数据库是其中的 `pupa.db`，自动创建的工作目录在 `workspaces/` 下。 |
| `PUPA_USER_NAME` | 系统用户名 | 你在群里显示的名字。                                                        |

## Agent 怎么运行

- Agent 是一次 Claude Code 会话，由 Claude Agent SDK 启动，使用你本机的 Claude Code 登录。
- Agent 的当前目录是交付的工作目录，它会读取该目录下的 `CLAUDE.md` 和项目设置。
- Agent 以 `auto` 权限模式运行。安全分类器逐条判断命令，高风险操作被拒绝。群里没有审批入口，所以需要人工批准的操作一律被拒绝。
- Agent 进程不继承 `http_proxy`、`https_proxy`、`all_proxy` 及其大写形式。
- 每次运行都是新会话。Agent 靠群里最近 40 条消息和工作目录里的文件了解上下文。
- 同一个 agent 的任务按顺序执行。不同 agent 的任务同时执行。
- 只有人发的消息能触发运行。Agent 的回复里即使提到另一个 agent，也不会触发运行。
- 服务重启时，没跑完的运行被标记为失败。重新 @ 一次即可重试。

## 检查

| 命令            | 作用                                                          |
| --------------- | ------------------------------------------------------------- |
| `pnpm check`    | 类型检查、Biome、单元测试。                                   |
| `pnpm e2e`      | 在无头 Chrome 里用脚本化的 agent 驱动界面。                   |
| `pnpm smoke`    | 通过 HTTP 让真实的 Claude Code 跑一次任务。消耗少量额度。     |
| `pnpm e2e:live` | 在浏览器里让真实的 Claude Code 跑一次验收流程。消耗少量额度。 |

## 代码结构

- `src/shared/` 是服务端和浏览器共用的契约。`events.ts` 定义时间线事件，`room.ts` 的 `reduceRoom` 把事件折叠成房间状态。
- `src/server/` 是服务端。每个交付有一条只追加的时间线，存在 SQLite 里。`decisions.ts` 是决定「发生什么事件」的纯函数，`runs.ts` 管理 agent 运行的生命周期，`runners/claude-code.ts` 对接 Claude Code。
- `src/web/` 是 React 界面。房间状态全部来自事件流。
- `e2e/` 是浏览器测试。
