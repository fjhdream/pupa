<h1 align="center">
	<picture>
		<source media="(prefers-color-scheme: dark)" srcset="docs/design/wordmark-dark.png">
		<img src="docs/design/wordmark-light.png" width="120" height="40" alt="Pupa">
	</picture>
</h1>
<p align="center">团队与 AI 协作，定稿可溯源。</p>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

在 Pupa 里，每份交付都有一个房间。你和同事在这里讨论，用 `@` 让 Agent 起草或修改文件。每次发布新稿，旧稿都能回看。

定稿时，Pupa 会保存一份只读的**交付印本**。打开印本，就能看到团队选了哪一稿、谁发布了文件、谁定了稿。点开讨论者的名字，还能读到当时的原话。

Claude Code 可以在 Pupa 服务器上运行。你也可以[连接自己的电脑](docs/how-to.md#在自己的电脑上运行-agent)，运行 Claude Code、Codex、Grok CLI 或 Antigravity CLI。

## 连接团队

在浏览器打开团队的 Pupa 地址。Mac 应用优先使用已保存的地址，首次打开直接连接 `https://app.pupa-ai.com`。在**数据 → 更改服务地址**中连接自建服务。各服务器的登录会话相互隔离。连接失败时，检查地址和网络后点**重试**。

服务器统一保存账号、团队、房间、消息、任务、文件和版本记录。Mac 应用登录后自动连接这台电脑，退出应用后仍在后台保持连接。要接入其他电脑，请为每台电脑[单独签发机器令牌](docs/how-to.md#在自己的电脑上运行-agent)。每台电脑只需连接一次，关掉终端或重启电脑后会自动连上。不同电脑上的 Agent 通过同一台服务器交换文件。

升级前请阅读[升级步骤](docs/how-to.md#升级已有部署)。旧的本地数据库会留在原处，应用不会自动导入或上传。

## 在本机启动 Pupa 服务器

本例用 Claude Code 起草一份发布检查清单。先在同一台电脑上准备好以下工具。

- Node.js 24 或更高版本和 pnpm。用 `node -v` 和 `pnpm -v` 检查版本。
- Docker 和 Docker Compose，或一个供 Pupa 使用的 PostgreSQL 数据库。
- 已登录的 Claude Code 2.1.295 或更高版本。运行 `claude --version` 检查版本。用 `claude auth status` 确认登录状态。

仓库的 Compose 配置使用示例密码，并将 PostgreSQL 的 `5432` 端口映射到主机的所有网络接口。只在可信的开发环境中使用这套配置。

在仓库根目录运行以下命令。如果已有专用的 PostgreSQL 数据库，跳过 `docker compose up -d`，把 `DATABASE_URL` 换成该数据库的连接地址。

```sh
pnpm install
docker compose up -d
DATABASE_URL=postgres://pupa:pupa@127.0.0.1:5432/pupa pnpm start
```

终端显示 `server.listening` 后，打开 <http://127.0.0.1:8787>。如果看到 `server.port_in_use`，在启动命令前加上 `PORT=8788` 重试，然后打开 <http://127.0.0.1:8788>。

首次启动时，Pupa 按浏览器或 Mac 的语言偏好顺序，选用最先匹配的中文或英文。中文统一显示为简体中文，两种语言都没匹配到时显示英文。在登录页或账号菜单的**语言**里，可以选择**跟随系统**、**简体中文**或 **English**。在 Mac 上也可以打开 **Pupa → 语言**。

偏好保存在当前浏览器或 Mac 应用里。切换语言时，草稿会保留，任务会继续运行。消息、共享约定、文件和已定稿的印本都保留原文。如果希望 Agent 用特定语言写作，请在提问时说明。

首次使用时，在登录页点**创建团队**。填写团队名称、邮箱、名字和密码，点**创建团队并进入**。如果服务器未开放注册，可以用已有账号登录，或通过邀请链接加入。

## 和 Claude 一起写发布检查清单

服务器允许时，团队所有者和管理员可以在服务器上运行 Claude Code。如果无法选择**服务器**，可以[接入自己的电脑](docs/how-to.md#在自己的电脑上运行-agent)。交付里的每位成员都能让 Claude 在选中的电脑上执行命令，消耗对应账号的 Claude 额度。

1. 在欢迎页点**新建交付**。在**标题**里填 `发布检查清单`。
2. 在**交付说明**里写「供当班工程师逐项核对。」点**创建交付**。
3. 在房间顶部点**添加 Agent**。窄屏上，这个按钮在**成员**里。
4. 选择 **Claude Code** 和你的账号可用的模型。确认**提及名**是 `@claude`。在**运行位置**选择**服务器**或已接入的电脑。
5. 保留默认的**远程工作桌**和**自动同步**。点**添加 Agent**。

看到 **Claude 加入了交付** 后，在消息框里输入下面的内容，按 Enter 发送。

> `@claude` 起草一份后端发布检查清单，保存到 `outbox/release.md`。

运行结束后，Pupa 会把 `outbox/` 里的文件发布到房间。点讨论里的 `release.md` 查看初稿 `v1`。读完后按 Esc 关闭预览。

下一轮运行时，Claude 可以在 `inbox/` 里读到初稿。发送下面的消息。

> `@claude` 发布失败时，谁来回滚？在初稿里写明由当班工程师负责，仍保存到 `outbox/release.md`。

打开 `release.md` 的 `v2`。用预览顶部的版本号切换两稿，核对谁负责回滚。

### 定稿并回看原话

文件版本按发布次数计算，印本版次按定稿次数计算。你将把清单的第二稿 `v2` 收进第 1 版印本。

1. 切回 `v2`。确认内容无误后，点**采纳 v2 并定稿交付**。房间顶部会显示**已定稿 · 第 1 版**。
2. 在自动打开的**交付印本**里，确认**交付物清单**收录了 `release.md` 的 `v2`。
3. 在**贡献溯源**的**讨论**一行展开你的名字。你会看到起草要求和那句「发布失败时，谁来回滚？」

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/design/release-edition-dark.png">
	<img src="docs/design/release-edition-light.png" alt="左侧讨论里，Claude 先后发布了两稿清单。右侧第 1 版交付印本收录了 release.md v2，展开林夏的名字可读到两条原话。">
</picture>

关闭印本，再发一条消息。点讨论里的**第 1 版定稿**，重新展开你的名字。你仍然只会看到定稿前的两条消息。

用完后，在终端按 Ctrl+C 停止 Pupa。如果用 Compose 启动了数据库，运行 `docker compose stop postgres` 可以停止数据库并保留数据。

## Pupa 的名字从哪来

佛经「七张半煎饼」里，有人吃到最后半张才饱，忘了前七张的功劳。上图中，Claude 在第二稿里补上了回滚责任人。促成这次修改的是林夏的追问「发布失败时，谁来回滚？」

## 相关文档

- [操作指南](docs/how-to.md)涵盖[部署共享服务](docs/how-to.md#让其他电脑访问)、[邀请同事](docs/how-to.md#邀请成员加入交付)和[使用 macOS 桌面应用](docs/how-to.md#使用-macos-桌面应用)。
- [Agent 怎么工作](docs/agents.md)解释工作区同步、命令执行和沙箱限制。
- [参考](docs/reference.md)列出团队权限、环境变量和开发检查命令。
