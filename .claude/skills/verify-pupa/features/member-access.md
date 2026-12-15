# What a member may see and do

A member is a person who joined a delivery through an invite. They see only the deliveries they belong to (grouped by review status under their active team, plus `其他团队的交付` for guest rooms), and in those rooms they send messages, assign work, adjust per-agent workspace sync controls, and upload/preview/accept room artifacts like the owner (while machine recovery reconnect `立即重试连接` remains restricted to that machine's owner). Opening `用户` (`GET /api/users`) is platform-administrator only. Placing an agent on `服务器` and inviting after a server agent joins require `runServerAgents`: the platform administrator, or a team `owner`/`admin` in a team that has `server_agents` (true for `默认团队`). Everyone else can invite only while they own a delivery that has no server agent. Each agent has its own isolated workspace (`remote-desk` or a machine's declared `host-mount`); deliveries no longer carry a raw server path.

## Sub-features

- `member-list` lists only the deliveries the person belongs to (current team under `交付`, guest rooms under `其他团队的交付`) and hides `团队成员` from team `member`s (`GET /api/orgs/:orgId/members` answers 403).
- `member-missing` shows `找不到这个交付` for a delivery the person does not belong to or a malformed `/d/…` URL, and `找不到这个团队` for an unknown or unjoined `/o/…` URL.
- `member-no-invite` shows `邀请成员` only to the delivery `owner` while there is no server agent, and once a server agent joins, only to room members who satisfy `runServerAgents` in that delivery's team.
- `member-owner-note` tells a delivery owner who lacks `runServerAgents`, inside the member panel, why `邀请成员` went away when a server agent joined.
- `member-no-server` offers only the person's own machines under `运行位置` when they lack `runServerAgents` in that delivery's team.
- `member-no-users` hides `用户` from everyone except the platform administrator (`isAdmin: true`), even a team `owner` or `admin` with `server_agents` (`GET /api/users` answers 403).
- `member-assign` lets a member assign work to an agent on the server, and to a machine agent whose program shows `可用` (accessible name `可以正常使用`). A machine agent that is `checking`, `not-ready`, `offline` past its grace window, or `revoked` is refused with 409 `program_not_ready`.
- `member-panel` lists people and agents under the header's `成员（N）` button (docked rail at viewport `>= 1100px`, closing any open `文件预览` pane; popover below `1100px`; both matching `dialog "成员"`), with the owner, the viewer, and each agent's host, model, thinking badge (for example `medium`), blocked status badge, and workspace controls (`远程工作桌 r<N>` or `本机挂载:<name>`, `同步模式` toggles `自动同步`/`手动同步`, `拉取`, and `推送`).

## How to get to it (user POV)

- Join a delivery through an invite, as [Invite a member](./invite-a-member.md) shows.
- Open `/d/<delivery id>` of a delivery you do not belong to.
- Choose `成员（N）` in the room header.

## Driving it with pupa-verify

Preconditions:

- Operator owns two deliveries: `shared`, with the agent `Claude` (handle `claude`, model Haiku 5.5) on the server, and `own`. Create them over HTTP with `request`.
- Ben joined `shared` as [the index](./README.md) describes, and `ben` is his page.
- Ben has no machine.

