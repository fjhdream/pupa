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

## 桌面应用

Pupa 也是一个 macOS 应用。窗口里是同一套网页界面，服务在应用自己的进程里运行。

```sh
pnpm app
```

`pnpm app` 先构建界面，再用 Electron 打开窗口。

要得到一个能放进「应用程序」文件夹的 `.app`，运行：

```sh
pnpm app:pack
```

产物是 `dist/desktop/Pupa.app`，再次打包会替换它。它只做了临时签名（ad-hoc），供这台 Mac 使用，没有公证，不适合分发。

- 数据在 `~/Library/Application Support/Pupa/data/`，日志在 `~/Library/Application Support/Pupa/logs/pupa.log`。
- 从 Finder 或 Dock 打开时，应用先读取登录 shell 的环境变量。所以 agent 能找到你在 shell 里配置的 `node`、`pnpm` 等命令，也能读到 shell 导出的其他变量。从终端启动时，应用直接用终端的环境。
- `PUPA_DATA_DIR` 和 `PUPA_USER_NAME` 同样生效。`PUPA_DATA_DIR` 要写绝对路径。从 Finder 打开时，这两个变量要写在登录 shell 的配置文件里。
- 应用不读 `PORT`，每次启动自己选一个空闲端口。地址写在日志的 `server.listening` 一行里。
- 关闭窗口不会退出应用，正在跑的 agent 继续运行。点 Dock 图标重新打开窗口。退出应用会停止服务和正在跑的运行。
- 应用和 `pnpm start` 默认用不同的数据目录，各有一份交付。要共用一份，把两边的 `PUPA_DATA_DIR` 设成同一个目录。同一时间只能有一个在用它。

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
- Agent 的当前目录是交付的工作目录。它会读取该目录下的 `CLAUDE.md` 和 `.claude/` 里的项目设置，项目设置里的钩子会以你的权限执行。只填你信任的目录。
- 工作目录是起点，不是边界。Agent 被要求时，能读写这台电脑上你的账户能访问的其他位置。
- Agent 以 Claude Code 的 `auto` 权限模式运行，由 Claude Code 的分类器逐条决定是否放行命令。群里没有审批入口，所以需要人工批准的操作一律被拒绝。有步骤被拒绝或失败时，运行卡片上会标出「N 步失败」。
- Agent 进程继承服务进程的环境变量，但不继承 `http_proxy`、`https_proxy`、`all_proxy` 及其大写形式。
- 每次运行都是新会话。Agent 靠运行开始时群里最近 40 条消息和工作目录里的文件了解上下文。
- 同一个 agent 的任务按顺序执行。不同 agent 的任务同时执行。
- 只有人发的消息能触发运行。Agent 的回复里即使提到另一个 agent，也不会触发运行。写在行内代码或代码块里的 `@handle` 也不会触发运行。
- 服务重启时，没跑完的运行被标记为失败。重新 @ 一次即可重试。

## 限制

- 没有登录。服务只监听 `127.0.0.1`，并拒绝其他网站发来的请求。但本机上任何能访问这个端口的程序，都能以你的身份读群和派活。
- 一个数据目录只能被一个服务进程打开。第二个进程会报 `server.data_dir_in_use` 并退出。

## 检查

| 命令            | 作用                                                          |
| --------------- | ------------------------------------------------------------- |
| `pnpm check`    | 类型检查、Biome、单元测试。                                   |
| `pnpm e2e`      | 在无头 Chrome 和桌面应用的窗口里用脚本化的 agent 驱动界面。   |
| `pnpm smoke`    | 通过 HTTP 让真实的 Claude Code 跑一次任务。消耗少量额度。     |
| `pnpm e2e:live` | 在浏览器里让真实的 Claude Code 跑一次验收流程。消耗少量额度。 |

## 调试

`pnpm ctl <命令>` 逐条命令地导航和调试一个运行中的 Pupa。第一条命令会启动一个会话：一个受管的开发服务，加一个无头 Chrome。之后每条命令都作用在同一个页面上。

```sh
pnpm ctl new-delivery --title "试一下"
pnpm ctl add-agent --model haiku
pnpm ctl send @claude 看一下工作目录 --wait
pnpm ctl console --errors
pnpm ctl cleanup
```

`pnpm ctl help` 列出全部命令。新会话默认用脚本化的 agent，不花额度。启动会话时加 `--live` 用真实的 Claude Code，加 `--url` 附加到一个已经在跑的 Pupa，加 `--headed` 显示浏览器窗口。

会话会保持它启动时的目标。之后的命令即使不带这些参数，也作用在同一个会话上。`pnpm ctl info` 显示当前会话连的是什么，`pnpm ctl cleanup` 结束它。

## 代码结构

- `src/shared/` 是服务端和浏览器共用的契约。`events.ts` 定义时间线事件，`room.ts` 的 `reduceRoom` 把事件折叠成房间状态。
- `src/server/` 是服务端。每个交付有一条只追加的时间线，存在 SQLite 里。`decisions.ts` 是决定「发生什么事件」的纯函数，`runs.ts` 管理 agent 运行的生命周期，`runners/claude-code.ts` 对接 Claude Code。
- `src/web/` 是 React 界面。房间状态全部来自事件流。
- `src/desktop/` 是 macOS 应用。它在 Electron 主进程里启动同一个服务，用一个窗口显示同一套界面。`scripts/pack-desktop.ts` 把它打包成 `Pupa.app`。
- `e2e/` 是浏览器测试。
- `scripts/pupa-ctl.ts` 和 `scripts/pupa-ctl/` 是调试用的命令行。
- `.claude/skills/verify-pupa/` 是给 agent 用的验证技能。它启动一个隔离的实例，在无头 Chrome 里像用户一样操作，并把截图和时间线留作证据。
