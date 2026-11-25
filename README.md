# Pupa

Pupa 把每个交付做成一个群。人和 agent 在同一条消息流里说话、派活、汇报。几个人登录同一个 Pupa 服务，各自只看到自己加入的交付，在同一个交付里实时协作。Agent 可以在服务器上运行，也可以在某个成员自己的电脑上运行。

## 运行

你需要 Node 24 或更高版本和 pnpm。服务器上的 Agent 还需要服务器上已登录的 Claude Code。

```sh
pnpm install
docker compose up -d
DATABASE_URL=postgres://pupa:pupa@127.0.0.1:5432/pupa pnpm start
```

Pupa 把账号、会话、交付、事件、邀请和机器记在 PostgreSQL 里。`DATABASE_URL` 必须是 `postgres://` 或 `postgresql://`。上面的 `docker compose up -d` 在本机起一个 Postgres，账号和库名都是 `pupa`。工作目录不进数据库，仍然在磁盘上。

`pnpm start` 先构建界面，再启动服务。打开 <http://127.0.0.1:8787>。

开发时用 `pnpm dev`，同样要带上 `DATABASE_URL`。它同时启动服务和 Vite，界面在 <http://localhost:5173>，改代码后自动刷新。`pnpm test` 会自己启动一个临时的 Postgres，不用先准备数据库，也不读你的 `DATABASE_URL`。

## 桌面应用

Pupa 也是一个 macOS 应用。窗口里是同一套网页界面，服务在应用自己的进程里运行，只有这台电脑能访问。

```sh
pnpm app
```

`pnpm app` 先构建界面，再用 Electron 打开窗口。

要得到一个能放进「应用程序」文件夹的 `.app`，运行：

```sh
pnpm app:pack
```

产物是 `dist/desktop/Pupa.app`，再次打包会替换它。它只做了临时签名（ad-hoc），供这台 Mac 使用，没有公证，不适合分发。

