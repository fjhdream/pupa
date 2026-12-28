# 操作指南

本页提供部署服务、管理账号和团队、使用工作区与房间产物、连接机器、运行 macOS 桌面应用和调试的操作步骤。第一次上手 Pupa，先完成[入门教程](../README.md)。权限表、环境变量、限制和代码结构见[参考](reference.md)。Agent 的运行位置、连接门禁、会话行为和沙箱边界见[Agent 怎么工作](agents.md)。

## 启动服务

启动服务前，先准备好下面三项：

- Node.js 24 或更高版本。
- pnpm。
- 如果要运行服务器上的 Agent，在服务器 `PATH` 上安装并登录 Claude Code，命令是 `claude`，版本为 2.1.295 或更高。

在 Pupa 的代码目录里依次运行下面的命令：

```sh
pnpm install
docker compose up -d
DATABASE_URL=postgres://pupa:pupa@127.0.0.1:5432/pupa pnpm start
```

`docker compose up -d` 会在本机启动一个 PostgreSQL 实例，账号、密码和库名都是 `pupa`。`DATABASE_URL` 必须以 `postgres://` 或 `postgresql://` 开头。

Pupa 把账号、会话、交付、事件、邀请和机器记录在 PostgreSQL 里。Agent 的工作区文件和房间产物不进 PostgreSQL，而是保存在 `PUPA_DATA_DIR` 或你配置的 S3 对象存储里。

`pnpm start` 先构建前端界面，再启动服务。启动完成后，在浏览器里打开 <http://127.0.0.1:8787>。

开发界面或服务时，带上 `DATABASE_URL` 运行 `pnpm dev`。它会同时启动服务端和 Vite，页面地址是 <http://localhost:5173>，修改代码后自动刷新。

运行测试时，直接执行 `pnpm test`。测试命令会自动启动一个临时的 PostgreSQL，不读取你的 `DATABASE_URL`。

## 创建团队与注册

新部署的服务默认开放团队自助注册（`PUPA_ORG_SIGNUP=open`）。打开页面后，按下面步骤创建第一个团队：

1. 在登录页点 **创建团队**。
2. 填好邮箱、名字、密码和 **团队名称**。密码长度要求 8 到 200 个字符。
3. 点 **创建团队并进入**。

你会直接成为这个团队的所有者，并进入首页。已登录的人也可以在侧栏顶部的团队菜单里点 **创建团队** 再建新团队。

如果不想开放自助注册、只允许通过邀请链接加入，启动服务时设置 `PUPA_ORG_SIGNUP=closed`。

## 登录与退出

在登录页输入邮箱和密码，点 **登录**。一次登录在 30 天内有效。

输错密码不会锁定账号，但会拖慢下一次密码核对。同一个邮箱在 10 分钟内输错 5 次后，下一次核对会先等待 1 秒。之后每再错一次，等待时间翻倍，最长 8 秒。核对超过 1 秒时，表单显示 **Pupa 正在核对密码**。输对一次后，等待时间清零。

要退出登录，点侧栏底部你的名字打开菜单，再点 **退出登录**。

## 修改密码与账号安全

### 修改自己的密码

1. 点侧栏底部你的名字，再点 **修改密码**。
2. 填入当前密码和新密码。新密码长度要求 8 到 200 个字符。
3. 提交表单。你在其他浏览器和设备上的登录会全部退出，当前浏览器保持登录。

### 账号可能被别人用过时

修改密码不会撤销这个账号名下的机器。怀疑账号被别人使用过时，必须按下面的顺序操作：

1. 先点侧栏底部你的名字，在 **修改密码** 里换掉密码，让其他设备上的登录立即失效。
2. 再点 **我的机器**，逐台撤销受影响的机器。

顺序不能颠倒。如果先撤销机器再改密码，尚未退出的会话可以马上重新添加机器。

撤销完成后，这些机器的令牌立即失效，正在运行的机器程序会退出。这些机器上的 Agent 仍留在交付里，成员列表里标着 **已撤销**，无法再被 `@`。你需要重新添加机器，再添加一个放在新机器上的 Agent。

## 邀请成员加入交付

