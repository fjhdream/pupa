# 参考

本文列出权限、环境变量、已知限制、检查命令和代码结构。入门教程见[README](../README.md)，操作步骤见[操作指南](how-to.md)。Agent 行为见[Agent 怎么工作](agents.md)。

## 谁能做什么

一份 Pupa 服务可以给几个团队用。每个团队有自己的交付、成员和团队邀请。一个团队的人看不到别的团队的交付、成员和邀请。服务里没有跨团队的全局管理员，权限全部按团队和交付角色计算。

### 团队

团队里的人是所有者、管理员或成员。

| 在一个团队里                 | 所有者 | 管理员 | 成员 |
| ---------------------------- | ------ | ------ | ---- |
| 看团队成员名单（名字和邮箱） | 能     | 能     | 不能 |
| 在团队里新建交付             | 能     | 能     | 能   |
| 邀请别人做成员或管理员       | 能     | 能     | 不能 |
| 邀请别人做所有者             | 能     | 不能   | 不能 |

- 每个人只看到自己加入的交付。所有者和管理员也看不到团队里自己没加入的交付。
- 默认开放团队自助注册（`PUPA_ORG_SIGNUP=open`），任何人都能在登录页点「创建团队」，注册账号并新建自己的团队。登录的人也能在「团队菜单」里新建团队。新建团队的人是它的所有者。设为 `PUPA_ORG_SIGNUP=closed` 后，只能通过邀请链接加入。
- 是否允许添加服务器上运行的 Agent 由部署配置 `PUPA_SERVER_AGENTS` 决定（单进程 `PUPA_ROLE=all` 默认 `all`，纯控制面网关 `PUPA_ROLE=control` 默认 `none`）。
- 从早期版本升级上来的已有账号和交付保留在「默认团队」里，原团队成员角色不变。

### 交付

交付属于新建它的团队。新建的人是这个交付的所有者。通过交付邀请加入的人是成员。

| 在一个交付里                               | 所有者                          | 成员                            |
| ------------------------------------------ | ------------------------------- | ------------------------------- |
| 看全部消息、发消息、@ Agent 派活、停止运行 | 能                              | 能                              |
| 看和改共享约定                             | 能                              | 能                              |
| 邀请别人，交付里没有服务器上的 Agent 时    | 能                              | 不能                            |
| 邀请别人，交付里有服务器上的 Agent 时      | 只有能添加服务器上 Agent 的人能 | 只有能添加服务器上 Agent 的人能 |
| 添加在服务器上运行的 Agent                 | 只有能添加服务器上 Agent 的人能 | 只有能添加服务器上 Agent 的人能 |
| 添加在云端沙箱里运行的 Agent               | 只有团队的所有者和管理员能      | 只有团队的所有者和管理员能      |
| 添加在自己机器上运行的 Agent               | 能                              | 能                              |

