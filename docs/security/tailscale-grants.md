# Pupa Tailnet 最小权限 Grants 指南

本指南说明如何用 Tailscale Grants 隔离 Pupa 服务端与远端机器节点。完整策略模板见 [tailscale-policy.hujson](tailscale-policy.hujson)。

## 角色与标签

Pupa 在 Tailnet 中只使用三类身份。

- `group:pupa-users` 表示允许访问 Pupa 网页与 API 的人员。
- `tag:pupa-server` 表示运行 Pupa 服务端的节点。
- `tag:pupa-machine` 表示运行 `pupa machine` 或桌面端远端代理的机器节点。

所有标签的归属集中在 `tagOwners` 中的 `autogroup:admin`。不要把普通用户组加进 `tagOwners`，防止未授权节点自声明 `tag:pupa-server` 或 `tag:pupa-machine`。

## 最小权限 Grants 原则

策略模板只开放两条单向路径，默认拒绝其余一切流量。

| 来源               | 目标              | 允许端口  | 原因                               |
| ------------------ | ----------------- | --------- | ---------------------------------- |
| `group:pupa-users` | `tag:pupa-server` | `tcp:443` | 浏览器与桌面端访问 Pupa            |
| `tag:pupa-machine` | `tag:pupa-server` | `tcp:443` | 远端机器向服务端拉取任务与上报结果 |

若服务端使用直连 TLS 的自定义端口，例如 `8443`，只在对应 `grants` 条目的 `ip` 数组中追加 `"tcp:8443"`。不要放开 `"*"` 端口。

这条设计阻断三类横向移动。

1. `tag:pupa-machine` 无法访问其他 `tag:pupa-machine` 的任意端口，防止单台执行机失陷后扩散到同网段其他执行机。
2. `tag:pupa-machine` 无法访问 `tag:pupa-server` 的 `22`（SSH）或 `5432`（PostgreSQL）端口，只允许业务 HTTPS 入口。
3. `tag:pupa-server` 对 `tag:pupa-machine` 没有任何出站授权。Pupa 机器协议采用机器主动向服务端发起长连接的拉取模型，服务端从不反向拨号到机器。

如需访问私有对象存储（S3 或 MinIO），取消模板中 `tag:pupa-storage` 段落的注释，并把存储节点的标签与端口限制到最小集合。

## 为什么 `tag:` 节点不具备 `Tailscale-User-Login`

在 Tailscale 中，带 `tag:` 的节点归属整个 Tailnet，不再关联个人账号。因此 Tailscale 不会为 `tag:pupa-machine` 节点提供用户级身份，反向代理也不会注入可信的 `Tailscale-User-Login` 请求头。

Pupa 不依赖 `Tailscale-User-Login` 校验机器身份。在直连 Tailnet 绑定模式下，服务端用本地 LocalAPI 的 `/localapi/v0/whois` 查询连接对端的 WireGuard 节点身份，并把机器令牌与对端节点的 `stableId` 和 `nodeKey` 绑定（见 `MachineTailscaleBinding` 与 `createKernelTailnetPeerResolver`）。即使机器令牌泄露，未绑定节点也无法在开启绑定校验后冒用该令牌。

## 为什么禁止启用 Funnel

Tailscale Funnel 会把节点端口直接暴露到公网。公网流量绕过 Tailnet 成员关系、WireGuard 对端身份与 `grants` 规则。

不要在策略的 `nodeAttrs` 中为 `tag:pupa-server` 或 `tag:pupa-machine` 添加 `"funnel"` 属性。Pupa 启动前台 Tailscale Serve 时会调用 `detectFunnelExposures` 检查现存配置，一旦检测到任意 Funnel 暴露就会抛出 `TailscaleFunnelForbiddenError` 并拒绝启动。

## Tailscale 联机（无独立中央服务器 / P2P Mesh）模式

若使用 **Tailscale 联机**（`pnpm tailnet` 或桌面端「Tailscale 联机」），各主机作为对等节点直接在 Tailnet 内通讯，不再区分 `tag:pupa-server` 与 `tag:pupa-machine`。

- 节点默认在 Tailnet 网卡监听同步端口 `tcp:8797`（可用 `--mesh-port` 或 `PUPA_MESH_PORT` 调整），具备 Tailnet HTTPS 证书时自动启用 TLS，否则仅在 Tailnet IP 上通过 WireGuard L3 加密传输。
- 同 Tailnet 内参与联机的成员或受邀节点只需放通彼此的 `tcp:8797` 端口（仍不要放开 `"*"` 全端口，避免暴露 SSH 或其他本机服务）。
- 每个节点在收到 `/mesh/v1/*` 请求时都会通过本地 LocalAPI `/localapi/v0/whois` 校验对端 WireGuard 身份，防止伪造节点 ID；同时在本地支持撤销单个对端机器（`DELETE /api/machines/:id`），且启动时同样严格禁止任意 Tailscale Funnel 暴露。

## 应用与验证策略

1. 打开 Tailscale Admin Console，进入 **Access Controls** 的 JSON 编辑器。
2. 复制 [tailscale-policy.hujson](tailscale-policy.hujson) 的内容并粘贴到编辑器。
3. 把 `group:pupa-users` 中的 `alice@example.com` 替换为真实成员邮箱，并同步更新 `tests` 中的用户与访客示例邮箱。
4. 确认策略中不存在 `nodeAttrs` 的 `"funnel"` 条目。
5. 点击保存，Tailscale 会自动执行策略末尾的 `tests` 断言，全部通过后策略生效。
6. 在仓库根目录运行本地策略单测，验证模板语法、无 Funnel 约束与每条 `accept` / `deny` 断言。

```sh
node --test src/runtime/tailscale/policy-tests.test.ts
```
