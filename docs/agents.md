# Agent 怎么工作

本文说明 Agent 在哪里运行、连上时怎么确认程序可用、一次运行怎么执行，以及它能碰到哪些路径、域名和环境变量。

操作步骤见[在自己的电脑上运行 Agent](how-to.md#在自己的电脑上运行-agent)。入门教程见[README](../README.md)。权限表见[谁能做什么](reference.md#谁能做什么)。

## Agent 在哪里运行

添加 Agent 时先选程序，再选这个程序能用的模型，最后选「运行位置」。运行位置决定它在哪台电脑上工作，用谁的登录。

- Claude Code 可以选「服务器」或你的一台机器。选「服务器」时，它用服务器 PATH 上的 `claude` 和服务器上的登录，在它自己隔离的 Pupa 远程工作桌里工作。当部署启用了服务器 Agent（`PUPA_SERVER_AGENTS=all`，单进程 `PUPA_ROLE=all` 默认启用，纯网关 `PUPA_ROLE=control` 默认关闭）或交付所在团队已有服务器 Agent 权限时，团队的所有者和管理员可以选「服务器」。选的人都要是这个交付里的人。
- 服务器配置了云端沙箱时，Claude Code 还可以选「云端沙箱」。团队的所有者和管理员能选它，成员看不到这一项。它在一台只属于这个 Agent 的 Railway 沙箱里工作，用服务器配置的模型密钥，工作区固定是 Pupa 远程工作桌，不用勾选同意框。见[云端沙箱里的 Agent](#云端沙箱里的-agent)。
- Codex、Grok CLI 和 Antigravity CLI 只能选你的一台机器，不能放在服务器上。它们用那台电脑 PATH 上已经登录的 `codex`、`grok` 和 `agy`。
- 选你的一台机器时，Agent 在自己独立的工作区里工作，默认是 Pupa 远程工作桌，也可以选这台机器启动时通过 `--mount` 授权的本机挂载目录。每个人只能选自己添加的机器。这台机器要连着，而且所选程序要显示「可以正常使用」，见[连接门禁](#连接门禁)。添加时还要勾选同意框。同意框表示交付里的所有人可以让它在这台机器上运行命令。

## 连接门禁

机器程序连上后，立刻在那台电脑上检查 Claude Code、Codex、Grok CLI 和 Antigravity CLI。检查用的就是之后会执行的命令，都从 PATH 解析。换掉 PATH 上的 `claude`、`codex`、`grok` 或 `agy`，下一次检查和下一次运行都会换成新的程序。

| 程序            | 有没有安装         | 登没登录             |
| --------------- | ------------------ | -------------------- |
| Claude Code     | `claude --version` | `claude auth status` |
| Codex           | `codex --version`  | `codex login status` |
| Grok CLI        | `grok --version`   | `grok models`        |
| Antigravity CLI | `agy --version`    | `agy models`         |

检查和运行用的是同一个文件。Claude Code、Codex、Grok CLI 和 Antigravity CLI 的命令分别是 `claude`、`codex`、`grok` 和 `agy`。`grok models` 在未登录时退出码也是 0，只有输出 `You are logged in` 或 `You are using <PROVIDER>_API_KEY` 才算可用；输出 `You are not authenticated` 算还没登录；其余输出算没能确认登录。Antigravity CLI 没有 `agy auth status`。`agy models` 退出码是 0 还不够，标准输出里要有一行模型编号、制表符和名称，才算可用。没有这样一行时算没能确认登录。`Please sign in to view available models` 算还没登录。`modelProvider` 为 `gemini` 但没有设置 `GEMINI_API_KEY`，也算还没登录。`AGY_ADC_AUTH=true` 而没有凭证时，同样是这条登录错误。登录留在这台电脑上，可以是系统钥匙串、留在本机的 `GEMINI_API_KEY`，或 `AGY_ADC_AUTH`。Pupa 不收集这些密钥，也不把命令输出写进日志或提示。非空的 API key 会让 `agy models` 列出模型，即使后来真正运行时密钥被拒绝。这一版不为此再开一次对话。

PATH 上的相对路径从启动机器程序的目录算起，检查和运行用的是同一份。工作目录里的 `claude`、`codex`、`grok` 和 `agy` 不算，Agent 能写入的临时目录里的也不算，Pupa 用这两个目录以外的那一个。传给它的 PATH 会拿掉这两个目录里的条目，也会拿掉 `node` 指向它们的条目，所以 `#!/usr/bin/env node` 不会跑到那里的 `node`。`NODE_OPTIONS`、`NODE_PATH`、`LD_PRELOAD`、`DYLD_INSERT_LIBRARIES` 和带版本号的 `DYLD_VERSIONED_LIBRARY_PATH` 也不会传给 Claude 或路径检查钩子，也不能写进 `PUPA_AGENT_ALLOW_ENV` 或 `--allow-env`。写了这些名字，服务器或机器程序会拒绝启动。Windows 上 `.cmd` 要执行的程序如果落在工作目录或临时目录里，这份 `.cmd` 也不会被启动。钩子用的解释器如果在工作目录里，会改用目录外的 Node，或者用启动时复制到 `.pupa/confine-runtime` 的那一份。在 Windows 上，查找按 PATHEXT 进行，不用旁边那个没有扩展名的脚本。取消运行用的 `taskkill` 和启动 `.cmd` 用的 `cmd.exe` 也要在工作目录以外。

「我的机器」里，在线的机器按程序列出三种状态：

- 正在检查。还没出结果。这台机器先不接任务。
- 可以正常使用。命令在，而且 CLI 报告已经登录。Claude Code 还要是 2.1.295 或更高。再低的版本要么不认识运行时用的 `--permission-prompts`，会在任务开始前退出，要么在路径检查的钩子起不来时仍放行文件工具。
- 还不能用。没安装、没登录、版本太旧，或这次没能确认登录。旁边写着已安装或未安装、已登录或未登录。检查超时不要求重新连接这台电脑。版本检查超时要确认命令能直接运行。登录检查超时会写出没有在时限内结束的命令，例如 `grok models`。版本太旧时，说明里写着要升级到 2.1.295 或更高。旧版机器程序（契约低于 2.1.0）仍把旧键当作 Cursor CLI，不视为 Grok CLI 可用，需要先更新那台电脑上的 Pupa 再重新连接。

四个程序分开算。通过的可以添加，也可以被 @。没通过的不能添加。@ 它的消息发不出去，输入框说明原因。

服务器上的 Claude Code 不在这次检查里。它仍用服务器 PATH 上的 `claude` 和服务器上的登录。服务器和桌面应用在派任务前也会看版本，低于 2.1.295 就直接失败，不会在钩子起不来时放行文件工具。

检查安装、登录和可选模型时，Pupa 不会启动模型会话。退出码是 0 本身不算已登录。看不出登录与否、不认识子命令，或检查超时，都算还不能用。连上之后如果又退出登录，要等机器程序重新连接，或再次打开这台电脑上的桌面应用，才会再查。

已经加好的 Agent，机器后来离线时，不能再 @ 它。成员列表里它标着「离线」，机器被撤销时标着「已撤销」。机器重新连上后会再检查。还在检查或没通过时，也不能 @ 它，成员列表里标着「正在检查」或「还不能用」。被撤销的机器不会再连上，要添加一个放在别的机器上的 Agent。

## 模型选择

机器连接或重新连接时，Pupa 从 `codex debug models`、`grok models` 和 `agy models` 读取可选模型。机器只上报通过检查的模型编号。切换运行位置后，列表跟着切换。第一项是 Pupa 的默认选项。原来选的模型在新机器上不可用时，表单改选第一项，清空思考设置和机器授权确认。

Claude Code 可以选固定版本，也可以选标有「跟随 CLI」的系列。选择后者时，Pupa 把 `opus`、`sonnet`、`haiku` 或 `fable` 传给 Claude Code，由它在运行时决定具体版本。

程序已通过登录检查但没能读到模型列表时，Pupa 显示内置选项。契约低于 2.3.0 的机器程序只能选旧版认识的编号。缺少新模型时，更新那台电脑上的 Pupa 和 CLI，重新连接机器，再打开「添加 Agent」。如果提交时模型已不可用，请重新选择。已有 Agent 保留创建时选的编号。

## 云端沙箱里的 Agent

云端沙箱里的 Agent 有一台只属于它的 Railway 沙箱。沙箱里运行的是成员电脑上用的同一个机器程序，由服务器启动。没有任务时程序退出，沙箱随后休眠。有人 @ 它时，服务器再把程序启动起来。服务器怎么配置见[让 Agent 在云端沙箱里运行](how-to.md#让-agent-在云端沙箱里运行)。

添加以后，成员列表里它的运行位置写着「云端沙箱」，状态写着「准备中」。服务器这时新建一台沙箱，写入机器程序和一枚只给这台沙箱用的机器令牌，再启动程序。这时 @ 它，任务先排队，程序连上后送出。

程序连上后，做和其他机器一样的[连接门禁](#连接门禁)检查。Claude Code 用服务器配置的模型密钥，不用哪个成员的登录。检查还没出结果的几秒里，@ 它的消息发不出去，输入框会说明原因，等几秒再发。

程序在 120 秒里没有运行、没有工作区同步、也没有没交出去的结果时，自己退出。沙箱在之后的 1 到 3 分钟里休眠，成员列表写着「休眠中」。休眠的沙箱留着磁盘，不留进程和内存。

@ 一个休眠中的 Agent 时，运行卡片写着「正在唤醒」。服务器在沙箱里再启动一次程序。沙箱醒来大约要 9 秒，再加上程序连上和检查的时间。检查时成员列表写着「准备中」，这时再 @ 它，任务也会排队。检查完，任务照常送出。

对休眠中的 Agent 点「拉取」或「推送」，服务器也会启动程序，同步在程序连上后进行。请求发出 5 分钟后还没完成的同步不再唤醒沙箱。它留在队列里，下一次有人 @ 这个 Agent 时一起完成。

### 叫不醒时

- 新建沙箱或启动程序失败时，服务器隔几秒再试，间隔逐次加长，最长 1 分钟。
- 还在准备中的 Agent 连续失败 5 次后，服务器不再试，直到有人 @ 它。
- 程序连着启动了 3 次都没连上时，服务器删掉这台沙箱，换一台新的和一枚新令牌。
- 服务器为一次运行最多等 5 分钟。到时程序还没连上，这次运行失败，房间里写着「云端沙箱没能启动，这次没有运行。再 @ 一次可重试。」并给出「重新发起」。这台机器由服务器管理，所以没有「重连机器」。
- 服务器去掉云端沙箱的配置以后，已有的云端沙箱 Agent 标着「离线」。@ 它的消息发不出去，输入框写着「服务器暂时无法启动云端沙箱，请联系服务器管理员。」

### 沙箱被删掉以后

沙箱空闲到服务器设的时长后，Railway 删掉它。默认是 7 天，见 `PUPA_SANDBOX_DESTROY_AFTER_IDLE_MINUTES`。之后再 @ 这个 Agent 时，服务器新建一台沙箱，换一枚新令牌。工作区在下一次运行前从服务器拉回来，和其他 Pupa 远程工作桌一样。

### 额度与风险

@ 它花的是服务器配置的模型密钥的额度，不花哪个成员的。沙箱里只有模型密钥和这台沙箱的机器令牌，没有 Railway 令牌。和服务器上的 Agent 一样，以 `bypassPermissions` 添加的 Agent 能读到这两样东西。给这个模型密钥设消费上限。

## Agent 怎么运行

- Claude Code 是一次 `claude --print`。Codex 是一次 `codex exec`。Grok CLI 是一次 `grok --print`，在成员的电脑上能请主人代跑命令时改用 `grok agent stdio`。Antigravity CLI 是一次新的 `agy` 进程，任务从标准输入读入。四个都用那台电脑 PATH 上已经登录的命令。Codex、Grok CLI 和 Antigravity CLI 只用在成员自己的电脑上，用那台电脑上已经登录的账号。服务器不会替它们执行。
- 个人机器上的程序在连上时就检查过，见[连接门禁](#连接门禁)。还不能用的程序不会先派任务再失败。
- Agent 的当前目录是它自己独立的工作区。未发布的草稿文件只留在这个工作区里，不直接与其他 Agent 共享。房间里已发布的产物以只读快照放在 `inbox/` 下。Agent 写进 `outbox/` 的文件会发布为带版本号的房间产物。在默认的自动同步模式下，Pupa 在每次运行前拉取工作区和 `inbox/` 产物，运行后发布 `outbox/` 并推送工作区改动。推送途中断线时，机器从还没传完的文件接着传。最后仍没同步成功时，这次运行的回复照常保留，错误显示在这个 Agent 的「工作区与同步」里，点「推送」只补传缺少的文件。没推上去的文件留在本机，下一次运行接着用，结束后再推一次。期间别的电脑推送了新版本时，仍以服务器上的为准。手动模式下只在人工点击拉取或推送，或 Agent 回复末尾附带 `pupa-sync` 围栏时同步。
- Git 仓库不随工作区同步。Agent 克隆或新建的仓库，连同里面的所有文件，只留在它运行的那台电脑上。仓库旁边的文件照常同步。代码靠推送分支和拉取请求交给别人。拉取工作区不会改动或删除这台电脑上的仓库。另一台电脑要自己克隆一份。
- 运行结束后，机器程序查看工作区里的仓库，把没推送的提交数和回复一起交给服务。它只看当前分支，最多看 10 个仓库。
- Pupa 只把该工作区根上的 `CLAUDE.md` 交给 Claude Code，最多读 64 KB，不读链接。这份说明是工作区里的普通文件。能让 Agent 写文件的人都能改它。改了以后，它影响这个工作区里之后每一次 Claude Code 运行。每台机器可以跑多个交付里的多个 Agent，每次运行用的是对应 Agent 自己的工作区目录。
- Claude Code 不加载 `.claude/` 里的项目设置。那里的钩子、权限规则、技能和子代理都不生效。
- 添加 Agent 时，展开 **高级设置** 可调整该程序的 **运行权限**。这个 Agent 之后每次启动都沿用该设置。不改的话仍是下面这一组。Claude Code 以 `auto` 权限模式运行，`--permission-prompts` 是 `none`。它的 shell 命令都在沙箱里运行，不需要批准。程序自己的批准请求一律被拒绝，`--permission-prompts` 和 Codex 的 `--ask-for-approval` 不能改。在成员的电脑上，Agent 需要登录或联网的命令时，会在群里[请电脑的主人代跑](#请电脑的主人代跑命令)。Codex 默认是 `--ask-for-approval never` 和 `--sandbox workspace-write`。Grok CLI 默认是 `--sandbox enabled`，不传 `--force`。Antigravity CLI 默认是 `--mode auto` 并带 `--sandbox`，不传 `--dangerously-skip-permissions`，也还没选 `--effort` 时不传它。Codex、Grok CLI 和 Antigravity CLI 同样不会停下来等人批准。有步骤被拒绝或失败时，运行卡片上会标出「N 步失败」。
- 每次运行都是新会话。启动时，同一个房间里的 Agent 读到同一份约定：目标、约束、已定事项、未决问题、当前焦点。这些字段是唯一真相。另外还有群里最近 40 条消息，以及自己工作区和 `inbox/` 里的文件。别的 agent 这时还在跑的话，提示里还有它已经写入房间的最近 30 步。单条说明超过 500 字会截断。这不是最终回复，也不用等它跑完。还没交回房间的步骤不在里面。要改约定，回复末尾用 `pupa-context` 围栏写字段补丁。散文里的建议不会改约定。当前步骤完成或转到下一步时用 `advance-focus`，旧焦点留在已定事项里。摘要只用于展示，和字段冲突时以字段为准。
- 提问方的运行卡片在标题下写「在看 @对方」。聚焦这行时能读到「读取 @对方 进行中的步骤，不打断它」。对方结束后，这行改成「@对方 的这次运行已经结束，读到的是结束前记下的步骤。」刷新之后还在。
- 同一个 agent 的任务按顺序执行。不同 agent 的任务同时执行。一台机器同时最多跑 8 个任务。多出来的直接失败，运行卡片上写着这台机器已经在跑 8 个任务。
- 服务不停地发来任务、已有 32 个这样的失败还没交回时，机器程序断开重连，不再交这些失败。对应的运行标记为机器在运行结束前断开了连接。
- 一次运行最多记录 2000 步。之后只再加一条说明，其余步骤不显示。运行照常结束。
- 机器上的 Agent 的回复按 JSON 编码后超过 128 kB 时，机器程序把它截断，并在末尾加一行说明。
- 服务明确拒收机器交回的结果时，这次运行失败。卡片上写着被拒收和 HTTP 状态码。反向代理替 Pupa 答 404 时也算拒收。已经做完的结果会一直重交，直到服务收下，或服务说明它不再等这次运行。结果在一条健康的连接上交了大约两分钟仍然交不出去时，机器断开这条连接。服务仍用断开前的截止时间：结果在截止前交到就收下，否则把这次运行记为机器断开。已经做完的工作不会再跑一遍。
- 服务把机器交回的步骤和结果存好以后才答复。同一批步骤或同一个结果重交时只存一次，服务重启以后也是这样。
- 只有人发的消息能触发运行。Agent 的回复里即使提到另一个 agent，也不会触发运行。写在行内代码或代码块里的 `@handle` 也不会触发运行。
- 机器断开后，从最后一次心跳算起保留两分钟。这期间仍能 @ 它，新任务排队。机器每秒重连一次，两分钟后再改回更长的重试间隔。重连时，机器通过 `POST /api/machine/heartbeat` 上报仍在运行或已退出的任务及租约编号。服务接回仍在运行的进程，已退出的任务只等结果。尚未派发的任务可以继续领取。已经派发但机器没有报回的任务会失败，服务器不会自动重发。手动重新发起前，请先检查上一次运行留下的文件。机器持续失联两分钟后，等候中的任务也会失败。服务重启不把这两分钟重新计时，截止时间仍是上次心跳加上两分钟。再重启一次也不会把截止时间往后推。没有心跳记录的运行，以及不是机器上的运行，重启后记为服务重启导致的失败。机器崩溃留下的子进程记在用户数据目录的 `machine-children.json` 里，目录权限是 `0700`。下次启动只停掉 pid、启动时间和命令都对得上、而且父进程已经不在的那些。

## Agent 能碰到什么

Claude Code 在服务器上和机器上用同一套限制。它的 shell 命令在 Claude Code 的沙箱里运行。它的文件工具由 Pupa 的一个钩子在每次调用前检查路径。服务器上还多挡一个数据目录。

下面这一节说的是 Claude Code 在 `bypassPermissions` 以外的权限模式。Codex、Grok CLI 和 Antigravity CLI 的差别写在这一节最后。`bypassPermissions` 的差别写在 Claude Code 一节。

- 文件工具（Read、Edit、Write、NotebookEdit、Glob、Grep）只能用工作目录里的路径。钩子先解析链接，再看真实路径在不在工作目录里。路径不能以 `~` 开头。路径和 Glob 的匹配模式里都不能有 `..` 这一段。
- 文件工具不能改 `.git/`、`.claude/`、`.vscode/`、`.idea/` 里的文件，也不能改 `.gitconfig`、`.gitmodules`、`.mcp.json`、`.ripgreprc`、`.bashrc`、`.bash_profile`、`.zshrc`、`.zprofile` 和 `.profile`。名字是这些、实际指向别的文件的链接也不能改。别的程序会在沙箱外运行这些文件。
- shell 命令能写的是工作目录、Pupa 给这个工作目录的临时目录，以及 Claude Code 自己的临时目录。往主目录和其他交付的工作目录里写会被沙箱挡住。
- git 和 npm 的用户设置，以及 npm、pnpm、Yarn 和 pip 的缓存，都放在这个临时目录里，不用你主目录里的配置。仓库没有设置署名时，Agent 的 git 提交署名是 `Pupa Agent <agent@pupa.invalid>`。
- shell 命令读不到运行服务或机器程序的用户的主目录。例外是工作目录本身、主目录里已经装好的工具（`~/.nvm`、`~/.volta`、`~/.bun`、`~/.deno`、`~/.cargo`、`~/.rustup`、`~/.local`、`~/.pyenv`、`~/.rbenv`、`~/.asdf`、`~/Library/pnpm`），以及你允许读的路径。
- 机器令牌存在主目录的 `~/.pupa/machine-tokens/` 里，桌面应用连接的电脑也一样。后台机器程序的设置和日志在 `~/.pupa/resident/` 里。Claude Code 的命令读不到这两个目录，添加 Agent 时填的 `--allow-read` 也放不开它们。机器程序自己的 `--allow-read` 和 `--mount` 不要写 `~/.pupa` 或包含它的目录，否则令牌也跟着放开。Codex 和 Grok CLI 的命令读得到令牌，也读得到主目录里的其他登录凭证，所以能 @ 它们的人都可能让它们读出令牌，冒充这台机器。Antigravity CLI 按同样的风险对待。在 **我的机器** 里撤销后，令牌立即失效。
- 在服务器上，shell 命令也读不到数据目录，所以读不到其他 Agent 的远程工作桌。数据库不在数据目录里。
- `DATABASE_URL` 不能放行。它是服务自己的数据库地址。添加 Agent 时写上它、在 `--allow-env` 里写上它，或在 `PUPA_AGENT_ALLOW_ENV` 里写上它，都会被拒绝。已经点过风险确认的也不行。已经存进交付的旧名单在读取时会去掉这个名字，shell 命令也读不到它。
- shell 命令只能连软件包仓库和 GitHub 的一组域名。完整列表是 `src/runtime/runners/confine.ts` 里的 `agentDomains`。
- 会话只有固定的一组工具：Bash、Read、Edit、Write、NotebookEdit、Glob、Grep、Task、WebSearch 和 Skill。它不加载你配置的 MCP 服务器，也不用 claude.ai 的连接器。在成员的电脑上，它另有一个 Pupa 自己的工具，见[请电脑的主人代跑命令](#请电脑的主人代跑命令)。
- Claude Code 的进程继承服务进程或机器程序的环境变量。它不继承 `http_proxy`、`https_proxy`、`all_proxy` 及其大写形式，也不继承 `PUPA_` 开头的变量。
- shell 命令只读得到其中用来找工具的那些变量，例如 `PATH`、`HOME`、`LANG`、`NVM_DIR`。完整列表是 `src/runtime/runners/confine.ts` 里的 `commandVariables`。其他变量在沙箱里被去掉。所以你 shell 里导出的 API 密钥和令牌，命令读不到，`env` 也列不出来。

要让 Claude Code 多读一些路径、多连一些域名或多读几个环境变量，添加这个 Agent 时填写 `--allow-read`、`--allow-domain` 和 `--allow-env`。环境变量只填名字。这三项只对 Claude Code 生效，Codex、Grok CLI 和 Antigravity CLI 配不了。服务器环境变量和机器程序参数仍然生效，和这个 Agent 自己填的加在一起：

| 服务器和桌面应用           | 机器程序                | 含义                                                                                                                         |
| -------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `PUPA_AGENT_ALLOW_READ`    | `--allow-read <路径>`   | shell 命令还能读的路径。写绝对路径，或以 `~/` 开头。                                                                         |
| `PUPA_AGENT_ALLOW_DOMAINS` | `--allow-domain <域名>` | shell 命令还能连的域名，例如 `registry.example.com` 或 `*.example.com`。                                                     |
| `PUPA_AGENT_ALLOW_ENV`     | `--allow-env <变量名>`  | shell 命令还能读的环境变量的名字，例如 `NPM_TOKEN`。`NODE_OPTIONS`、`NODE_PATH`、`LD_PRELOAD` 和动态库加载变量不能写在这里。 |

环境变量里的多个值用逗号分隔。机器程序的参数可以重复写。`--allow-read`、`--allow-domain` 和 `--allow-env` 只作用于 Claude Code。

```sh
PUPA_AGENT_ALLOW_READ=/opt/datasets,~/shared PUPA_AGENT_ALLOW_DOMAINS=registry.example.com PUPA_AGENT_ALLOW_ENV=NPM_TOKEN pnpm start
curl -fsSL https://pupa.example.com/connect.sh | sh -s -- --allow-read /opt/datasets --allow-domain registry.example.com --allow-env NPM_TOKEN
```

沙箱启动不了时，这次运行失败。运行卡片说明原因。Agent 不会在沙箱外运行。运行它的电脑是 Linux 时，要先装好 bubblewrap。

添加 Agent 时，对话框按所选程序列出它自己的参数。选定的值存在这个 Agent 上，每次启动都用。没改过的，就是下面原来写死的那一组。`--permission-prompts` 和 Codex 的 `--ask-for-approval` 不在里面，因为程序自己的批准请求不经过群聊。要用你的登录才能做的事，Agent 会[请电脑的主人代跑命令](#请电脑的主人代跑命令)。

### Claude Code

Claude Code 默认用 `claude --print --output-format stream-json --verbose --permission-mode auto --permission-prompts none`。添加时改过的 `--permission-mode` 会换成当时选的值。思考强度用 `--effort`，取值是 `low`、`medium`、`high`、`xhigh`、`max`。四个固定版本没单独改过时按官方默认传 `medium`。「跟随 CLI」选项没单独改过时不传 `--effort`。`ultracode` 是另一项设置，打开时写进这次运行的 `--settings`，不改 `--effort`。工作目录是它自己的工作目录。任务从标准输入读入，这次运行的设置写在临时文件里，`--settings` 只收到这个文件的路径。两者都不放进命令行参数。命令从 PATH 解析，和检查时的 `claude --version` 是同一个。

`bypassPermissions` 存在这个 Agent 上，它之后的每次运行都关掉沙箱。文件工具可以使用工作目录以外的路径，但仍然不能改检查文件工具的程序，也不能改工作目录里的 `.git`、`.claude`、`.vscode`、`.idea` 以及 shell 和 git 的配置文件。没有沙箱的 shell 不受这些限制：它能读、能写运行它的操作系统用户能碰到的路径，命令能读到剩下的环境变量，网络也不再限制。没有沙箱的 shell 也能改 Pupa 自己和 Pupa 运行的程序，所以只要这个 Agent 还在，这台电脑或这台服务器上其他 Agent 的限制就不能保证，包括其他 Claude 权限模式、Codex 和 Grok CLI。放在服务器上时，这能碰到整个 Pupa 数据库和这台服务器上的每一个交付。这个交付里的所有人，包括以后加入的人，都能 @ 它。`--permission-mode` 仍是 `bypassPermissions`，`--setting-sources=` 仍是空的。添加时仍要勾选风险确认。Claude 的子进程不继承 `DATABASE_URL`。

这次运行不加载用户、项目和本地设置，所以工作目录 `.claude/` 里的钩子、权限规则、技能和子代理都不生效。沙箱、关掉 claude.ai 连接器，以及文件工具的路径检查，都由这次运行自己带上的设置决定。路径检查是一个命令钩子，在每次文件工具调用前运行。钩子放在主目录的 `.pupa/confine-runtime`，不放在临时目录里。文件工具不能改这个目录。钩子命令就是启动 Pupa 的那个程序，参数是这份脚本。Windows 上它是 `node.exe`。打包后的桌面应用只在启动钩子时带上 `ELECTRON_RUN_AS_NODE`，Claude 自己跑的命令不会继承这个变量。会话不写入磁盘。

### Codex

Codex 默认用 `codex --ask-for-approval never exec --sandbox workspace-write`，在 Agent 的工作目录里运行。添加时改过的 `--sandbox` 会换成当时选的值。`danger-full-access` 会去掉 Codex 自己的沙箱边界。Claude Code 的 `bypassPermissions` 关掉的是 Pupa 写给 Claude 的沙箱和文件工具的工作目录限制，不改变 Codex。批准策略是顶层参数，写在 `exec` 前面。任务从标准输入读入。

它不读取用户的 `config.toml` 和 execpolicy 规则。所以用户配置里放宽的可写目录不会带进来，思考强度和 `service_tier` 也不会从用户配置补上。需要批准才能跑的命令不会停下来问人，而是被拒绝。能请主人代跑命令时，Pupa 用 `-c` 加上自己的工具服务器和 `approval_policy="never"`，并用 `features.apps=false` 关掉你 ChatGPT 账号上的连接器，不然 Agent 会绕过群聊直接用它们。Codex 默认把外来工具藏在查找和脚本后面，脚本会在主人回答之前就返回。Pupa 用 `omit_tools_from` 让 Agent 直接调用 `run_as_owner`，一直等到有结果。仓库就是工作目录本身时，Codex 的沙箱不让写 `.git`，所以建分支和提交也要请主人代跑。仓库在工作目录的子目录里时没有这个限制。选定的 `model_reasoning_effort` 用 `-c model_reasoning_effort=<值>` 传。`service_tier` 可以是 `fast` 或 `ultrafast`，选定后用 `-c service_tier=<值>` 传。没选就不传。每个 Codex 模型都提供这两项。GPT-6.1 Sol 的思考强度没改过时传官方默认 `medium`。没有核对到官方默认的模型不传思考强度。`service_tier` 没有核对到官方默认，所以不预选。

它没有 Claude Code 那套按路径拦截文件工具的钩子，也没有同一份域名白名单。沙箱挡住工作目录以外的写入。读工作目录以外的文件，以及联网，比 Claude Code 宽。这次运行不把会话写进 Codex 的历史。

### Grok CLI

Grok CLI 默认用 `grok --print --output-format stream-json --sandbox enabled`，在 Agent 的工作目录里运行，不传 `--force`。添加时改过的 `--sandbox` 和 `--force` 会按当时的选择传。`--model` 原样传入选中的模型编号，例如 `grok-4.7` 或 `grok-4.7-build-fast`。Pupa 不另设思考强度或 Fast 开关。`--sandbox disabled` 关掉 Grok CLI 的沙箱。`--force` 不关沙箱，只跳过本来要批准的操作。任务从标准输入读入，不放进命令行参数。

能请主人代跑命令时，Pupa 改用 `grok --trust agent stdio`，因为 `--print` 没有传入工具服务器的参数。沙箱和 `--force` 的取值不变。`--trust` 会让 Grok 把这个工作目录记进你的 `~/.grok/trusted_folders.toml`，一个工作目录一条。

不传 `--force` 时，Grok CLI 改文件和跑命令都要批准，而 Pupa 只批准 `run_as_owner` 这一个工具，所以它只能读文件和回答问题。要让它写代码，添加时打开「跳过确认」。

Grok CLI 的沙箱只限制写入。里面的命令能联网，也能读你主目录里的文件，包括 `gh` 的登录。所以打开「跳过确认」后，它可能不问你就推送。

打印模式下，工作目录以外的写入和需要批准的操作会被拒绝。shell 命令只在沙箱或允许列表里能跑。Pupa 加不上 Claude Code 那种调用前的路径钩子。

如果这台电脑上的 Grok CLI 配置把批准模式设成不受限制，CLI 会把它当成 `--force`。那一次限制就和 Claude Code 不一样。Grok CLI 的沙箱也不按 Claude Code 的域名表限制联网。

### Antigravity CLI

Antigravity CLI 每次运行都从新会话开始，在 Agent 的工作目录里执行。首轮不传 `--continue`、`-c`、`--conversation`、`--resume` 或 `-r`。只有工具调用因权限被自动拒绝、导致这一轮在写出答复前提前结束时，Pupa 才会用本次运行返回的 `conversation_id` 传 `--conversation` 续跑最多两轮，让模型改用允许的操作或直接说明情况。ACP 路径遇到同样情况时，会在同一个会话里补发最多两轮提示。任务写进标准输入，同时带 `--input-format text` 和 `--output-format stream-json`，并带 `--disable-slash-commands`。不传 `-p` 或 `--print`。`--print` 把提示当成这个参数的值，空值不会去读标准输入。能请主人代跑命令时，Pupa 用 `--add-dir` 加上一个只在这次运行里存在的临时目录，里面写着自己的工具服务器和一个只放行 `run_as_owner` 的钩子，不改你的 Antigravity 设置。

`--mode` 只能是 `auto` 或 `accept-edits`。默认 `auto`，这时带上 `--sandbox`。`accept-edits` 不带 `--sandbox`。`default` 和 `plan` 不能保存。勾选 `--dangerously-skip-permissions` 才传这个参数。它会自动批准每一次工具调用，包括写文件和执行命令。添加时要再确认一次。没有单独的关掉沙箱开关，也没有 `--allow-read` 这一类名单。

模型只存基础编号，例如 `gemini-4-hydrogen`。不把思考强度拼进编号。`--model` 传的就是这个基础编号。`--effort` 只在选了强度、且所选模型支持该强度时才传。没选就不传。Gemini 4 Hydrogen 和 Gemini 4 Neon 可选 `low`、`medium`、`high`、`xhigh`。Gemini 4 Carbon 可选 `low`、`medium`、`high`。Claude Sonnet 5.5 和 Claude Opus 5.5 可选 `low`、`medium`、`high`、`max`。Gemini 4 Argon 可选 `medium`、`high`。Orchestrator 的 Neon 和 Carbon 两个版本都没有思考强度这一行，也不会收到 `--effort`。Claude Code 的官方默认 `medium` 不会填进 Antigravity 的 Claude 模型。界面上这两个模型写成「Claude Sonnet 5.5」和「Claude Opus 5.5」，Claude Code 里仍是「Sonnet 5.5」和「Opus 5.5」。

没有附件时走上述 headless `stream-json` 路径；消息里带有附件时，Pupa 通过 `agy acp --stdio` 以原生 ACP 内容块传入（Gemini 模型支持图片、PDF、音频、视频和文本文件；Antigravity 上的 Claude 模型支持图片、PDF、视频和文本文件，不支持音频）。消息里包含当前模型不支持的附件类型时不会发出去，也不会启动 `agy`。

### 请电脑的主人代跑命令

Agent 自己不能推送分支，也不能开 PR，因为它的沙箱里没有你的登录。在成员的电脑上，四个程序都有一个工具 `run_as_owner`，用来请这台电脑的主人代跑一条命令，例如 `git push` 或 `gh pr create`。服务器上和云端沙箱里的 Agent 没有这个工具。

- 房间里直接显示命令全文。命令不在工作区根目录运行时，下面多一行写明目录。理由在「详情」里。显示的命令和运行的命令一字不差，所以命令里不能写工作区的绝对路径。只有这台电脑的主人能回答。
- 同意一次，只跑这一条，只跑一次。一次运行最多请求 20 条命令。
- 运行最多停下来等 10 分钟。之后 Agent 先做完能做的，请求继续留着。你以后再同意，Pupa 会开始一次新的运行。
- 你同意了，但电脑断线，那次运行没用上时，Pupa 等电脑连回来再开始一次运行。
- 拒绝或还没回答时，命令不会跑。
- 在 **我的机器** 里给一台电脑勾选「自动允许命令请求」并确认后，这台电脑上 Agent 的请求由服务器直接同意，不再等你点。开启时正在等你回答的请求也会被同意，已经转为 `parked` 的请求仍要你自己答。房间里照样显示命令全文，并记为「已自动允许」。能 @ 这台电脑上 Agent 的每个人，都能借它用你的文件和登录运行任意命令，所以只在你信任交付里所有人时开启。取消勾选立即关掉。云端沙箱没有这个开关。仓库检查、20 条上限和 15 分钟超时照常生效。
- 命令由机器程序运行，不在沙箱里。它用你的文件、登录和环境变量，只去掉 `PUPA_` 开头的变量，以及 PATH 里落在工作区或 Agent 临时目录中的条目。
- 目录必须在工作区里，链接按真实位置算。
- 命令没有标准输入，不能回答提问。超过 15 分钟会被停掉。停止运行时，命令和它启动的进程一起停。
- 输出和退出码交给 Agent。输出太长时省略中间。不要同意会打印密钥的命令。

Agent 能改工作区里每个仓库的 `.git`，而 git 会按里面的设置运行程序。所以代跑时，git 不运行仓库的钩子，也不用仓库自己设的 `core.fsmonitor`、`core.sshCommand`、凭据助手、过滤器、别名和签名程序。

请求交给你之前和命令运行之前，Pupa 各检查一遍工作区里的所有仓库，包括子模块。有下面任何一种情况，命令不跑，Agent 会收到说明：

- 仓库有一项设置不在已知无害的名单里，例如 `remote.<名字>.receivepack`、`url.<地址>.insteadOf` 或 `http.cookieFile`。名单在 `src/machine/owner-git.ts`。
- 仓库把文件放在别的目录，`.git` 指向工作区外的仓库，或者 `.git` 里有指向工作区外的链接。工作区外的仓库自己用 `git worktree add` 加进来的目录可以用。
- 仓库停在一次会运行程序的 rebase 或 cherry-pick 中间。

你全局设置里的凭据助手、`core.sshCommand` 和 SSH 密钥照常可用。你全局设置的 `core.hooksPath` 也不生效。Git LFS 靠钩子上传文件，所以 LFS 文件要另外请求 `git lfs push`。推送时不会连带推送子模块。远端地址是本机的一个目录时，git 拒绝推送和拉取，因为那个仓库的钩子会以你的身份运行。确实要用本机目录时，在你的全局 git 设置里把 `protocol.file.allow` 设成 `always`。需要 git 2.31 或更高。

下面这些挡不住，同意前请想清楚：

- 仓库设置仍决定推到哪里、推什么。`git push` 里的 `origin` 指向哪个地址，由 `remote.origin.url` 和 `remote.origin.pushurl` 决定。
- `npm`、`make` 这类命令会运行工作区里的脚本。脚本是 Agent 能改的，你同意的只是命令这一行。
- 命令读到的文件以运行那一刻为准，可能和你同意时不同。
- 工作区里的链接可以指向别处。命令经过链接时，读写的是链接指向的位置。

拿不准时，在自己的终端里看过仓库再同意，或者拒绝后自己跑。

## 聊天附件与交付策略

- 聊天附件按内容哈希去重存放在房间对象存储中，默认与右上角「交付文件」面板分开展示。点击任意历史附件上的「收录为交付文件」会以零拷贝方式把它发布为带版本号的房间交付文件。
- 历史消息里的附件以只读副本暂存在工作区的 `inbox/chat-assets/` 下，并在最近 40 条消息记录里以轻量元数据行引用，不会在后续轮次自动重新原生注入。点击任意附件上的「再次引用」可不经重新上传直接随新消息原生交办给 Agent。
- 发送前会按所有被 `@` 提及的 Agent 检查模态与单文件原生直传上限，任一 Agent 不支持或超限都会阻止发送并提示改用「交付文件」面板：Claude Code 的图片和 PDF 原生上限为 10 MB；Antigravity CLI 的 PDF、音频、视频原生上限为 20 MB，图片为 10 MB；Grok CLI 的 PDF（上限 20 MB）经 `inbox/chat-assets/` 以 ACP `resource_link` 零 base64 交付；Codex 仅支持图片（10 MB）。
- 超过 32 KiB 的文本文件（TXT、Markdown、CSV、JSON）会自动作为只读文件暂存在 `inbox/chat-assets/` 供 Agent 按需读取，避免整份文本直接占满提示上下文。

`--mode auto` 在企业账号上，或沙箱起不来时，CLI 可能警告并改按 `default` 运行。这一版不启动模型会话，所以检查发现不了这件事。