- 能添加服务器上 Agent 的人，是交付所在团队的所有者和管理员（前提是当前部署启用了服务器 Agent，或该团队已有服务器 Agent 权限）。
- 添加在云端沙箱里运行的 Agent 时，服务器要配置了云端沙箱，见[让 Agent 在云端沙箱里运行](how-to.md#让-agent-在云端沙箱里运行)。只能选 Claude Code，工作区固定是远程工作桌，不用勾选同意框。交付里的每个人都能 @ 它，花的是服务器配置的模型密钥的额度。
- 交付邀请能把团队外的人带进交付。用交付邀请链接新建的账号，同时成为这个交付所在团队的成员。已有账号接受别的团队的交付邀请时，只加入这个交付，不加入那个团队。这样的交付在侧栏「其他团队」下面。
- 服务器上的 Agent 在服务器上运行命令。交付里的每个人都能 @ 它。所以交付里有它时，只有能添加它的人能邀请新成员。有人添加服务器上的 Agent 时，不能添加它的人发出、还没用掉的邀请链接立即失效。所有者在「成员」面板里能看到这个原因。
- 添加在机器上运行的 Agent 时，这台机器要连着，而且所选程序要显示「可用」，见[连接门禁](agents.md#连接门禁)。还要先勾选同意框，同意交付里的所有人让它在这台机器上运行命令，否则不能添加。交付里的每个人，包括以后加入的人，都能 @ 它在那台电脑上运行命令。花的是机器主人在所选程序上的额度。Claude Code 用 Claude 的额度。Codex 用 Codex 的额度。Grok CLI 用 Grok 的额度。Antigravity CLI 用这台电脑上已经登录的额度。登录留在这台电脑上，Pupa 不收集密钥。程序还在检查或还不能用时，@ 它的消息发不出去。
- 每个 Agent 使用自己独立的工作区。服务器上的 Agent 固定使用远程工作桌。机器上的 Agent 默认使用远程工作桌，也可以选择这台机器启动时通过 `--mount` 授权的本机挂载目录。
- 远程工作桌不同步 Git 仓库和工作树，在哪一层都一样。目录里有 `.git` 就算仓库，空的 `.git` 不算。
  - 普通目录变成仓库以后，下一次推送把里面的文件从服务器的文件清单里去掉。别的电脑下一次拉取时，删掉自己同步来的这些普通文件，但不动已经是仓库的目录。
  - 旧版机器程序把仓库当普通文件同步过。新版拉取时跳过这些文件，所以没有这个仓库的电脑上不会出现它，要重新克隆。共用一个工作区的电脑要一起更新，因为旧版仍会按清单删除仓库里的文件。
  - 工作区的根目录自己是仓库时，工作区文件两个方向都不同步，服务器上的清单保持原样。`inbox/` 和 `outbox/` 照常。
  - `outbox/` 里的仓库不会发布。
- 未推送的提交，指当前分支上没有被任何远程跟踪分支包含的提交。没有远程的分支从第一个提交算起，最多数到 1000。没有检出分支的仓库不算。查看时不联网，也不运行仓库配置里的程序。5 秒内没看完的仓库不报。

## 配置

| 环境变量                     | 默认值                                                       | 含义                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                       | `8787`                                                       | 服务端口。                                                                                                                                                                                                                        |
| `DATABASE_URL`               | 无                                                           | PostgreSQL 地址，例如 `postgres://pupa:pupa@127.0.0.1:5432/pupa`。`pnpm start` 必须设置。只放在运行服务的那台机器上，桌面应用不读它。                                                                                             |
| `PUPA_DATA_DIR`              | `./data`                                                     | 数据目录。服务器 Agent 的工作区在 `workspaces/` 下，本地对象存储在 `objects/` 下，都不进数据库。                                                                                                                                  |
| `PUPA_WEB_DIR`               | 代码目录里的 `dist/web`                                      | 服务提供的界面所在的目录，也就是 `pnpm build` 的产物。在这里换上新构建的界面，不用重启服务，刷新页面就是新界面。桌面应用不读它。                                                                                                  |
| `PUPA_HOST`                  | `127.0.0.1`                                                  | 服务监听的地址。默认只有本机能访问。                                                                                                                                                                                              |
| `PUPA_PUBLIC_URL`            | 无                                                           | 别人打开 Pupa 用的地址，例如 `http://192.168.1.20:8787` 或 `https://pupa.example.com`。                                                                                                                                           |
| `PUPA_ROLE`                  | `all`                                                        | 服务进程的职责，可设为 `all`、`control` 或 `worker`。`control` 只运行无状态 HTTP 与 SSE 网关，不在本进程跑服务器 Agent。`worker` 不监听 HTTP 端口，只执行服务器 Agent 任务。                                                      |
| `PUPA_ORG_SIGNUP`            | `open`                                                       | 设为 `open` 时，任何人都能注册账号并新建自己的团队。设为 `closed` 时关闭自助注册，其他人要通过邀请链接加入。                                                                                                                      |
| `PUPA_SERVER_AGENTS`         | `control` 角色为 `none`，其余为 `all`                        | 设为 `all` 时，团队所有者和管理员可以添加服务器上运行的 Agent。设为 `none` 时不允许新增服务器 Agent。                                                                                                                             |
| `PUPA_S3_ENDPOINT`           | 无                                                           | S3 兼容对象存储的服务端地址，例如 `http://s3.internal:9000`。配置后图片、交付附件和工作区文件均支持预签名直传与预签名下载（无需经由控制面缓冲），并在保留桶内既有规则的前提下合并 `staging/` 过期回收规则与浏览器直传 CORS 规则。 |
| `PUPA_S3_PUBLIC_ENDPOINT`    | 同 `PUPA_S3_ENDPOINT`                                        | 浏览器和机器程序直连对象存储用的地址，例如 `https://objects.example.com`。不设时使用 `PUPA_S3_ENDPOINT`。                                                                                                                         |
| `PUPA_S3_BUCKET`             | 无                                                           | S3 存储桶名称。启用 `PUPA_S3_ENDPOINT` 时必填。                                                                                                                                                                                   |
| `PUPA_S3_REGION`             | `us-east-1`                                                  | S3 区域名称，用于 SigV4 签名。                                                                                                                                                                                                    |
| `PUPA_S3_ACCESS_KEY_ID`      | 无                                                           | S3 访问密钥 ID。启用 `PUPA_S3_ENDPOINT` 时必填。                                                                                                                                                                                  |
| `PUPA_S3_SECRET_ACCESS_KEY`  | 无                                                           | S3 访问密钥 Secret。启用 `PUPA_S3_ENDPOINT` 时必填。                                                                                                                                                                              |
| `PUPA_PG_POOL_MAX`           | `20`                                                         | 主 PostgreSQL 连接池最大连接数（1–100）。多副本部署时按 `副本数 × (PUPA_PG_POOL_MAX + PUPA_PG_STREAM_POOL_MAX + 1)` 规划，避免占满数据库 `max_connections`。                                                                      |
| `PUPA_PG_STREAM_POOL_MAX`    | `4`                                                          | PostgreSQL `LISTEN/NOTIFY` 发布连接池最大连接数（1–20）。                                                                                                                                                                         |
| `PUPA_RECONCILE_INTERVAL_MS` | 生产默认 `2000`                                              | 协调器后台巡检间隔毫秒数（50–60000）。多副本通过 PostgreSQL 维护租约自动选主，避免所有副本重复扫描。                                                                                                                              |
| `PUPA_SHUTDOWN_DRAIN_MS`     | `5000`                                                       | 收到 `SIGTERM`/`SIGINT` 后等待在途 HTTP 请求排空的最大毫秒数（0–60000）。进入排空后 `GET /healthz` 立即返回 `503`。                                                                                                               |
| `PUPA_SIGNUP_RATE_LIMIT`     | 配置 `PUPA_PUBLIC_URL` 时默认 `20`，否则 `0`                 | 开放注册（`PUPA_ORG_SIGNUP=open`）时每小时单 IP 注册与单账号建团队上限（0–10000，设为 `0` 关闭），跨副本存储在 PostgreSQL。                                                                                                       |
| `PUPA_TRUST_PROXY`           | `0`                                                          | 设为 `1` 或 `true` 时，注册限流信任可信反向代理（如 Railway、nginx）在 `X-Forwarded-For` 末尾追加的客户端 IP；未开启时只使用内核 TCP 对端地址，避免直连部署被伪造请求头绕过限流。                                                 |
| `PUPA_AGENT_ALLOW_READ`      | 无                                                           | Agent 的 shell 命令还能读的路径，见[Agent 能碰到什么](agents.md#agent-能碰到什么)。                                                                                                                                               |
| `PUPA_AGENT_ALLOW_DOMAINS`   | 无                                                           | Agent 的 shell 命令还能连的域名，见[Agent 能碰到什么](agents.md#agent-能碰到什么)。                                                                                                                                               |
| `PUPA_AGENT_ALLOW_ENV`       | 无                                                           | Agent 的 shell 命令还能读的环境变量的名字，见[Agent 能碰到什么](agents.md#agent-能碰到什么)。                                                                                                                                     |
| `PUPA_UPDATE_URL`            | `https://api.github.com/repos/fjhdream/pupa/releases/latest` | 桌面应用检查更新时请求的发布接口地址。                                                                                                                                                                                            |
| `PUPA_GITHUB_TOKEN`          | 无                                                           | 桌面应用访问私有 GitHub Release 用的令牌。未设置时依次读 `GH_TOKEN`、`GITHUB_TOKEN` 和 `gh auth token --hostname github.com`。不写进日志。                                                                                        |
| `PUPA_CODESIGN_IDENTITY`     | `-`                                                          | 打包 macOS 应用时的签名身份，例如 `Developer ID Application`。`-` 表示临时签名。使用正式身份时启用强化运行时，`--release` 还会提交 Apple 公证。                                                                                   |
| `PUPA_NOTARY_KEY_FILE`       | 无                                                           | App Store Connect 团队 API 密钥 `.p8` 文件的路径。使用正式身份运行 `scripts/pack-desktop.ts --release` 时必填。                                                                                                                   |
| `PUPA_NOTARY_KEY_ID`         | 无                                                           | 上面这个 API 密钥的 Key ID。必填条件相同。                                                                                                                                                                                        |
| `PUPA_NOTARY_ISSUER_ID`      | 无                                                           | 上面这个 API 密钥的 Issuer ID。必填条件相同。                                                                                                                                                                                     |

发布工作流需要的仓库密钥见[配置发布用的签名和公证密钥](how-to.md#配置发布用的签名和公证密钥)。

把服务开放给其他电脑的步骤见[让其他电脑访问](how-to.md#让其他电脑访问)。

云端沙箱用下面这些环境变量。开启后，沙箱里的机器程序用 `PUPA_PUBLIC_URL` 连回服务。

| 环境变量                                  | 默认值  | 含义                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUPA_SANDBOX_RAILWAY_TOKEN`              | 无      | 新建和唤醒云端沙箱用的 Railway 令牌。设置后，团队所有者和管理员可以添加在云端沙箱里运行的 Agent。这时还要设置 `PUPA_SANDBOX_ANTHROPIC_AUTH_TOKEN` 和 `PUPA_PUBLIC_URL`。不设 `PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID` 时按项目令牌使用。见[让 Agent 在云端沙箱里运行](how-to.md#让-agent-在云端沙箱里运行)。 |
| `PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID`     | 无      | 放云端沙箱的 Railway 环境编号。设置后，`PUPA_SANDBOX_RAILWAY_TOKEN` 按账号令牌或工作区令牌使用。                                                                                                                                                                                                          |
| `PUPA_SANDBOX_ANTHROPIC_AUTH_TOKEN`       | 无      | 云端沙箱里的 Claude Code 用的模型密钥，以 `ANTHROPIC_AUTH_TOKEN` 传给它。开启云端沙箱时必填。                                                                                                                                                                                                             |
| `PUPA_SANDBOX_ANTHROPIC_BASE_URL`         | 无      | 以 `ANTHROPIC_BASE_URL` 传给云端沙箱里的 Claude Code，例如 `https://api.deepseek.com/anthropic`。不设时 Claude Code 用它自己的默认地址。                                                                                                                                                                  |
| `PUPA_SANDBOX_DESTROY_AFTER_IDLE_MINUTES` | `10080` | 云端沙箱空闲多少分钟后由 Railway 删掉。可以是 2 或更大的整数。设为 `0` 时不删，只在 Railway 套餐保留空闲沙箱时可用。                                                                                                                                                                                      |

开启云端沙箱时，服务的环境里不能有 `RAILWAY_TOKEN` 或 `RAILWAY_API_TOKEN`，否则服务拒绝启动。只设了一部分云端沙箱变量时，服务也拒绝启动，并写出缺哪一个。

机器程序的 `--exit-when-idle <秒数>` 让它在这么多秒里没有运行、没有工作区同步、也没有没交出去的结果时以状态 0 退出，不管服务连不连得上。秒数只能是正整数。带上它时，机器程序在当前终端里运行，不装后台服务。服务器在云端沙箱里启动机器程序时传 `--exit-when-idle 120`。其余参数见[机器程序的常用参数与运行行为](how-to.md#机器程序的常用参数与运行行为)。

桌面应用只连接 HTTP(S) 服务，不读取服务器的数据库或对象存储配置。`data-choice.json` 只保存 `serverUrl`。没有指定地址时使用 `https://app.pupa-ai.com`。登录会话按服务来源隔离，机器令牌再按账号隔离。见[使用 macOS 桌面应用](how-to.md#使用-macos-桌面应用)和[升级已有部署](how-to.md#升级已有部署)。

## 限制

- 不能把人或 Agent 移出交付，不能删除账号或交付，也不能转让所有者。
- 不能把人移出团队，不能改团队里的角色，也不能删除团队或给团队改名。
- 关闭 `PUPA_SERVER_AGENTS` 后，交付里已经有的服务器 Agent 还在，交付里的人还能 @ 它们运行。
- 默认开放自助注册（`PUPA_ORG_SIGNUP=open`）且设置 `PUPA_PUBLIC_URL` 时，注册账号和新建团队默认按来源地址/账号限流（`PUPA_SIGNUP_RATE_LIMIT`，默认每小时 20 次，跨副本存储在 PostgreSQL）。完全禁止自助注册时设为 `PUPA_ORG_SIGNUP=closed`。
- `GET /healthz` 供反向代理和部署平台（如 Railway）探测服务与数据库连通性；排空停机或数据库不可达时返回 `503`。
- Pupa 不发邮件，也没有自助找回密码。邀请链接要你自己交给对方。
- 有人一直在猜某个邮箱的密码时，这个邮箱的主人登录也要排队。同一个邮箱最多有 16 次核对在排队，每次最多等 8 秒。排到最后一个时，最坏要等两分钟左右，再加上核对密码本身的时间。
- 队满时新的请求直接被拒绝，要稍后再试。攻击不停时，主人多半会被拒绝。Pupa 不按来源地址限流。
- 文件工具的路径检查和工具的实际读写是先后两步。如果在两步之间，路径被换成了指向工作目录外的链接，钩子发现不了。shell 命令不受这个影响。它们始终在沙箱里。
- shell 命令读得到主目录和数据目录以外的地方，例如 `/etc`，以及放在这些地方的其他本机挂载目录。
- 数据目录放在某个本机挂载目录里面时，使用该挂载的 Agent 能读到它，包括其他 Agent 的工作区。默认的 `./data` 在 Pupa 的代码目录里，所以不要把 Pupa 的代码目录作为 `--mount` 目录授权给 Agent。
- 你用 `PUPA_AGENT_ALLOW_ENV` 或 `--allow-env` 放行的环境变量，能 @ 这个 Agent 的人都能让它读出来。工作目录里的文件也一样，包括里面的 `.env`。不要放行存着密钥的变量。`NODE_OPTIONS`、`NODE_PATH`、`LD_PRELOAD` 和动态库加载变量不能放行，写上时程序会拒绝启动。
- Agent 不走你设的网络代理。运行它的电脑要能直接连上 Claude 的服务。
- Agent 能改项目里的代码和脚本。之后有人运行这些代码时，代码以那个人的权限运行，不在沙箱里。
- @ 一个 Agent 会花它所在电脑上对应程序的额度。服务器上的 Agent 只有 Claude Code，花服务器的 Claude 额度。机器上的 Agent 花机器主人的 Claude、Codex、Grok 或 Antigravity 额度，看添加时选的程序。Antigravity CLI 的登录留在那台电脑上，Pupa 不收集密钥。
- 交付里的任何人都能 @ 交付里的任何 Agent，包括别人机器上的 Agent。
- 在 Linux 上，沙箱启动不了时让运行失败的这段处理还没有从头到尾实际跑过。
- 云端沙箱的 Railway 驱动没有在 CI 里跑过。CI 用内存里的假驱动，对真的 Railway 要运行 `scripts/sandbox-smoke.ts`，见[检查云端沙箱](how-to.md#检查云端沙箱)。
- 云端沙箱休眠时是否完全不计费，Pupa 没有用 Railway 的账单核实过。
- 交付里有云端沙箱 Agent 时，邀请规则和交付里没有服务器上的 Agent 时一样。交付所有者能邀请别人，被邀请的人也能 @ 它，花服务器配置的模型密钥的额度。
- 同一次登录最多同时打开 16 个实时连接。同一个账号的所有登录加起来最多 64 个。整个服务最多 2000 个。超出时页面过一会儿自动重连。机器程序的连接不算在里面。一个账号能添加的机器数量也没有上限。
- 房间状态按需从最新快照与快照后的增量事件激活，空闲 60 秒后从进程内存驱逐。首次打开一个尚未缓存历史的交付时，页面事件流仍会拉取它的历史事件。服务器上的 Agent 的单个步骤没有大小上限。机器上的 Agent 每次交回的一批步骤不能超过 256 kB。超过的整批被丢弃。
- 服务只提供 HTTP。HTTPS 要靠服务前面的反向代理。
- 升级到有团队的这一版时，要先停掉所有节点，再启动新版本。新版本第一次启动时锁住交付和邀请，把已有数据搬进「默认团队」。旧版本的节点不能和新版本同时运行。
- Pupa 仅使用 PostgreSQL，支持多个 `control` 网关、`worker` 节点或 `all` 进程同时连接同一套数据库。跨节点实时广播与 `Last-Event-ID` 续读通过 PostgreSQL `LISTEN/NOTIFY` 事件流同步，房间写操作和 Agent 运行由带单调 `epoch` 的租约保护。未配置 `PUPA_S3_ENDPOINT` 时，多个节点需要共享同一个 `PUPA_DATA_DIR` 来读写本地对象目录，服务器 Agent 的远程工作桌也通过同一对象存储同步。

## 检查

| 命令                   | 作用                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm check`           | 类型检查、Biome、单元测试。                                                                                                                       |
| `pnpm check:contract`  | 只跑契约的测试，包括用今天的代码读每个版本的样本。不用 PostgreSQL。                                                                               |
| `pnpm check:web`       | 只检查界面：类型检查和界面的单元测试。不用 PostgreSQL。                                                                                           |
| `pnpm check:server`    | 只检查服务、机器程序、桌面应用和脚本。会启动临时的 PostgreSQL。                                                                                   |
| `pnpm e2e:skew`        | 拿上一个版本（默认 `origin/main`）的界面和它的 `e2e/skew.spec.ts`，对着这份代码的服务跑一遍，相当于没刷新的旧页面连上升级后的服务。               |
| `pnpm e2e`             | 在无头 Chrome 和桌面应用的窗口里用脚本化的 agent 驱动界面。                                                                                       |
| `pnpm smoke`           | 通过 HTTP 让真实的 Claude Code 跑两次任务，一次在服务器上，一次由机器程序运行。消耗少量额度。                                                     |
| `pnpm isolation-check` | 让真实的 Claude Code 试着越过沙箱和钩子，检查越界的读、写、联网和读环境变量都被拦住，工作目录里的钩子不会运行，允许的操作照常能做。消耗少量额度。 |
| `pnpm e2e:live`        | 在浏览器里让真实的 Claude Code 跑一次验收流程。消耗少量额度。                                                                                     |
| `pnpm contract:record` | 契约的 MINOR 或 MAJOR 升了以后，录下新版本的线上样本。已经存在的版本文件不会被改写。                                                              |

`check:contract`、`check:web` 和 `check:server` 加起来就是 `pnpm check` 里的全部类型检查和单元测试，Biome 另由 `pnpm lint` 检查。CI 按改动的文件决定跑哪几项：只改界面时不跑 `check:server`，只改服务时不跑 `check:web`，改了契约就都跑。`pnpm e2e`、`pnpm e2e:skew` 和桌面用例每次都跑。分支保护只需要要求 `done` 这一项。

## 压测

`pnpm load-test <场景>` 把 Pupa 服务作为单独的进程启动，用另外几个进程当客户端去压它。服务跑的是 `node src/server/main.ts`，就是 `pnpm start` 构建完界面之后运行的那个。不带 `--database-url` 时，它自己起一个嵌入式 PostgreSQL，`fsync` 和 `synchronous_commit` 都保持默认的开着，结束时停掉。报告和服务日志写在 `.load-test/<场景>-<时间>/`。`pnpm load-test --help` 列出全部参数。

| 场景                                         | 测什么                                                                                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connections --kind feed\|machine --steps …` | 空闲的房间实时连接或机器连接，逐级加到给定的数量。每一级记服务的内存、每个连接占的堆、CPU、事件循环延迟和心跳间隔。                                              |
| `latency --rooms … --rates …`                | 每个房间几个人加几个 Agent，默认 3 个人和 3 个 Agent。按给定的总速率发消息，记每个订阅者从发出到收到的延迟。最后让一个 Agent 往一个房间里连续发一串小步骤。      |
| `recovery --mode restart\|drop`              | 房间在说话时，`restart` 用 SIGKILL 杀掉服务再启动，`drop` 每隔几秒切断一部分客户端连接。之后数每个客户端丢了和重复收到的事件，以及每条发出的消息在库里存了几份。 |
| `startup --events …`                         | 把历史直接写进 PostgreSQL，看服务启动要多久、占多少内存。                                                                                                        |
| `retry`                                      | 第一次已经存进库、但回复丢了的消息、步骤和结果，再发一次后库里有几份。                                                                                           |

- 页面的连接按 Chrome 的 EventSource 和 `web/src/features/rooms/feed-stream.ts` 的做法重连：断开 3 秒后带着 `Last-Event-ID` 重连，被拒绝时按 0.5 秒到 8 秒退避，带着 `?after=` 重开。
- 机器用的是真实的机器程序 `src/machine/run-machine.ts`，换了一个假的运行器。它按触发消息里写的 `steps=` 和 `every=` 交回步骤，再回复。
- 一个本机地址只有大约 16000 个临时端口。要开更多连接时加 `--addresses 127.0.0.1,127.0.0.2`，第二个地址要先加在 `lo0` 上。
- `--db-delay-ms` 在服务和 PostgreSQL 之间每个方向加一段延迟，模拟云上不在同一台机器上的数据库。
- `--server-root` 让服务从另一份代码目录启动，用来试一个改动。

## 产品版本

Pupa 只有一个产品版本号，写在根目录 `package.json` 的 `version` 里，按 SemVer 升。桌面应用把它当作应用的版本号。`@pupa/web` 和 `@pupa/contract` 不发布，所以没有自己的版本号。页面、服务和机器程序之间能不能一起用，看的是下面的契约版本，不看产品版本。

发版时这样定产品版本：

- 任何一个契约的 MAJOR 升了，或者升了 `oldestMajor`，产品升 MAJOR。旧页面要刷新，或者成员要更新机器程序。
- 加了功能，或者契约升了 MINOR，产品升 MINOR。
- 只修了 bug，产品升 PATCH。

在 1.0.0 之前，上面每一条都往后挪一位：MAJOR 的情况升 MINOR，其余的升 PATCH。

## 契约版本

Web 5.4 只做加法：`Machine` 多了 `autoApprove`，新增 `POST /api/machines/:id/auto-approve`，内容是 `{ "enabled": true }` 或 `{ "enabled": false }`，只有机器的主人能改，别人和云端沙箱得到 404。开启后服务替主人同意这台电脑的命令请求，`command.decided` 带 `auto: true`。5.3 的页面读不到这个字段，照样显示为主人允许了。

Web 5.3 支持按消息标识查询回执、指定附件顺序、收录和采纳时核对最新版本。保存共享约定后，服务通过 `x-pupa-context-sequence` 返回对应的事件序号。先升级服务，再更新页面和桌面端。Web 5.0 至 5.2 页面仍可使用。

Web 5.0 移除了机器网络身份绑定接口和相应的响应字段。升级服务后，3.x 和 4.x 页面需要刷新，旧桌面应用需要更新。Machine 2.5 只做加法：运行结果可以带 `syncError`，表示回复有效但工作区没有同步；上传 blob 的应答可以带 `stored`，表示服务已有这份内容，机器不用再传。2.4 的机器程序照常能用。

Web 5.2 和 machine 2.6 让 Agent 请电脑的主人代跑一条命令，两边都只做加法：

- 机器程序用 `POST /api/machine/jobs/:runId/commands` 交上请求，并用同一个编号反复问，直到应答不再是 `waiting`。`allowed` 可以运行，`refused` 不能运行，`parked` 表示这次运行不再等，请求仍然开着。请求必须带当前的租约编号，否则得到 404。领到的任务带 `ownerCommands: true` 时才可以问。成员自己的电脑、机器程序在 2.6 以上时才有这个字段，云端沙箱和服务器上的 Agent 没有。
- 页面用 `POST /api/deliveries/:id/commands/:commandId` 答复，内容是 `{ "allowed": true }` 或 `{ "allowed": false }`。只有这台电脑的主人能答，别人得到 403。同样的答复再发一次得到 204。改口或运行已被停止时得到 409。电脑的凭证已撤销时，同意得到 409，仍然可以拒绝。
- 每次运行最多交 20 条请求。主人十分钟没有答，这条请求就转为 `parked`，同一次运行后面的请求不再等。之后主人同意时，服务新排一次运行，它的 `run.queued` 带 `continues`，可以把那条命令原样用一次。电脑不在线时，服务先记下答复，等电脑连回来再排。运行还在等时主人同意了，但电脑断开，机器程序没有取走答复，也按这条办。
- `command.claimed` 表示同意已经被一次运行取走，不会再用第二次。
- 时间线多了 `command.requested`、`command.parked`、`command.decided` 和 `command.claimed` 四种事件。机器交回的结果和 `run.finished` 可以带 `unpushed`，列出留在电脑上还没推送的提交。5.1 的页面会跳过这四种事件，并提示刷新。2.5 的机器程序照常能用，只是没有这个工具。

Machine 2.7 加了 `GET /api/machine/self`。机器程序或桌面应用带上机器令牌来问，得到这台机器的编号、名字和主人的编号，用来判断已存的令牌属于谁。令牌已撤销时得到 401，更早的服务答 404。

页面、服务和机器程序之间的约定写在 `packages/contract/src/` 里。服务升级以后，没刷新的旧页面和没更新的机器程序还会连上来，所以约定按下面的规则变。

`packages/contract/src/version.ts` 里有两个 SemVer 版本号：`contractVersion.web` 给页面，`contractVersion.machine` 给机器程序。两者分开升，机器程序的破坏性改动不会让所有页面都刷新，页面的破坏性改动也不会让成员去更新机器程序。

| 改动                                                                     | 升哪一位 | 还要做什么                                          |
| ------------------------------------------------------------------------ | -------- | --------------------------------------------------- |
| 破坏性的改动，例如删掉字段、改名、收紧校验、加一种旧客户端不能跳过的事件 | MAJOR    | 按下面的规则 3 分步做，最后一步才抬 `oldestMajor`。 |
| 只做加法，例如加一条路由、在回复里加一个字段、加一种旧页面可以跳过的事件 | MINOR    | 运行 `pnpm contract:record`。                       |
| 线上发送的内容不变，例如改注释、改内部写法、修 `reduceRoom` 的 bug       | PATCH    | 不用录样本。                                        |

`pnpm contract:record` 把当前版本的样本录进 `packages/contract/src/fixtures/<客户端>/<MAJOR>.<MINOR>.json`。录好的样本不再改。`pnpm check` 会用今天的代码去读还在服务范围内的每个版本的样本，并读所有版本里存进库的事件。

页面和机器程序的每个请求都带着自己的版本号。请求头是 `x-pupa-contract`，页面的实时连接用查询参数 `contract`。没带版本号的请求按 `1.0.0` 算。`version.ts` 里的 `oldestMajor` 是服务还接受的最老 MAJOR。MAJOR 更老的请求得到 426 和错误码 `client_outdated`：浏览器显示「Pupa 已更新」和「刷新」按钮，桌面版提示在 Pupa 菜单中检查更新，机器程序记一条 `machine.outdated` 并退出。比服务新的版本照常接受，因为服务判断不了它缺什么。`pupa-ctl` 和 verify-pupa 直接发出的请求用 `versionHeaders` 带上这份代码的版本号。Playwright 在 `playwright.config.ts` 中给请求加上当前页面的契约版本。

1. 只做加法时，旧版本照常能用。例如 web 5.1.0 给机器上的 Agent 的 `host` 加了可选的 `sandbox`，表示服务在云端沙箱里替它运行机器程序；5.0 的页面读不到这个字段，照样把它当成一台机器显示。
2. 读的一方要宽容。页面跳过它读不懂的事件，接着收后面的事件，并在房间顶部提示「Pupa 已更新，请刷新。」。桌面版遇到这种事件时提示更新应用，而不是刷新。页面收到不认识的错误码时，显示服务给的说明。
3. 破坏性的改动分三步：先加新的形状，新旧都接受，升 MINOR；再改页面和机器程序；最后删掉旧的形状，升 MAJOR，并把 `oldestMajor` 抬到新的 MAJOR。例如 `machineApi` 里的 `jobs`、`programs` 和 `held` 只有 1.x 的机器程序调用过，服务端已经不再实现，但 2.x 的样本还写着它们，所以要等到 3.0.0 才能从契约里删掉。
4. 事件按写进数据库时的样子保存，以后不改写。读库都经过 `src/server/stored-event.ts`，旧的形状在那里转成新的。已经存进库的事件种类和字段不能删，不管 `oldestMajor` 是多少。

## 代码结构

- `packages/contract/` 是 pnpm workspace 里的 `@pupa/contract` 包，是服务端、浏览器和机器程序共用的契约。界面按包名 `@pupa/contract/…` 引用它，服务端、机器程序和桌面应用按相对路径引用 `packages/contract/src/`，这样 Node 不用到 `node_modules` 里去读 `.ts` 文件。`web-api.ts` 是浏览器调用的接口，`machine-api.ts` 是机器程序的协议，`errors.ts` 是两者共用的错误码。每条路由只在 `webApi` 或 `machineApi` 路由表里写一次，形状由 `route.ts` 定义：服务端用 `mount` 挂载它，页面用 `call` 调用它。`events.ts` 定义时间线事件。`context.ts` 定义房间约定的字段和字段补丁。`room-reducer.ts` 的 `reduceRoom` 把事件折叠成房间状态，`room.ts` 统一导出房间的类型和函数。`scripts/boundaries.test.ts` 规定 `src/` 下各目录可以 import 哪些目录。
- `src/server/` 是服务端。每个交付有一条只追加的时间线，存在 PostgreSQL 里。`store.ts` 定义 `Store` 边界，包含事件、快照、CQRS 读模型、事务发件箱、房间租约、持久运行、工作区与产物和图片凭据。每个模块的方法写在 `modules/<模块>/store.ts` 里，它的表长什么样（zod 行结构和记录类型）写在同目录的 `rows.ts` 里。`storeOver` 把各模块的方法拼成一个 `Store`，自己只留连接、事务、迁移和发件箱。`sql-values.ts` 是各模块共用的 SQL 取值解析。`store-postgres.ts` 打开 PostgreSQL 连接池并执行 `migrations/postgres/` 里的迁移。`event-stream.ts` 实现基于 PostgreSQL `LISTEN/NOTIFY` 的跨节点只追加事件流与测试用内存流适配器。`modules/images/object-store.ts` 定义对象存储接口，`s3-object-store.ts` 实现 S3 SigV4 直传，`directory-object-store.ts` 实现本地签名目录存储。
- `src/server/modules/` 按限界上下文分模块。`accounts` 是账号和会话，`orgs` 是团队，`rooms` 是交付、时间线、邀请和 `decisions.ts`，`runs` 是持久运行和机器，`workspaces` 是 Agent 工作区与产物，`images` 是图片和对象存储。模块外的代码只能 import 模块的 `index.ts`，测试可以直接 import 模块内部。组合根 `app.ts`、`start.ts` 和共享基础设施（`store.ts`、`http.ts`、`event-stream.ts` 等）留在 `src/server/` 根目录。`scripts/boundaries.test.ts` 检查这条规则和每个模块的 SQL 只命名自己的表，还要求每个文件不超过 800 行（import 不算）、每个模块的源码不超过 160 KB。已经超过的文件记在基线里，只能缩不能涨。搬文件用 `node scripts/move-files.ts <旧路径>=<新路径> …`，它改写所有相对路径、补齐模块的 `index.ts`，再跑 `pnpm format`。`node scripts/move-only-check.ts <基准提交>` 检查改动只是搬家：去掉类型后的代码、import 绑定和路径指向都和基准相同。
- `src/server/modules/rooms/decisions.ts` 和旁边的 `*-decisions.ts`、`placement.ts`、`recovery.ts`、`run-end.ts` 是决定「发生什么事件」以及谁能做什么的纯函数。`modules/rooms/room.ts` 和 `modules/rooms/rooms.ts` 把每个交付建模为按需激活、快照恢复、空闲驱逐并受单调 `epoch` 租约保护的虚拟 Actor。`modules/runs/durable-runs.ts` 组装运行协调器。运行的结束、等待和恢复只在 `run-transitions.ts` 里写一次。`outbox-drain.ts` 投递发件箱，`run-sweep.ts` 定时处理到期的运行，`boot-adoption.ts` 在启动时接管房间记得的运行。`server-worker.ts` 和 `server-run.ts` 在服务器上运行 Agent。`machine-pull.ts`、`machine-dispatch.ts`、`machine-heartbeat.ts` 和 `machine-reports.ts` 处理机器的拉取、派发、心跳和回报。
- `src/runtime/` 是服务和机器程序共用的 Agent 运行时。`runner.ts` 定义一次运行的接口，`log.ts` 是日志，`runners/` 是各个程序的对接。`runners/claude-code.ts` 对接 PATH 上的 Claude Code CLI，命令为 `claude`。`runners/codex.ts`、`runners/cursor.ts` 和 `runners/antigravity.ts` 对接机器上的 Codex CLI、Grok CLI 和 Antigravity CLI。`runners/confine.ts` 定义 Claude Code 的沙箱，`runners/confine-hook.ts` 在每次文件工具调用前检查路径。
- `src/server/start.ts` 的 `startServer` 是服务和测试共用的启动入口。`config.ts` 读取并校验服务配置。`app.ts` 的 `createApp` 组装网关、虚拟 Actor、事件流、对象存储和持久运行协调器。
- `src/server/connect-script.ts` 提供 `GET /connect.sh`，把机器程序编译成 JavaScript，打包进一段 shell 脚本，成员的电脑不用拿到代码就能连上。那台电脑没有 Node.js 24 时，脚本下载 `src/server/node-release.ts` 里写定版本和校验值的那一份。它和 `/healthz` 一样不在 `/api` 下，因为 `curl` 不带契约版本。
- `src/machine/` 是在成员电脑上运行 Agent 的机器程序。它按本地空闲槽位主动拉取任务，并通过心跳汇报存活运行与重连状态。`main.ts` 是它的入口。`background.ts` 把它装成后台服务，`service-managers.ts` 对接 macOS 的 launchd 和 Linux 的 systemd，`resident.ts` 定义安装记录 `~/.pupa/resident/` 的形状和位置。后台服务用 `--service` 启动同一个 `main.ts`，从安装记录里读参数。`link.ts` 的 `linkLocalMachine` 供桌面应用在装不了后台服务时从应用里连接。
- `web/` 是 pnpm workspace 里的 `@pupa/web` 包，也就是 React 界面。它自己声明依赖，只通过 `@pupa/contract` 和服务端打交道。`web/src/features/` 按业务模块组织（`accounts`、`orgs`、`rooms`、`machines`），对外只暴露各自的 `index.ts`，共享组件与基础设施留在 `web/src/` 根目录。`pnpm build` 把它构建到代码目录的 `dist/web`，服务、桌面应用和 e2e 都从那里取。房间状态全部来自事件流。 提示语由界面自己写：机器上的程序为什么还不能用、Agent 为什么不能 @，都由 `web/src/labels.ts` 按服务给的事实（状态、机器名、程序、`problem`）拼成句子。服务和机器程序另外附带 `hint`，给 1.2.0 之前的页面和更早存进库的事件用，契约升到 2.0.0 时停发。
- `src/desktop/` 是 macOS 桌面应用（纯远程客户端，不依赖 `src/server/`），从应用自带的 `dist/web` 读取界面。`config.ts` 读写服务地址。`bundled-ui.ts` 只在所选服务的持久化会话分区内处理 HTTP(S)：页面和资源由安装包提供，缺失资源返回 404；`/api/`（含事件流）和 `/object-transfer/` 走服务，签名上传和图片重定向可访问对象存储。窗口保留服务原本的来源和 HttpOnly 登录 Cookie，不向其他来源转交凭证，也不允许其他来源写入服务 Cookie。登录之后 `remote-machine.ts` 选出这台电脑的机器令牌，`resident-machine.ts` 把应用自带的机器程序装成后台服务，退出应用后仍保持连接。`scripts/pack-desktop.ts` 把它打包成 `Pupa.app`。打包时只装桌面应用与机器程序要用的依赖，服务端和界面的依赖不进 `Pupa.app`。
- `e2e/` 是浏览器测试。
- `scripts/pupa-ctl.ts` 和 `scripts/pupa-ctl/` 是调试用的命令行。
- `scripts/load-test.ts` 和 `scripts/load-test/` 是压测，见[压测](#压测)。
- `.claude/skills/verify-pupa/` 是给 agent 用的验证技能。它启动一个隔离的实例，在无头 Chrome 里像用户一样操作，并把截图和时间线留作证据。