1. 打开目标交付，点顶部的 **邀请成员**。看不到这个按钮时，说明当前角色没有邀请权限，见[谁能做什么](reference.md#谁能做什么)。
2. 填入对方的邮箱，点 **生成邀请链接**。
3. 复制 **邀请链接**，通过其他渠道发给对方。Pupa 不发邮件。

邀请链接 7 天内有效，只能使用一次，且只能由被邀请的邮箱使用。对方打开链接后，按页面状态完成加入：

- 这个邮箱还没有账号时，填入名字和密码，点 **创建账号并加入**。
- 这个邮箱已有账号但未登录时，填入密码，点 **登录并加入**。
- 已经用这个邮箱登录时，点 **加入交付**。
- 当前登录的是另一个邮箱时，先退出登录，再用被邀请的邮箱登录或创建账号。

已使用或已过期的链接只显示 **邀请已经用过了** 或 **邀请已过期**，不泄露交付名称、邀请人和邮箱。

加入成功后，这个交付会出现在对方的交付列表里。打开房间顶部的成员面板，可以看到交付里的人、Agent，以及每个 Agent 的运行位置和工作区状态。

通过交付邀请新建的账号，会同时成为这个交付所在团队的成员。已有账号的人来自其他团队时，只加入这个交付，不加入团队，这个交付会出现在对方侧栏的 **其他团队的交付** 下面。

## 管理团队

一份 Pupa 服务可以同时服务多个团队。每个团队有独立的交付和成员，彼此不可见。侧栏顶部显示你当前所在的团队。能切换团队、查看 **团队成员** 或 **创建团队** 时，点团队名称打开团队菜单。这三件事都没有时，名称只是显示在侧栏上，点不开菜单。访问 `/o/<团队 id>` 可以直接打开对应团队。

从早期版本升级上来的已有账号和交付保留在 **默认团队** 里，团队权限见[谁能做什么](reference.md#谁能做什么)。

### 邀请同事加入团队

只有团队的所有者和管理员可以邀请同事加入团队，且只有所有者可以邀请所有者。

1. 点开侧栏顶部的团队菜单，点 **团队成员**，再点 **邀请加入团队**。
2. 填入对方的邮箱，选择角色，点 **生成邀请链接**。
3. 复制 **邀请链接**，通过其他渠道发给对方。Pupa 不发邮件。

团队邀请链接同样 7 天内有效，只能使用一次，且只能由该邮箱使用。对方打开链接后按下面对应情况加入：

- 这个邮箱还没有账号时，填入名字和密码，点 **创建账号并加入**。
- 这个邮箱已有账号但未登录时，填入密码，点 **登录并加入**。
- 已经用这个邮箱登录时，点 **加入团队**。

### 控制自助注册与服务器 Agent

服务默认开放团队自助注册（`PUPA_ORG_SIGNUP=open`）。启动服务时设为 `PUPA_ORG_SIGNUP=closed` 可以关闭自助注册，只允许通过邀请链接加入。

单进程模式（`PUPA_ROLE=all`）默认允许团队的所有者和管理员添加服务器上的 Agent。纯控制面网关（`PUPA_ROLE=control`）默认关闭服务器 Agent，成员使用自己电脑上的 Agent，见[在自己的电脑上运行 Agent](#在自己的电脑上运行-agent)。需要显式覆盖时，通过 `PUPA_SERVER_AGENTS=all` 或 `PUPA_SERVER_AGENTS=none` 配置。

## 使用工作区与房间产物

在 Pupa 里，每个 Agent 都有自己独立的工作区，不再共用一个交付级目录。

### 新建交付并添加 Agent

1. 点 **新建交付**，输入 **标题**，按需要填写 **交付说明**，然后点 **创建交付**。交付会建在你当前所在的团队里。
2. 在交付房间里点 **添加 Agent**，选定 **程序**、**模型** 和 **运行位置**。运行位置和各程序的差别见[Agent 在哪里运行](agents.md#agent-在哪里运行)。
3. 如需调整思考、运行权限或同步方式，展开 **高级设置**。在 **工作区与同步** 中选择工作区和同步方式。
   - **Pupa 远程工作桌** 是默认选项，提供由 Pupa 托管并同步的隔离工作区。服务器上的 Agent 固定使用 **Pupa 远程工作桌**。
   - 机器上的 Agent 还可以选择该机器启动时用 `--mount` 授权的 **本机挂载目录**。
   - 同步方式选 **自动同步** 时，Pupa 在每轮运行前自动拉取工作区和房间产物，运行后自动发布 `outbox/` 产物并推送改动。选 **手动同步** 时，只在你手动同步或 Agent 自主发出 `pupa-sync` 指令时同步。
4. 核对工作区和同步方式。使用自己的机器时，先确认命令执行范围和额度消耗，再点 **添加 Agent**。

### 派活、手动同步与采纳产物

1. 在底部输入框里写 `@<提及名>` 加上任务说明，按 Enter 发送。
2. 消息下方会出现运行卡片，实时显示 Agent 调用的工具和说明。运行中点 **停止** 可以中止任务。完成后，Agent 的回复会作为普通消息出现在时间线里。
3. 正常与手动同步的 Agent 默认隐藏工作区同步控件；点开房间顶部的成员面板，点击对应 Agent 右侧的 **工作区与同步** 可展开，执行 **拉取**、**推送**，或切换 **改为手动** / **恢复自动**。发生同步异常时会自动展开恢复入口。
4. Agent 把要交付的文件写进工作区的 `outbox/` 目录后，Pupa 会把文件发布为带版本号的 **房间产物**，并同步到房间内所有 Agent 的只读 `inbox/` 目录。
5. 要由人直接上传文件，先点房间顶部 **交付文件**，再点 **上传文件**，支持任意类型、最大 100 MB 的文件。
6. 在时间线或 **交付文件** 面板点文件名，桌面宽屏可边讨论边看稿，窄屏打开全屏预览。点版本号切换版本，核对发布人和内容，再点 **采纳为终稿**。印记只出现在预览里，不会改写文件。点 **下载** 可保存原件。

房间支持预览最多 128 KiB 的 UTF-8 文本。Markdown 文件不超过 32 KiB 时显示排版，超出时按纯文本显示。其他文件请下载查看。预览不会加载文档中的外部图片。

侧栏按文件状态分组：没有文件为 **进行中**；有任一文件的最新版本尚未采纳为 **待确认**；全部文件的最新版本都已采纳为 **已定稿**。发布新版会重新进入待确认，原版的终稿标记保留到有人改选其他版本。选定旧版时，更新的版本仍会提示待确认。

## 在自己的电脑上运行 Agent

下面的步骤把一台电脑连到一个用 `pnpm start` 启动的 Pupa 服务。[使用 macOS 桌面应用](#使用-macos-桌面应用)登录后会自动把本机连成机器，不需要下面这些步骤。

那台电脑可以是 macOS 或 Linux，不需要 Pupa 的代码，也不用先装 Node.js。启动命令只用到系统自带的 `curl` 和 `tar`。要在那台电脑上运行哪种程序，先在它的 `PATH` 上装好并登录对应的 CLI：

- Claude Code 使用 `claude` 命令，版本 2.1.295 或更高。在 Linux 上还要装 `bubblewrap` 和 `socat`，它的沙箱要用。
- Codex CLI 使用 `codex` 命令。
- Grok CLI 使用 `grok` 命令。
- Antigravity CLI 使用 `agy` 命令，登录凭证留在这台电脑上，Pupa 不收集密钥。

四个程序可以同时安装，机器程序会按 Agent 的配置调用对应命令。替换其中一个命令后，下一次运行就会使用新程序。

1. 在 Pupa 页面里点侧栏底部你的名字，再点 **我的机器**。填入机器名称，点 **添加机器**。
2. 复制对话框里显示的 **启动命令** 和 **令牌**。令牌在页面里只显示这一次，关掉对话框前必须先复制。
3. 在那台电脑的终端里粘贴启动命令，不用改动：

   ```sh
   curl -fsSL https://pupa.example.com/connect.sh | sh
   ```

4. 终端显示 `Machine token (input hidden):` 时，粘贴令牌并按 Enter。输入内容不会显示在屏幕上。显示 `Connected as` 和机器名称后，令牌已经存在这台电脑上，机器程序留在后台运行，可以关掉终端。超过十秒还没连上时，终端会说明程序仍在启动。这时可以按 Ctrl-C 结束等待，后台的机器程序会继续启动。macOS 询问能否访问文件夹时，点 **允许**。
5. 以后不用再运行命令，也不用再输令牌。重启电脑并登录后，它会自动连上。要换成另一台机器的令牌，再运行同一条命令，粘贴新的。
6. 连上后，**我的机器** 里这台机器会显示 **在线**。等要使用的程序显示 **可用** 后，再添加 Agent，见[连接门禁](agents.md#连接门禁)。

### 机器程序的常用参数与运行行为

- `/connect.sh` 由 Pupa 服务提供，里面带着和服务同一版本的机器程序。它把程序放进 `~/.pupa/program/`，连接的地址是 `PUPA_PUBLIC_URL`，没设时是你访问它用的本机地址。再次运行同一条命令时，有新版本就会换上。旧版本不会自动删除，停掉机器程序后可以删掉整个 `~/.pupa/program/`。
- 那台电脑的 `PATH` 上有 Node.js 24 或更高版本时，机器程序用它运行。没有时，脚本从 `https://nodejs.org/dist` 下载官方 Node.js（30 到 60 MB），核对 SHA-256，把其中的 `node` 放进 `~/.pupa/node/`。它只给 Pupa 用，不需要管理员权限，也不改 `PATH`。下载慢时，用 `PUPA_NODE_MIRROR` 换成镜像，例如 `curl -fsSL https://pupa.example.com/connect.sh | PUPA_NODE_MIRROR=https://npmmirror.com/mirrors/node sh`，核对方式不变。Alpine 这类不用 glibc 的 Linux 运行不了官方 Node.js，要先用系统的包管理器装好 Node.js 24。
- 服务的证书由私有证书机构签发时，先在终端里用 `export` 设好 `CURL_CA_BUNDLE` 和 `NODE_EXTRA_CA_CERTS`，再运行启动命令。后台的机器程序沿用终端里 `NODE_EXTRA_CA_CERTS`、`CURL_CA_BUNDLE`、`SSL_CERT_FILE` 和 `SSL_CERT_DIR` 的值。再运行启动命令时没设的，就不再沿用。
- 启动命令把机器程序装成当前用户的后台服务，macOS 上由 launchd 管理，Linux 上由 systemd 管理，不需要管理员权限。它出错退出后会自动重新启动。设置和日志在 `~/.pupa/resident/`，每个服务地址各有一份。
- 再运行一次启动命令，机器程序会重新启动，并重新检查电脑上的 Claude Code、Codex 等程序。新装或新登录了其中一个以后，就这样做。没做完的任务会中断，所以先等它们结束。没写的参数沿用上次的值。提示里写着 `press Enter to use the saved one` 时，直接按 Enter 就用已存的令牌。
- Linux 账号没有权限在退出登录后保留程序时，机器程序会随退出登录停止。终端最后会写明这一点，并给出要运行的命令 `sudo loginctl enable-linger <用户名>`。
- 不想让它留在后台时，加 `--foreground`，它就只在这个终端里运行，关掉终端就断开。没有 launchd 或 systemd 的电脑，例如容器，只能这样运行，机器程序会自己改用这种方式并说明。
- 在 Mac 上，后台的机器程序在你登录桌面后才运行，因为 Claude Code 等程序的登录存在钥匙串里，没登录桌面时读不到。只用 ssh 连着、没人登录桌面的 Mac 装不了后台程序，机器程序会留在终端里运行。
- 要停掉后台的机器程序，并删掉它的设置和已存的令牌，运行 `curl -fsSL https://pupa.example.com/connect.sh | sh -s -- --uninstall`。这台机器仍在 **我的机器** 里，要另外撤销。
- 要传参数时，在启动命令末尾加 `-s --`，再写参数，例如 `curl -fsSL https://pupa.example.com/connect.sh | sh -s -- --help`。
- 令牌不放在命令行参数里，避免留在 shell 历史和进程列表里。在非交互环境里启动时，用 `PUPA_MACHINE_TOKEN` 环境变量传令牌，例如 `curl -fsSL https://pupa.example.com/connect.sh | PUPA_MACHINE_TOKEN="$(cat token.txt)" sh`。传入 `--token` 会报 `machine.token_on_command_line` 并退出。
- 令牌在服务接受以后存进 `~/.pupa/machine-tokens/`，每个服务地址一个文件，权限为 `0600`。在后台运行时，用环境变量或标准输入传的令牌也会保存，因为重启后要用它。加了 `--foreground` 时，只保存在终端里粘贴的令牌。没有终端时，机器程序直接用已存的令牌。服务拒绝这个令牌时，机器程序删掉文件并退出。要让这台电脑忘掉令牌，在 **我的机器** 里撤销它，或删掉文件。哪些 Agent 读得到这个文件，见[Agent 能碰到什么](agents.md#agent-能碰到什么)。
- `PUPA_SERVER` 环境变量可以代替 `--server`。`--server` 必须填写 Pupa 的最终地址，机器程序不跟随重定向。如果反向代理把 `http://` 重定向到 `https://`，机器程序会连接失败，日志里的 `machine.connect_failed` 会写着 `unexpected redirect`。
- 同步的 **Pupa 远程工作桌** 默认存放在 `~/.pupa/machine-workspaces`。用 `--dir <目录>` 或环境变量 `PUPA_MACHINE_DIR` 可以指定其他已存在的目录。
- 要让 Agent 直接在本地项目目录里工作，启动机器程序时通过 `--mount <名称>=<目录>` 或 `--mount <名称>:<显示名>=<目录>` 授权本机挂载目录。参数可以重复传多次，也可以通过环境变量 `PUPA_MACHINE_MOUNTS` 以逗号或换行分隔传入：

  ```sh
  curl -fsSL https://pupa.example.com/connect.sh | sh -s -- --mount repo=/path/to/repo
  ```

- `--help` 只打印用法。`--dry-run` 检查地址、目录和挂载配置并输出 JSON，不读取令牌，也不发起连接。和 `--uninstall` 一起用时，只说明会停掉和删除什么，不做改动。
- 断线后，机器程序在两分钟内每秒重连一次，之后改为更长的间隔，并在重连后重新检查程序。
- 从最后一次心跳算起的两分钟内，这台机器上的 Agent 仍可被 `@`，新任务会先排队。机器在两分钟内回来时，还活着的进程会接回原运行而不重发。已送出但机器未报回的任务会标记失败。重新发起前先检查工作区，避免重复修改。超过两分钟仍未恢复时，排队任务和已送出任务都会失败，成员列表标着 **离线**，`@` 菜单把它列在 **还不能提及** 下面。
- Pupa 服务端升级且不再兼容旧版机器程序时，机器程序会在日志里输出 `machine.outdated` 并退出。用启动命令装在后台的，会自动下载新版本并重新连上。桌面应用装的，要更新应用。加了 `--foreground` 的，要重新运行启动命令。从代码目录用 `pnpm machine` 启动的，先拉取最新代码并运行 `pnpm install`。浏览器里未刷新的旧页面会显示 **Pupa 已经更新**，点 **刷新页面** 即可。
- 同一个令牌同一时间只允许一个机器程序在线。用同一个令牌启动第二个程序时，新程序会接管连接，旧程序退出，旧程序上正在运行的任务会标记为断线失败。
- 在 **我的机器** 里撤销一台机器后，它的令牌立即失效，正在运行的机器程序会退出，不再重新启动，尚未送出的任务不再派发。

## 让 Agent 在云端沙箱里运行

配置以后，团队的所有者和管理员添加 Claude Code 时，运行位置多出「云端沙箱」。每个这样的 Agent 有一台自己的 Railway 沙箱，空闲时休眠，有人 @ 它时醒来。它怎么工作见[云端沙箱里的 Agent](agents.md#云端沙箱里的-agent)。

开始前要有：

- 一个能用 Railway 沙箱的 Railway 账号。
- 一个沙箱能从公网连到的 Pupa 地址。沙箱里的机器程序用 `PUPA_PUBLIC_URL` 连回服务。
- 一个模型密钥。它可以是 Anthropic 的，也可以是兼容 Anthropic 接口的服务的，例如 DeepSeek。

1. 在 Railway 新建一个只放沙箱的项目，或者在已有项目里新建一个只放沙箱的环境。原因见[Railway 令牌能碰到什么](#railway-令牌能碰到什么)。
2. 在这个环境里新建一个项目令牌。
3. 在运行 Pupa 服务的机器上设置下面这些环境变量。把尖括号里的内容换成实际的值：

   ```sh
   PUPA_PUBLIC_URL=https://pupa.example.com
   PUPA_SANDBOX_RAILWAY_TOKEN=<项目令牌>
   PUPA_SANDBOX_ANTHROPIC_AUTH_TOKEN=<模型密钥>
   ```

4. 从服务的环境里去掉 `RAILWAY_TOKEN` 和 `RAILWAY_API_TOKEN`。Railway SDK 会自己读这两个变量，服务器上的 Agent 也会继承它们，所以设了它们时服务拒绝启动。
5. 重启服务。只设了一部分变量时，服务拒绝启动，并写出缺哪一个。
6. 用 `scripts/sandbox-smoke.ts` 检查一遍，见[检查云端沙箱](#检查云端沙箱)。

要用账号令牌或工作区令牌时，再把 `PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID` 设为放沙箱的环境的编号。不设这个变量时，Pupa 把令牌当作项目令牌。所有变量见[配置](reference.md#配置)。

### 用 DeepSeek 的模型

设置下面两个变量：

```sh
PUPA_SANDBOX_ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
PUPA_SANDBOX_ANTHROPIC_AUTH_TOKEN=<DeepSeek 的 API key>
```

沙箱里的 Claude Code 拿到的是 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN`。`claude auth status` 这时报告已登录，所以[连接门禁](agents.md#连接门禁)能通过。添加 Agent 时选的模型编号照常传给 Claude Code，DeepSeek 自己把 `claude-*` 模型名对应到它的模型。

### 沙箱里装了什么

服务器用 Railway 的默认镜像加上 `socat` 包新建沙箱，也就是 `Sandbox.template().withPackages("socat")`。默认镜像里有 Node.js、Claude Code 和 bubblewrap，但是没有 `socat`。Linux 上 Claude Code 给 shell 命令设的沙箱要用 `socat` 转发网络，没有它时每次运行都以 `sandbox-unavailable` 失败。Railway 按内容缓存这个模板，所以每个环境只装一次。

机器程序不在镜像里。服务器启动程序前，把自己这一版的机器程序写进沙箱。服务升级以后，下一次启动用的就是新版。

### Railway 令牌能碰到什么

服务器拿 `PUPA_SANDBOX_RAILWAY_TOKEN` 新建、唤醒和删除沙箱。令牌只在服务器上，不进沙箱。Agent 进程看不到以 `PUPA_` 开头的变量。

项目令牌能对它所在的整个环境操作，不只是沙箱：那里的服务、服务的变量和部署它都能碰到。账号令牌和工作区令牌能碰到账号或工作区里的每个项目。能读到服务器环境变量的人都能拿到这个令牌。所以要把沙箱放进一个只放沙箱的环境。这样令牌泄露时，碰得到的只有沙箱，碰不到数据库和其他服务。

### 套餐的沙箱上限

每个云端沙箱 Agent 占一台沙箱，休眠时也占。Railway 套餐限制每个环境里的沙箱数量，2026 年 12 月时 Hobby 套餐是 50 台。到了上限，新建沙箱失败，服务日志里有 `step` 为 `create` 的 `sandbox.wake_failed`。

Pupa 还不能删除 Agent。不再用的 Agent 也占着沙箱，直到它空闲满 `PUPA_SANDBOX_DESTROY_AFTER_IDLE_MINUTES` 分钟，Railway 删掉它。默认是 10080 分钟，也就是 7 天。要更快空出名额，就把这个值调小。

### 找到漏掉的沙箱

服务器拿到 Railway 新建的沙箱后，立刻记一行 `sandbox.created`，带着 `machineId` 和 `sandboxId`，然后才把它记进数据库表 `machine_sandboxes`。服务在这两步之间崩溃时，这台沙箱不在表里，以后没有人再用它。按下面的步骤找到它：

1. 从服务日志里取出每一行 `sandbox.created` 的 `sandboxId`。
2. 去掉日志里后来又出现在 `sandbox.destroyed`、`sandbox.retired` 或 `sandbox.gone` 里的 `sandboxId`。
3. 在数据库里运行 `SELECT sandbox_id FROM machine_sandboxes WHERE sandbox_id IS NOT NULL;`。
4. 第 2 步剩下的、第 3 步里没有的，就是漏掉的沙箱。

`sandbox.destroy_failed` 里的 `sandboxId` 是服务器想删却没删掉的沙箱，也按漏掉的处理。

漏掉的沙箱里没有程序在跑。它几分钟内休眠，空闲到期后被 Railway 删掉，在那之前占一个名额。要马上删掉它，在 Pupa 的代码目录里、设置了 `PUPA_SANDBOX_RAILWAY_TOKEN` 的 shell 里运行下面的命令，把 `<sandboxId>` 换成沙箱编号。用账号令牌时，同时设置 `PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID`。

```sh
node --input-type=module -e '
import { Sandbox } from "railway";
const token = process.env.PUPA_SANDBOX_RAILWAY_TOKEN;
const environmentId = process.env.PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID;
const auth = environmentId ? { token, environmentId } : { token, authType: "project-token" };
await (await Sandbox.connect(process.argv[1], auth)).destroy();
' <sandboxId>
```

### 检查云端沙箱

`scripts/sandbox-smoke.ts` 只通过 HTTP 接口走一遍：注册一个新用户，新建交付，添加一个在云端沙箱里运行的 Claude Code Agent，模型是 `claude-haiku-5-5`。等它准备好以后，@ 它写一个文件。等它休眠以后，再 @ 一次。服务要允许新用户注册，最好用一个新的数据库。

在 Pupa 的代码目录里运行：

```sh
PUPA_SANDBOX_RAILWAY_TOKEN=<项目令牌> node scripts/sandbox-smoke.ts --server https://pupa.example.com --destroy
```

- 每项检查打印一行 `PASS` 或 `FAIL`，每个阶段打印用了多少秒。有一项失败时，退出码是 1。
- 环境里有 `PUPA_SANDBOX_RAILWAY_TOKEN` 时，它还列出这次新建的沙箱和它们在 Railway 上的状态，并检查第二次 @ 之前有一台是 `SLEEPING`。用账号令牌时，同时设置 `PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID`。
- `--destroy` 在最后删掉这次新建的沙箱。它需要上面的令牌。
- `--deadline <秒数>` 设总时限，默认 900 秒。程序空闲 120 秒才退出，沙箱再过 1 到 3 分钟才休眠，所以不要设得太短。
- 它不打印令牌。

## 让多台机器协作

在每台电脑上登录同一台 Pupa 服务器，或按[机器接入步骤](#在自己的电脑上运行-agent)为每台电脑签发独立令牌。不要在几台电脑间复制令牌。

1. 在同一份交付中，各自添加自己电脑上的 Agent。核对运行位置和授权范围，再同意交付成员调用它。
2. 请第一台电脑的 Agent 把文件放进 `outbox/`。等文件出现在房间产物中，核对发布人和版本。
3. 请另一台电脑的 Agent 从 `inbox/` 读取这份文件。手动同步的工作区要先拉取。修改后通过 `outbox/` 发布新版，在房间里审阅和采纳。

消息回执丢失时点**原样重试**。服务器用原消息编号去重。改写内容后再发送会产生新消息。

## 使用 macOS 桌面应用

首次打开直接连接 `https://app.pupa-ai.com`。已配置过服务器的用户继续连接原地址。应用不读取 `DATABASE_URL`，登录后自动把本机连接为当前账号的机器。机器程序在后台运行，退出应用后电脑仍保持连接，重启电脑并登录 macOS 后也会自动连上。再次打开应用时沿用同一台机器，不会重复添加。

- 在**数据 → 更改服务地址**中输入服务器的完整来源，例如 `https://pupa.example.com`。取消或按 Esc 保持原地址。不同来源的登录会话和机器令牌相互隔离。远程 HTTP 会暴露密码、Cookie 和机器令牌，请使用 HTTPS。
- 连接失败时，检查网络和服务地址后点**重试**。服务器不可用时无法提交协作内容。保存的地址无效时，先在提示框里更正。
- 看到**需要更新 Pupa 桌面版**时，打开 **Pupa → 检查更新…**，下载新版后重启安装。刷新窗口只会重新加载安装包里的界面。
- 在应用里退出登录，或更改服务地址，会停掉并删除后台的机器程序，这台电脑随即离线。删除应用前请先退出登录。
- 这台 Mac 已经用启动命令连接过同一个服务和账号时，应用沿用那台机器。用启动命令装的机器程序不受退出登录影响，要用 `--uninstall` 停掉。
- 新装或新登录了 Claude Code、Codex 等程序以后，退出并重新打开应用。后台的机器程序随即重新检查这些程序，正在运行的任务不受影响。
- 第一次装好后台的机器程序后，macOS 会问是否允许 Pupa 访问**文稿**文件夹，因为 Agent 的工作区在 `~/Documents/Pupa/workspaces/`。点**允许**以后，这台电脑才会上线。更新应用以后，macOS 可能会再问一次。点了不允许时，在**系统设置 → 隐私与安全性 → 文件与文件夹**里为 Pupa 打开**文稿文件夹**，再重启电脑。
- 机器令牌被撤销后，确认需要恢复本机执行时，点**数据 → 重新连接这台电脑**。

### 启动、打包与发布桌面应用

在代码目录里用 Electron 直接启动桌面应用：

```sh
pnpm app
```

要打包一个可以放进 **应用程序** 文件夹的 `.app`，运行：

```sh
pnpm app:pack
```

产物生成在 `dist/desktop/Pupa.app`，再次打包会覆盖它。默认使用临时签名。把 `PUPA_CODESIGN_IDENTITY` 设为钥匙串里 Developer ID Application 证书的名称，就会改用正式签名。这样打出的包已签名，但没有经过 Apple 公证。

要构建发布到 GitHub Releases 的双架构压缩包和更新清单，先运行 `pnpm build`，再运行：

```sh
node scripts/pack-desktop.ts --release --version v0.2.0
```

产物输出在 `dist/release/` 下，包含 `Pupa-0.2.0-darwin-arm64.zip`、`Pupa-0.2.0-darwin-x64.zip` 和 `pupa-release.json`。

设置了 `PUPA_CODESIGN_IDENTITY` 时，`--release` 还会把两个架构的应用提交给 Apple 公证。Apple 接受后，脚本把公证票据附在应用里，再生成压缩包和 SHA-256。这时还要设置 `PUPA_NOTARY_KEY_FILE`、`PUPA_NOTARY_KEY_ID` 和 `PUPA_NOTARY_ISSUER_ID`，缺少任何一个，脚本会在构建前停止。Apple 拒绝时，脚本输出 Apple 的公证日志并失败，不生成压缩包。

推送 `v*` 标签、在 GitHub 上发布 Release 或手动运行 `.github/workflows/release.yml` 时，GitHub Actions 会自动构建、签名、公证并上传这些文件。

### 配置发布用的签名和公证密钥

GitHub Actions 只发布已签名并公证的应用。缺少下面任何一个仓库密钥，工作流会在构建前失败，并列出缺少的名称。

| 仓库密钥                     | 内容                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| `PUPA_CODESIGN_P12`          | 从**钥匙串访问**导出的 `.p12` 文件的 base64，包含 Developer ID Application 证书和私钥 |
| `PUPA_CODESIGN_P12_PASSWORD` | 导出 `.p12` 时设置的密码                                                              |
| `PUPA_NOTARY_KEY`            | App Store Connect 团队 API 密钥的 `.p8` 文件内容                                      |
| `PUPA_NOTARY_KEY_ID`         | 这个 API 密钥的 Key ID                                                                |
| `PUPA_NOTARY_ISSUER_ID`      | 这个 API 密钥的 Issuer ID                                                             |

不要把 `.p12` 和 `.p8` 文件放进仓库目录。在仓库目录里运行下面的命令，把路径换成你的文件：

```sh
base64 -i ~/keys/developer-id.p12 | gh secret set PUPA_CODESIGN_P12
gh secret set PUPA_CODESIGN_P12_PASSWORD
gh secret set PUPA_NOTARY_KEY < ~/keys/AuthKey.p8
gh secret set PUPA_NOTARY_KEY_ID
gh secret set PUPA_NOTARY_ISSUER_ID
```

没有指定输入的三条命令会提示你粘贴值。不要用 `--body` 传值，否则值会留在 shell 历史里。

出现下面的情况时，需要更新密钥：

- **证书到期前。** 在**钥匙串访问**里查看证书的到期日期。用同一个团队的新证书重新设置 `PUPA_CODESIGN_P12` 和 `PUPA_CODESIGN_P12_PASSWORD`，用户给过的文件夹权限才会保留。已经发布的应用在证书到期后仍能安装和运行，但新版本不能再用旧证书签名。
- **证书被撤销后。** 换新证书并重新发布。用旧证书签名的应用不能再安装。
- **API 密钥被撤销后。** 新建团队 API 密钥，重新设置三个 `PUPA_NOTARY_*` 密钥。

公证还要求 Apple Developer Program 会员资格有效，并且已接受 Apple 的最新协议。

### 自动更新与本机目录

- 打包后的 `Pupa.app` 在启动后和之后每 4 小时会在后台检查 GitHub Releases，默认仓库是 `fjhdream/pupa`，也可以在菜单栏 **Pupa** 里点 **检查更新…**。仓库为私有时，应用依次读取 `PUPA_GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_TOKEN` 或 `gh auth token --hostname github.com` 重试，不把令牌写进日志。
- 检查和下载更新都走 macOS 的系统代理。下载时菜单显示百分比。连接断开，或者 30 秒没有收到数据，应用会重新连接，从断开的地方接着下。连续三次没有进展就停下来，已经下载的部分留在配置目录的 `updates/` 里，下次检查时继续，退出应用也不丢。
- 下载更新包后，应用核对 `pupa-release.json` 里的 SHA-256、`Info.plist` 和 `codesign` 签名，再把新版本放进 `Pupa.app` 所在目录的隐藏暂存目录，不打断正在运行的 Agent。就绪后在 **Pupa** 菜单点 **重启以更新到 v…** 会退出、原子替换 `Pupa.app` 并重新打开。直接退出应用时只完成替换，不重新打开。替换前会停下后台的机器程序，替换后再启动它，没做完的任务会中断。在磁盘镜像、隔离目录或无写权限目录里运行时，应用不做原地替换。
- 连接到服务时，机器令牌保存在 `~/Library/Application Support/Pupa/server-machines/<编码后的服务来源>/<用户 id>.json`，权限为 `0600`，其中目录名是服务来源做 `encodeURIComponent` 的结果，例如 `http%3A%2F%2F127.0.0.1%3A8787`。后台的机器程序从 `~/.pupa/machine-tokens/` 读取同一个令牌，设置和日志在 `~/.pupa/resident/`。服务拒绝令牌时，应用会把文件标为已撤销，不再自动重连。点对话框或 **数据** 菜单里的 **重新连接这台电脑** 才会重新领取令牌并连上。
- 这台电脑上使用远程工作桌的 Agent，工作区存放在 `~/Documents/Pupa/workspaces/` 下。应用的配置目录是 `~/Library/Application Support/Pupa/`，日志在 `~/Library/Application Support/Pupa/logs/pupa.log`，服务地址记在 `~/Library/Application Support/Pupa/data-choice.json`。
- 从 Finder 或 Dock 打开时，应用先读取登录 shell 的环境变量，让 Agent 能找到 `PATH` 上的 `claude`、`codex`、`grok`、`agy`、`node` 和 `pnpm`，但不会把 shell 里的 API 密钥暴露给 Agent 的命令，见[Agent 能碰到什么](agents.md#agent-能碰到什么)。从终端启动时，应用直接使用当前终端的环境。后台的机器程序总是读取登录 shell 的环境变量。
- `PUPA_DATA_DIR`、`PUPA_AGENT_ALLOW_READ`、`PUPA_AGENT_ALLOW_DOMAINS` 和 `PUPA_AGENT_ALLOW_ENV` 同样生效，桌面端将 `PUPA_DATA_DIR` 加入 Agent 禁读目录。这些变量要写在登录 shell 的配置文件里，后台的机器程序才读得到。改动在机器程序下次启动时生效，例如重启电脑，或在应用里退出登录再登录以后。
- 关闭窗口不会退出应用，点 Dock 图标可以重新打开窗口。退出应用后，后台的机器程序和正在运行的任务继续工作。应用在磁盘镜像或隔离目录里运行，或用 `pnpm app` 启动时，不装后台程序，退出应用就会断开这台电脑，并停止正在运行的任务。

## 升级已有部署

1. 等运行中的任务结束，停止所有旧版服务进程，再备份 PostgreSQL 和文件存储。新旧服务不能同时使用升级后的表结构。
2. 启动新版服务。如果提示数据库中存在当前代码不认识的迁移，停止升级并使用包含该迁移的服务版本。不要改写迁移记录。迁移 018 会撤销曾依赖网络节点身份或等待首次绑定的机器令牌，保留机器记录和历史交付。普通令牌继续有效。自行配置的旧网络代理需要由管理员单独停用。
3. 刷新浏览器，或更新桌面应用。Web 契约最低版本为 5，Machine 契约保持 2.x。受影响的桌面用户可重新连接本机。独立机器请在**我的机器**中重新添加并使用新令牌，再为交付添加新机器上的 Agent。

旧电脑上的数据库和文件不会自动迁移、删除或上传。请单独备份并保留原件。不要将旧数据目录选作 Agent 的挂载目录或工作区。

## 让其他电脑访问

Pupa 服务本身只提供 HTTP。在普通 HTTP 下，密码、登录 cookie 和机器令牌都以明文传输，同一个网络里的人可以看到并冒用它们。只应在完全信任的网络里使用普通 HTTP。

在其他网络环境里，先在服务前面部署反向代理提供 HTTPS。机器程序连接到非本机的 `http://` 地址时，会在日志里记一条 `machine.unencrypted_server` 警告。

1. 把 `PUPA_HOST` 设为 `0.0.0.0`，让服务监听所有网卡。如果反向代理和 Pupa 在同一台机器上，`PUPA_HOST` 可以保持 `127.0.0.1`，只允许流量经过反向代理进入。
2. 把 `PUPA_PUBLIC_URL` 设为别人访问 Pupa 使用的地址。使用反向代理提供 TLS 时，填写 `https://` 开头的地址，登录 cookie 会自动带上 `Secure` 标记。不设 `PUPA_PUBLIC_URL` 时，其他电脑访问会收到 403。
3. 启动服务：

   ```sh
   DATABASE_URL=postgres://pupa:pupa@127.0.0.1:5432/pupa PUPA_HOST=0.0.0.0 PUPA_PUBLIC_URL=http://192.168.1.20:8787 pnpm start
   ```

4. 你自己也用 `PUPA_PUBLIC_URL` 对应的地址打开 Pupa。邀请链接和机器启动命令会直接取你浏览器里的地址。如果你用 `127.0.0.1` 打开，复制出去的链接在别人电脑上打不开。
5. 打开页面后点 **创建团队** 注册第一个团队，见[创建团队与注册](#创建团队与注册)。

完整的环境变量说明见[配置](reference.md#配置)。

## 用 pupa-ctl 调试

`pnpm ctl <命令>` 用于逐条命令地操作和调试运行中的 Pupa。第一条命令会启动一个会话，包含一个受管的开发服务和一个无头 Chrome，并以自动创建的团队所有者 Operator 登录，邮箱是 `operator@example.com`。之后的命令都作用在同一个页面上。

```sh
pnpm ctl new-delivery --title "试一下"
pnpm ctl add-agent --model haiku
pnpm ctl send @claude 看一下当前工作区 --wait
pnpm ctl console --errors
pnpm ctl cleanup
```

常用调试选项如下：

- `pnpm ctl help` 列出全部子命令。
- 新会话默认使用脚本化 Agent，不消耗模型额度。启动会话时加 `--live` 改用真实的 Claude Code。
- 加 `--url <地址>` 附加到已经在运行的 Pupa。附加会话不自动创建账号，初始处于未登录状态。
- 加 `--headed` 显示浏览器窗口。
- `pnpm ctl info` 显示当前会话连着什么目标、以谁的身份登录。`pnpm ctl cleanup` 结束会话。

一个会话对应一个人。要同时模拟第二个人，用 `--session` 启动第二个会话并附加到第一个会话的页面地址。页面地址见 `pnpm ctl info` 输出里的 `app` 一行：

```sh
pnpm ctl invite ben@example.com
pnpm ctl --session ben --url <界面地址> join <邀请链接>
pnpm ctl --session ben send @claude 你好
```

会话会记住启动时的目标，后续命令不重复传 `--url` 也会继续作用在同一个会话上。