- **See only your deliveries.** Call `ben.goto("/d/<shared id>")`. `ben.getByRole("navigation", { name: "交付" }).getByRole("link")` settles to one item matching the shared title (under `进行中`). In scripted mode (`orgSignup: true`), opening `团队菜单` shows `团队成员` count 0 (in live mode with `orgSignup: false`, a member of one team has no `团队菜单` button at all), and `ben.request.get("/api/orgs/org_0000000000000000/members")` answers 403.
- **Open someone else's delivery or team.** Call `ben.goto("/d/<own id>")`. The level 1 heading is `找不到这个交付`, the main area contains `链接里的交付不存在，或者你还不是它的成员。请交付的所有者邀请你。`, and no heading names the own title. `ben.request.get("/api/deliveries/<own id>/events")` answers 404. `ben.getByRole("main").getByRole("button", { name: "回到首页" })` goes to `/`. `ben.goto("/d/nope")` shows `找不到这个交付`, and `ben.goto("/o/nope")` shows `找不到这个团队`.
- **Find no invite button.** Navigate `ben` back to `/d/<shared id>`. `ben.getByRole("button", { name: "邀请成员" })` has count 0. `ben.request.post("/api/deliveries/<shared id>/invites", { data: { email } })` answers 403.
- **Lose the invite button as an owner.** Ben creates `bens` with `ben.request.post("/api/deliveries", { data: { title } })`, invites `operator@example.com` with `ben.request`, and Operator accepts over HTTP with `request`, as [Invite a member](./invite-a-member.md) shows. Open `/d/<bens id>` on `ben` and `page`. On `ben`, the room header has `邀请成员`; on `page`, Operator has count 0. Operator adds an agent on the server with `request`. Without a reload, `邀请成员` has count 0 on `ben`, and `成员（3）` opens a panel that contains `这个交付里有在服务器上运行的 Agent，所以只有管理员能邀请新成员。你发出的、还没用掉的邀请链接也已失效。需要加人时，请管理员来邀请。`. On `page`, Operator now sees `邀请成员`.
- **Find no server.** Navigate `ben` back to `/d/<shared id>` and click `ben.locator(".room-header").getByRole("button", { name: "添加 Agent" })`. In `dialog = ben.getByRole("dialog", { name: "添加 Agent" })`, `places = dialog.getByRole("group", { name: "运行位置" })` contains `只有管理员能把 Agent 放在服务器上`, `places.getByRole("radio")` has count 0, and `dialog.getByRole("button", { name: "添加 Agent" })` is disabled. `places.getByRole("button", { name: "打开我的机器" })` opens `我的机器`. `Escape` closes each dialog. `ben.request.post("/api/deliveries/<shared id>/agents", …)` with `host: { kind: "server" }` answers 403.
- **Assign work.** Navigate both `ben` and `page` to `/d/<shared id>`. On `ben`, send `@claude <request>` in `shared`. On both `ben` and `page`, the group `/^\d+ 个 Agent/` reaches `succeeded`. The timeline has one `article[data-author="agent"]` without opening the group. Open it. The card `/^Claude 的运行/` is `succeeded`. On `page`, the request's `article` shows the author `Ben`.
- **Read the member panel.** Run this before adding `ada` to `shared` (there is no leave/remove-member route, so joining `ada` raises the count to `成员（4）` with 3 people). On `page`, click `page.getByRole("button", { name: "成员（3）" })`. In `panel = page.getByRole("dialog", { name: "成员" })`, `panel.getByRole("list", { name: "人" }).getByRole("listitem")` has 2 items. Operator's row contains `所有者` and `（你）`. Ben's row contains `@ben` and neither of those. `panel.getByRole("list", { name: "Agent" }).getByRole("listitem")` has one item that contains `Claude`, `@claude`, `服务器`, `Haiku 5.5`, `medium`, `远程工作桌`, `r0` (or later revision), `group "同步模式"` (`自动同步` with `aria-pressed="true"`, `手动同步`), `拉取`, and `推送`. `Escape` closes the panel and returns focus to `成员（3）`. On `ben`, Ben's row contains `（你）`, and Operator's row contains `所有者` and not `（你）`.
- **Check team-admin split.** Invite `ada` as team `admin` of `默认团队` (`POST /api/orgs/org_0000000000000000/invites` with `role: "admin"`) and join `shared`: `ada` sees `邀请成员` and the `服务器` radio in `shared`, yet still has count 0 for `用户` (`GET /api/users` answers 403).
- **See an empty agent group.** In `own`, `成员（1）` opens a panel that contains `还没有 Agent。` and has no list named `Agent`.
- **Proof.** Call `evidence()` on the not-found page, on Ben's `添加 Agent` dialog, and on both panels. `pupa-verify timeline <shared id>` shows `member.joined human @ben member` (`#4` with these preconditions, after the creation, the opening step, and Claude's join), and Ben's `message.posted` followed by one `run.queued`.

## Gotchas

- Delivery roles (`所有者` vs member) are per delivery, team roles (`所有者`/`管理员`/`成员`) are per team, and platform admin (`isAdmin`) is server-wide. A team `owner` or `admin` in a team with `server_agents` (`默认团队` by default) sees the `服务器` radio and keeps `邀请成员` with server agents, but still never sees `用户`.
- In scripted mode (`orgSignup: true`), even a regular member sees `创建团队` in `团队菜单`; in live mode (`orgSignup: false`), a regular member of a single team has no `团队菜单` button at all (`当前团队` renders plain text).
- `成员（N）` counts people and agents together. At `1280×820` (`>= 1100px`) it opens a docked rail rather than a popover, though both match `getByRole("dialog", { name: "成员" })`.
- A member's add-agent dialog lists their own machines when they have some, as [Run an agent on a machine](./run-on-a-machine.md) shows.