- 第一次打开时，窗口里显示「创建管理员账号」，和浏览器里一样，见[第一次打开](#第一次打开)。应用只服务这台电脑，所以不用填设置码。退出登录后，窗口里显示「登录 Pupa」。
- 应用只监听 `127.0.0.1`。它不读 `PORT`、`PUPA_HOST` 和 `PUPA_PUBLIC_URL`，每次启动自己选一个空闲端口。地址写在日志的 `server.listening` 一行里。它要读 `DATABASE_URL`，从 Finder 打开时把这个变量写在登录 shell 的配置文件里。
- 邀请链接和机器的启动命令里带着应用当前的地址。所以它们只在这台电脑上能用，应用重启换了端口后，链接里的地址就打不开了。要和别人一起用 Pupa，用 `pnpm start`，见[让其他电脑访问](#让其他电脑访问)。
- 数据在 `~/Library/Application Support/Pupa/data/`，日志在 `~/Library/Application Support/Pupa/logs/pupa.log`。
- 从 Finder 或 Dock 打开时，应用先读取登录 shell 的环境变量，所以 agent 能找到你在 shell 里配置的 `node`、`pnpm` 等命令。shell 导出的其他变量，例如 API 密钥，agent 的 shell 命令读不到，见[Agent 能碰到什么](#agent-能碰到什么)。从终端启动时，应用直接用终端的环境。
- `PUPA_DATA_DIR`、`DATABASE_URL`、`PUPA_AGENT_ALLOW_READ`、`PUPA_AGENT_ALLOW_DOMAINS` 和 `PUPA_AGENT_ALLOW_ENV` 同样生效。`PUPA_DATA_DIR` 要写绝对路径。从 Finder 打开时，这些变量要写在登录 shell 的配置文件里。数据目录里不再放数据库，只放自动创建的工作目录。
- 关闭窗口不会退出应用，正在跑的 agent 继续运行。点 Dock 图标重新打开窗口。退出应用会停止服务和正在跑的运行。
- 应用和 `pnpm start` 用同一个 `DATABASE_URL` 时，账号和交付是同一份。同一时间只能有一个进程连着这份数据库。工作目录要看 `PUPA_DATA_DIR`；要共用工作目录时，把两边设成同一个目录。

## 第一次打开

新服务还没有账号，所以第一次打开时显示「创建管理员账号」。填邮箱、名字和密码，密码要有 8 到 200 个字符，然后点「创建并进入」。这个账号就是服务的管理员。

`PUPA_HOST` 不是本机地址，或者设置了 `PUPA_PUBLIC_URL` 时，其他电脑能访问服务，这一页还要填「设置码」。服务启动时把设置码写进日志里 `server.setup_code` 那一行。用 `pnpm start` 时，日志就在终端里：

```text
{"at":"…","level":"info","event":"server.setup_code","code":"ABCD-EFGH-JKLM","hint":"…"}
```

管理员创建好之前，服务每次启动都换一个新的设置码，所以要用最近一次启动时的那个。有了设置码，比你先打开页面的人也不能抢先成为管理员。

之后服务不再显示这个页面，也不开放注册。其他人只能通过邀请链接加入。

## 登录

没有登录时，Pupa 显示「登录 Pupa」。填邮箱和密码，点「登录」。登录 30 天内有效。

密码输错不会锁住账号，而是让下一次核对变慢。同一个邮箱在 10 分钟内输错 5 次后，下一次核对先等 1 秒。之后每再错一次，等待时间翻倍，最多 8 秒。核对超过 1 秒时，表单显示「Pupa 正在核对密码」。输对一次后，等待清零。

侧栏底部的「当前账号」显示你以谁的身份登录。点「退出登录」退出。

## 修改和重置密码

每个人都能改自己的密码。在「当前账号」里点「修改密码」，填当前密码和新密码，新密码要有 8 到 200 个字符。改好后，你在其他浏览器和设备上的登录都会退出，这里仍然登录着。

管理员的「当前账号」里多一个「用户」，列出服务上的全部账号。要给忘了密码的人重置：

1. 点「用户」，在那个人一行点「重置密码」。
2. 点「确认重置」。那个人的旧密码立即失效，TA 在所有设备上的登录都会退出。
3. 复制对话框里的临时密码。它只显示这一次，点「我已记下」后就看不到了。
4. 自己把临时密码交给对方。Pupa 不发邮件。

临时密码和普通密码一样，可以一直用。请对方登录后在「修改密码」里换掉它。管理员不能在「用户」里重置自己的密码。

重置密码和修改密码本身都不撤销这个账号名下的机器。账号可能被别人用过时，管理员先重置密码，再在「用户」里那个人一行点「撤销机器」，然后点「确认撤销」。顺序不能反：还登录着的人可以马上再添加一台机器。这个账号名下所有机器的令牌立即失效，正在运行的机器程序会退出，对话框说明撤销了几台。放在这些机器上的 Agent 还留在交付里，但 @ 它们时运行会失败，运行卡片上写着机器没有连接。对方要重新添加机器，再添加一个放在新机器上的 Agent。管理员自己的机器在「我的机器」里撤销。

## 邀请别人

1. 打开交付，点「邀请成员」。看不到这个按钮时，说明你现在不能邀请，见[谁能做什么](#谁能做什么)。
2. 填对方的邮箱，点「生成邀请链接」。
3. 复制「邀请链接」，自己发给对方。Pupa 不发邮件。

邀请链接 7 天内有效，只能用一次，而且只能由这个邮箱使用。对方打开链接后，按页面提示加入：

- 这个邮箱还没有账号时，填名字和密码，点「创建账号并加入」。
- 这个邮箱已经有账号时，填密码，点「登录并加入」。
- 已经用这个邮箱登录时，点「加入交付」。
- 登录的是另一个邮箱时，先退出登录，再用被邀请的邮箱登录或创建账号。

用过或过期的链接只显示「邀请已经用过了」或「邀请已过期」，不显示交付名称、邀请人和邮箱。

加入后，交付出现在对方的交付列表里。房间顶部的「成员（N）」列出交付里的人和 Agent，以及每个 Agent 在哪里运行。

## 谁能做什么

每个人只看到自己加入的交付，管理员也一样。任何登录的人都能新建交付，新建的人是这个交付的所有者。通过邀请加入的人是成员。

| 在一个交付里                               | 所有者       | 成员         |
| ------------------------------------------ | ------------ | ------------ |
| 看全部消息、发消息、@ Agent 派活、停止运行 | 能           | 能           |
| 邀请别人，交付里没有服务器上的 Agent 时    | 能           | 不能         |
| 邀请别人，交付里有服务器上的 Agent 时      | 只有管理员能 | 只有管理员能 |
| 添加在服务器上运行的 Agent                 | 只有管理员能 | 只有管理员能 |
| 添加在自己机器上运行的 Agent               | 能           | 能           |

- 服务器上的 Agent 在服务器上运行命令，交付里的每个人都能 @ 它。所以交付里有它时，只有管理员能邀请新成员。管理员添加服务器上的 Agent 时，非管理员发出、还没用掉的邀请链接立即失效。所有者在「成员」面板里能看到这个原因。
- 添加在机器上运行的 Agent 时，要先勾选同意框，同意交付里的所有人让它在这台机器上运行命令，否则不能添加。交付里的每个人，包括以后加入的人，都能 @ 它在那台电脑上运行命令，花的是机器主人在所选程序上的额度：Claude Code 用 Claude 的额度，Codex 用 Codex 的额度，Cursor 用 Cursor 的额度。
- 管理员是服务的第一个账号。只有管理员新建交付时能填「工作目录」，也就是服务器上的一个目录。也只有管理员看得到交付的工作目录路径。其他人新建的交付，工作目录是数据目录下自动新建的目录。

## 用法

1. 点「新建交付」，填标题。管理员可以在「工作目录」里填项目在服务器上的绝对路径。留空时 Pupa 在数据目录下新建一个目录，装了 git 时它一开始就是一个空的 git 仓库。
2. 在交付里点「添加 Agent」，选程序、模型和运行位置。
3. 在输入框里写 `@claude` 加上要做的事，按 Enter 发送。
4. 消息下方出现运行卡片，实时显示 agent 调用的工具和它的说明。完成后，agent 的回复作为一条普通消息出现在群里。
5. 运行中可以点「停止」。

## Agent 在哪里运行

添加 Agent 时先选程序，再选这个程序能用的模型，最后选「运行位置」。运行位置决定它在哪台电脑上工作，用谁的登录。

- Claude Code 可以选「服务器」或你的一台机器。选「服务器」时，它用服务器上登录的 Claude Code，在交付的工作目录里工作。只有管理员能选「服务器」，而且他得是这个交付里的人。
- Codex 和 Cursor 只能选你的一台机器，不能放在服务器上。它们用那台电脑上已经登录的 Codex CLI 或 Cursor CLI（命令是 `agent`）。
- 选你的一台机器时，Agent 在启动机器程序时指定的目录里工作。每个人只能选自己添加的机器，还要勾选上面说的同意框。

### 在自己的电脑上运行 Agent

那台电脑需要 Node 24 或更高版本、pnpm 和 Pupa 的代码。要跑哪种程序，就在那台电脑上先装好并登录：Claude Code、Codex CLI（命令 `codex`），或 Cursor CLI（命令 `agent`）。三个可以都装，机器程序会按 Agent 的程序分别调用。

1. 在 Pupa 里点侧栏的「我的机器」，填机器名称，点「添加机器」。
2. 对话框显示「启动命令」和「令牌」。令牌只显示这一次，关掉对话框前先复制好。
3. 在那台电脑上进入 Pupa 的代码目录，运行 `pnpm install`，再运行启动命令。把 `<你的项目目录>` 换成 Agent 要工作的目录的绝对路径：

   ```sh
   pnpm machine --server <Pupa 的地址> --dir <你的项目目录>
   ```

4. 程序显示 `Machine token (input hidden):` 时，粘贴令牌，按回车。屏幕上不显示你粘贴的内容。
5. 连上后，「我的机器」里这台机器显示「在线」。添加 Agent 时，它出现在「运行位置」里。

启动命令里没有令牌，因为命令行参数会留在 shell 历史里，也会出现在进程列表里。不在终端里运行时，程序从标准输入读第一行作为令牌，例如 `pnpm machine --server <Pupa 的地址> --dir <你的项目目录> < token.txt`。程序也接受 `PUPA_MACHINE_TOKEN` 环境变量。它不接受 `--token` 参数：带着这个参数启动时，程序报 `machine.token_on_command_line` 并退出。

`--dir` 的相对路径从 Pupa 的代码目录算起，不是从你所在的目录算起。也可以用环境变量 `PUPA_SERVER` 和 `PUPA_MACHINE_DIR` 代替 `--server` 和 `--dir`。

`--server` 要写 Pupa 的最终地址。机器程序不跟随重定向。地址被重定向时，例如反向代理把 `http://` 转到 `https://`，程序连不上，日志里的 `machine.connect_failed` 写着 `unexpected redirect`。

机器程序要一直开着。连接断开后，它会自己重连。机器离线时，@ 它上面的 Agent 会让这次运行失败，运行卡片上写着机器没有连接。重新启动机器程序后再 @ 一次即可。

一个令牌同一时间只有一个机器程序在线。用同一个令牌再启动一个程序时，新的程序接管连接，旧的程序退出，并说明另一个程序用这个令牌连上了。旧程序上正在跑的运行会失败，运行卡片上写着机器在运行结束前断开了连接。

在「我的机器」里撤销一台机器后，它的令牌立即失效，正在运行的机器程序会退出。撤销时还没送到这台机器的任务不再送出。管理员也能在「用户」里一次撤销某个人的所有机器，见[修改和重置密码](#修改和重置密码)。

## Agent 怎么运行

- Claude Code 是一次 Claude Agent SDK 会话，使用它所在电脑上的 Claude Code 登录。Codex 是一次 `codex exec`，Cursor 是一次 `agent --print`。后两个只用在成员自己的电脑上，用那台电脑上已经登录的账号，服务器不会替它们执行。
- 机器上如果找不到对应的命令，这次运行失败，运行卡片会写明缺的是 Codex 还是 Cursor。
- Agent 的当前目录是它的工作目录。服务器上的 Agent 在交付的工作目录里，机器上的 Agent 在 `--dir` 指定的目录里。Pupa 只把该目录根上的 `CLAUDE.md` 交给 Claude Code，最多读 64 KB，不读链接。这份说明是工作目录里的普通文件，能让 Agent 写文件的人都能改它，改了以后影响这个目录里之后每一次 Claude Code 运行。同一台机器上的 Agent 共用一个目录。Claude Code 不加载 `.claude/` 里的项目设置，所以那里的钩子、权限规则、技能和子代理都不生效。
- Claude Code 以 `auto` 权限模式运行。它的 shell 命令都在沙箱里运行，不需要批准。群里没有审批入口，所以需要人工批准的操作一律被拒绝。Codex 和 Cursor 同样不会停下来等人批准。有步骤被拒绝或失败时，运行卡片上会标出「N 步失败」。
- 每次运行都是新会话。Agent 靠运行开始时群里最近 40 条消息和工作目录里的文件了解上下文。
- 同一个 agent 的任务按顺序执行。不同 agent 的任务同时执行，但一台机器同时最多跑 8 个任务，多出来的直接失败，运行卡片上写着这台机器已经在跑 8 个任务。服务不停地发来任务、已有 32 个这样的失败还没交回时，机器程序断开重连，不再交这些失败，对应的运行标记为机器在运行结束前断开了连接。
- 一次运行最多记录 2000 步。之后只再加一条说明，其余步骤不显示，运行照常结束。
- 机器上的 Agent 的回复按 JSON 编码后超过 128 kB 时，机器程序把它截断，并在末尾加一行说明。服务明确拒收机器交回的结果时，这次运行失败，卡片上写着被拒收和 HTTP 状态码。反向代理替 Pupa 答 404 时也算拒收。这个失败交不回去，或者结果重试几次仍然交不回去时，机器程序断开重连，运行标记为机器在运行结束前断开了连接。
- 只有人发的消息能触发运行。Agent 的回复里即使提到另一个 agent，也不会触发运行。写在行内代码或代码块里的 `@handle` 也不会触发运行。
- 服务重启时，没跑完的运行被标记为失败。机器在运行中途断开时也一样。重新 @ 一次即可重试。

## Agent 能碰到什么

Claude Code 在服务器上和机器上用同一套限制。它的 shell 命令在 Claude Code 的沙箱里运行。它的文件工具由 Pupa 的一个钩子在每次调用前检查路径。服务器上还多挡一个数据目录。下面这一节说的是 Claude Code。Codex 和 Cursor 的差别写在这一节最后。

- 文件工具（Read、Edit、Write、NotebookEdit、Glob、Grep）只能用工作目录里的路径。钩子先解析链接，再看真实路径在不在工作目录里。路径不能以 `~` 开头，路径和 Glob 的匹配模式里都不能有 `..` 这一段。
- 文件工具不能改 `.git/`、`.claude/`、`.vscode/`、`.idea/` 里的文件，也不能改 `.gitconfig`、`.gitmodules`、`.mcp.json`、`.ripgreprc`、`.bashrc`、`.bash_profile`、`.zshrc`、`.zprofile` 和 `.profile`。名字是这些、实际指向别的文件的链接也不能改。别的程序会在沙箱外运行这些文件。
- shell 命令能写的是工作目录、Pupa 给这个工作目录的临时目录，以及 Claude Code 自己的临时目录。往主目录和其他交付的工作目录里写会被沙箱挡住。git 和 npm 的用户设置，以及 npm、pnpm、Yarn 和 pip 的缓存，都放在这个临时目录里，不用你主目录里的配置。仓库没有设置署名时，Agent 的 git 提交署名是 `Pupa Agent <agent@pupa.invalid>`。
- shell 命令读不到运行服务或机器程序的用户的主目录。例外是工作目录本身、主目录里已经装好的工具（`~/.nvm`、`~/.volta`、`~/.bun`、`~/.deno`、`~/.cargo`、`~/.rustup`、`~/.local`、`~/.pyenv`、`~/.rbenv`、`~/.asdf`、`~/Library/pnpm`），以及你允许读的路径。
- 在服务器上，shell 命令也读不到数据目录，所以读不到其他交付自动新建的工作目录。数据库不在数据目录里。`DATABASE_URL` 和别的环境变量一样，shell 命令默认读不到，除非用 `PUPA_AGENT_ALLOW_ENV` 放行。
- shell 命令只能连软件包仓库和 GitHub 的一组域名，完整列表是 `src/server/runners/confine.ts` 里的 `agentDomains`。
- 会话只有固定的一组工具：Bash、Read、Edit、Write、NotebookEdit、Glob、Grep、Task、WebSearch 和 Skill。它不加载 MCP 服务器，也不用 claude.ai 的连接器。
- Claude Code 的进程继承服务进程或机器程序的环境变量，但不继承 `http_proxy`、`https_proxy`、`all_proxy` 及其大写形式，也不继承 `PUPA_` 开头的变量。
- shell 命令只读得到其中用来找工具的那些变量，例如 `PATH`、`HOME`、`LANG`、`NVM_DIR`，完整列表是 `src/server/runners/confine.ts` 里的 `commandVariables`。其他变量在沙箱里被去掉，所以你 shell 里导出的 API 密钥和令牌，命令读不到，`env` 也列不出来。

要让 Agent 多读一些路径、多连一些域名或多读几个环境变量，在服务器上设环境变量，在机器上加参数：

| 服务器和桌面应用           | 机器程序                | 含义                                                                     |
| -------------------------- | ----------------------- | ------------------------------------------------------------------------ |
| `PUPA_AGENT_ALLOW_READ`    | `--allow-read <路径>`   | shell 命令还能读的路径。写绝对路径，或以 `~/` 开头。                     |
| `PUPA_AGENT_ALLOW_DOMAINS` | `--allow-domain <域名>` | shell 命令还能连的域名，例如 `registry.example.com` 或 `*.example.com`。 |
| `PUPA_AGENT_ALLOW_ENV`     | `--allow-env <变量名>`  | shell 命令还能读的环境变量的名字，例如 `NODE_OPTIONS`。                  |

环境变量里的多个值用逗号分隔。机器程序的参数可以重复写。`--allow-read`、`--allow-domain` 和 `--allow-env` 只作用于 Claude Code。

Codex 用 `codex exec --sandbox workspace-write --ask-for-approval never`，工作目录是 `--dir`。它不读取用户的 `config.toml` 和 execpolicy 规则，所以用户配置里放宽的可写目录不会带进来。需要批准才能跑的命令不会停下来问人，而是被拒绝。它没有 Claude Code 那套按路径拦截文件工具的钩子，也没有同一份域名白名单。沙箱挡住工作目录以外的写入；读工作目录以外的文件，以及联网，比 Claude Code 宽。这次运行不把会话写进 Codex 的历史。

Cursor 用 `agent --print --output-format stream-json --sandbox enabled`，工作目录是 `--dir`，不传 `--force`。打印模式下，工作目录以外的写入和需要批准的操作会被拒绝；shell 命令只在沙箱或允许列表里能跑。Pupa 加不上 Claude Code 那种调用前的路径钩子。如果这台电脑上的 Cursor 配置把批准模式设成不受限制，CLI 会把它当成 `--force`，那一次限制就和 Claude Code 不一样。Cursor 的沙箱也不按 Claude Code 的域名表限制联网。

```sh
PUPA_AGENT_ALLOW_READ=/opt/datasets,~/shared PUPA_AGENT_ALLOW_DOMAINS=registry.example.com PUPA_AGENT_ALLOW_ENV=NODE_OPTIONS pnpm start
pnpm machine --server <Pupa 的地址> --dir <你的项目目录> --allow-read /opt/datasets --allow-domain registry.example.com --allow-env NODE_OPTIONS
```

沙箱启动不了时，这次运行失败，运行卡片说明原因。Agent 不会在沙箱外运行。运行它的电脑是 Linux 时，要先装好 bubblewrap。

## 配置

| 环境变量                   | 默认值      | 含义                                                                                    |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------- |
| `PORT`                     | `8787`      | 服务端口。                                                                              |
| `DATABASE_URL`             | 无          | PostgreSQL 地址，例如 `postgres://pupa:pupa@127.0.0.1:5432/pupa`。必须设置。            |
| `PUPA_DATA_DIR`            | `./data`    | 数据目录。自动创建的工作目录在 `workspaces/` 下，不进数据库。                           |
| `PUPA_HOST`                | `127.0.0.1` | 服务监听的地址。默认只有本机能访问。                                                    |
| `PUPA_PUBLIC_URL`          | 无          | 别人打开 Pupa 用的地址，例如 `http://192.168.1.20:8787` 或 `https://pupa.example.com`。 |
| `PUPA_AGENT_ALLOW_READ`    | 无          | Agent 的 shell 命令还能读的路径，见[Agent 能碰到什么](#agent-能碰到什么)。              |
| `PUPA_AGENT_ALLOW_DOMAINS` | 无          | Agent 的 shell 命令还能连的域名，见[Agent 能碰到什么](#agent-能碰到什么)。              |
| `PUPA_AGENT_ALLOW_ENV`     | 无          | Agent 的 shell 命令还能读的环境变量的名字，见[Agent 能碰到什么](#agent-能碰到什么)。    |

### 让其他电脑访问

服务只提供 HTTP。用普通 HTTP 时，密码、登录 cookie 和机器令牌都以明文在网络上传输，同一个网络里的人能看到并冒用它们。只在你完全信任的网络里用普通 HTTP。其他情况下，在服务前面放一个反向代理，由它提供 HTTPS。机器程序连到别的电脑上的 `http://` 地址时，会在日志里写一条 `machine.unencrypted_server` 警告。

1. 把 `PUPA_HOST` 设成 `0.0.0.0`，让服务监听所有网卡。
2. 把 `PUPA_PUBLIC_URL` 设成别人打开 Pupa 用的地址。服务只回答发给本机地址或这个地址的主机名的请求，并拒绝其他网站发来的请求。没设 `PUPA_PUBLIC_URL` 时，别的电脑访问会得到 403。
3. 你自己也用这个地址打开 Pupa。邀请链接和机器的启动命令用的是你浏览器里的地址。你用 `127.0.0.1` 打开时，别人拿到的链接打不开。
4. 第一次打开时，从服务的日志里复制设置码，见[第一次打开](#第一次打开)。

```sh
PUPA_HOST=0.0.0.0 PUPA_PUBLIC_URL=http://192.168.1.20:8787 pnpm start
```

用 HTTPS 时，由反向代理提供 TLS，并把 `PUPA_PUBLIC_URL` 设成 `https://` 开头的地址。这时登录 cookie 带 `Secure` 标记，只通过 HTTPS 发送。反向代理和 Pupa 在同一台电脑上时，`PUPA_HOST` 可以保持 `127.0.0.1`，这样别人只能经过反向代理访问 Pupa。

## 限制

- 不能把人或 Agent 移出交付，不能删除账号或交付，也不能转让所有者。管理员只有第一个账号一个，不能再添加。
- Pupa 不发邮件，也没有自助找回密码。邀请链接和临时密码都要你自己交给对方。忘了密码的人要请管理员重置。管理员自己忘了密码时，没有办法重置。
- 有人一直在猜某个邮箱的密码时，这个邮箱的主人登录也要排队。同一个邮箱最多有 16 次核对在排队，每次最多等 8 秒，所以排到最后一个时最坏要等两分钟左右，再加上核对密码本身的时间。队满时新的请求直接被拒绝，要稍后再试。攻击不停时，主人多半会被拒绝。Pupa 不按来源地址限流。
- 文件工具的路径检查和工具的实际读写是先后两步。如果在两步之间，路径被换成了指向工作目录外的链接，钩子发现不了。shell 命令不受这个影响，它们始终在沙箱里。
- shell 命令读得到主目录和数据目录以外的地方，例如 `/etc`，以及管理员放在这些地方的其他交付的工作目录。
- 数据目录放在某个交付的工作目录里面时，这个交付的 Agent 能读到它，包括其他交付自动新建的工作目录。默认的 `./data` 在 Pupa 的代码目录里，所以不要把 Pupa 的代码目录当作交付的工作目录。
- 你用 `PUPA_AGENT_ALLOW_ENV` 或 `--allow-env` 放行的环境变量，能 @ 这个 Agent 的人都能让它读出来。工作目录里的文件也一样，包括里面的 `.env`。不要放行存着密钥的变量。
- Agent 不走你设的网络代理。运行它的电脑要能直接连上 Claude 的服务。
- Agent 能改项目里的代码和脚本。之后有人运行这些代码时，代码以那个人的权限运行，不在沙箱里。
- @ 一个 Agent 会花它所在电脑上对应程序的额度。服务器上的 Agent 只有 Claude Code，花服务器的 Claude 额度。机器上的 Agent 花机器主人的 Claude、Codex 或 Cursor 额度，看添加时选的程序。交付里的任何人都能 @ 交付里的任何 Agent，包括别人机器上的 Agent。
- 在 Linux 上，沙箱启动不了时让运行失败的这段处理还没有从头到尾实际跑过。
- 同一次登录最多同时打开 16 个实时连接，同一个账号的所有登录加起来最多 64 个，整个服务最多 2000 个。超出时页面过一会儿自动重连。机器程序的连接不算在里面，一个账号能添加的机器数量也没有上限。
- 打开一个交付时，服务一次读出它的全部历史。历史很长的交付打开得慢，也占服务的内存。服务器上的 Agent 的单个步骤没有大小上限。机器上的 Agent 每次交回的一批步骤不能超过 256 kB，超过的整批被丢弃。
- 服务只提供 HTTP。HTTPS 要靠服务前面的反向代理。
- 这一版不会把已有的 SQLite 数据搬进 PostgreSQL。第一次用一份数据库时，它是空的，服务会自己建表。
- 房间、运行调度和机器连接都在进程内存里。服务启动后对这份数据库加一把 PostgreSQL advisory lock，直到进程退出。第二个进程会报 `server.database_in_use` 并退出，桌面应用会弹窗说明。这一版没有多进程之间的消息同步。

## 检查

| 命令                   | 作用                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`           | 类型检查、Biome、单元测试。                                                                                                                       |
| `pnpm e2e`             | 在无头 Chrome 和桌面应用的窗口里用脚本化的 agent 驱动界面。                                                                                       |
| `pnpm smoke`           | 通过 HTTP 让真实的 Claude Code 跑两次任务，一次在服务器上，一次由机器程序运行。消耗少量额度。                                                     |
| `pnpm isolation-check` | 让真实的 Claude Code 试着越过沙箱和钩子，检查越界的读、写、联网和读环境变量都被拦住，工作目录里的钩子不会运行，允许的操作照常能做。消耗少量额度。 |
| `pnpm e2e:live`        | 在浏览器里让真实的 Claude Code 跑一次验收流程。消耗少量额度。                                                                                     |

## 调试

`pnpm ctl <命令>` 逐条命令地导航和调试一个运行中的 Pupa。第一条命令会启动一个会话：一个受管的开发服务，加一个无头 Chrome。页面一开始就以会话创建的管理员 Operator（`operator@example.com`）登录。之后每条命令都作用在同一个页面上。

```sh
pnpm ctl new-delivery --title "试一下"
pnpm ctl add-agent --model haiku
pnpm ctl send @claude 看一下工作目录 --wait
pnpm ctl console --errors
pnpm ctl cleanup
```

`pnpm ctl help` 列出全部命令。新会话默认用脚本化的 agent，不花额度。启动会话时加 `--live` 用真实的 Claude Code，加 `--url` 附加到一个已经在跑的 Pupa，加 `--headed` 显示浏览器窗口。附加的会话不创建账号，一开始是未登录状态。

一个会话就是一个人。要同时扮演第二个人，用 `--session` 起第二个会话，附加到第一个会话的界面上。界面地址是 `pnpm ctl info` 里 `app` 那一行。

```sh
pnpm ctl invite ben@example.com
pnpm ctl --session ben --url <界面地址> join <邀请链接>
pnpm ctl --session ben send @claude 你好
```

会话会保持它启动时的目标。之后的命令即使不带这些参数，也作用在同一个会话上。`pnpm ctl info` 显示当前会话连的是什么、以谁的身份登录，`pnpm ctl cleanup` 结束它。

## 代码结构

- `src/shared/` 是服务端和浏览器共用的契约。`events.ts` 定义时间线事件，`room.ts` 的 `reduceRoom` 把事件折叠成房间状态。
- `src/server/` 是服务端。每个交付有一条只追加的时间线，存在 PostgreSQL 里。`decisions.ts` 是决定「发生什么事件」以及谁能做什么的纯函数，`runs.ts` 管理 agent 运行的生命周期，`runners/claude-code.ts` 对接 Claude Code，`runners/codex.ts` 和 `runners/cursor.ts` 对接机器上的 Codex CLI 和 Cursor CLI，`runners/confine.ts` 定义 Claude Code 的沙箱和文件工具的路径检查。`start.ts` 的 `startServer` 是服务、桌面应用和测试共用的启动入口。
- `src/machine/` 是在成员电脑上运行 Agent 的机器程序。
- `src/web/` 是 React 界面。房间状态全部来自事件流。
- `src/desktop/` 是 macOS 应用。它在 Electron 主进程里启动同一个服务，用一个窗口显示同一套界面。`scripts/pack-desktop.ts` 把它打包成 `Pupa.app`。
- `e2e/` 是浏览器测试。
- `scripts/pupa-ctl.ts` 和 `scripts/pupa-ctl/` 是调试用的命令行。
- `.claude/skills/verify-pupa/` 是给 agent 用的验证技能。它启动一个隔离的实例，在无头 Chrome 里像用户一样操作，并把截图和时间线留作证据。
