# What a member may see and do

A member is a person who joined a delivery through an invite. Signing up through a delivery invite makes them a `member` of that delivery's team; an existing account from another team joins the delivery as a guest. They see only the deliveries they belong to (grouped by review status under their active team, plus `其他团队的交付` for guest rooms), and in those rooms they send messages, assign work, adjust per-agent workspace sync controls, and upload/preview/accept room artifacts like the owner (while machine recovery reconnect `重连机器` remains restricted to that machine's owner). Placing an agent on `服务器` and inviting after a server agent joins require `runServerAgents`: a team `owner` or `admin` of that delivery's team, while the server allows server agents (on by default, server-wide). Everyone else can invite only while they own a delivery that has no server agent. Each agent has its own isolated workspace (`remote-desk` or a machine's declared `host-mount`); deliveries no longer carry a raw server path.

## Sub-features

- `member-list` lists only the deliveries the person belongs to (current team under `交付`, guest rooms under `其他团队的交付`) and hides `团队成员` from team `member`s (`GET /api/orgs/:orgId/members` answers 403 for a team member, 404 for someone outside the team).
- `member-missing` shows `找不到这个交付` for a delivery the person does not belong to or a malformed `/d/…` URL, and `找不到这个团队` for an unknown or unjoined `/o/…` URL, each with a `回到首页` button.
- `member-no-invite` shows `邀请成员` only to the delivery `owner` while there is no server agent, and once a server agent joins, only to room members who satisfy `runServerAgents` in that delivery's team.
- `member-owner-note` tells a delivery owner who lacks `runServerAgents`, inside the member panel, why `邀请成员` went away when a server agent joined.
- `member-no-server` offers only the person's own machines under `运行位置` when they lack `runServerAgents` in that delivery's team.
- `member-team-admin` gives a team `owner` or `admin` the `服务器` radio and keeps `邀请成员` for them in rooms with a server agent, even when they do not own the delivery.
- `member-assign` lets a member assign work to an agent on the server, and to a machine agent whose program shows `可用` (accessible name `可以正常使用`). A machine agent that is `checking`, `not-ready`, `offline` past its grace window, or `revoked` is refused with 409 `program_not_ready`.
- `member-panel` lists people and agents together in one list `成员` under the header's `成员（N）` button (docked rail at viewport `>= 1100px`, closing any open `文件预览` pane; popover below `1100px`; both matching `dialog "成员"`). A person's row shows the name, `@handle`, `（你）` for the viewer, and `所有者` for the delivery owner. An agent's row shows an `img` named `Agent`, `@handle`, the program (`Claude Code`), host, model, thinking mark (for example `medium`), and a blocked status badge when blocked. Every member can open `工作区与同步（<name>）` to reach that agent's workspace controls (see [Add an agent](./add-agent.md) and [Run an agent on a machine](./run-on-a-machine.md)).

## How to get to it (user POV)

- Join a delivery through an invite, as [Invite a member](./invite-a-member.md) shows.
- Open `/d/<delivery id>` of a delivery you do not belong to, or `/o/<org id>` of a team you are not in.
- Choose `成员（N）` in the room header.
- Choose `添加 Agent` in the room header (inside the `成员` popover at viewport `<= 650px`).

## Driving it with pupa-verify

Preconditions:

- Operator owns two deliveries: `shared`, with the agent `Claude` (handle `claude`, model Haiku 5.5) on the server, and `own`. Create them over HTTP with `request`.
- Ben joined `shared` as [the index](./README.md) describes, and `ben` is his page.
- Ben has no machine.
- Operator's team id is `orgId = (await (await request.get("/api/orgs")).json()).orgs[0].id` (a generated id; `org_0000000000000000` is a seeded team Operator is not in).

- **See only your deliveries.** Call `ben.goto("/d/<shared id>")`. `ben.getByRole("navigation", { name: "交付" }).getByRole("link")` settles to one item matching the shared title (under `进行中`). Clicking `ben.getByRole("region", { name: "当前团队" }).getByRole("button")` opens `ben.getByRole("dialog", { name: "团队菜单" })`, which shows `创建团队` and has `团队成员` count 0. `ben.request.get("/api/orgs/<orgId>/members")` answers 403.
- **Open someone else's delivery or team.** Call `ben.goto("/d/<own id>")`. The level 1 heading is `找不到这个交付`, the page contains `请核对链接，或请交付所有者邀请你。`, and no heading names the own title. `ben.request.get("/api/deliveries/<own id>/events")` answers 404. `ben.getByRole("button", { name: "回到首页" })` goes to `/`. `ben.goto("/d/nope")` shows `找不到这个交付`, and `ben.goto("/o/nope")` shows `找不到这个团队` with `请核对链接，或请团队所有者或管理员邀请你。`.
- **Find no invite button.** Navigate `ben` back to `/d/<shared id>`. `ben.getByRole("button", { name: "邀请成员" })` has count 0. `ben.request.post("/api/deliveries/<shared id>/invites", { data: { email } })` answers 403.
- **Find no server.** Click `ben.locator(".room-header").getByRole("button", { name: "添加 Agent" })`. In `dialog = ben.getByRole("dialog", { name: "添加 Agent" })`, `places = dialog.getByRole("group", { name: "运行位置" })` contains `只有管理员能把 Agent 放在服务器上，请添加自己的机器。`, `places.getByRole("radio")` has count 0, and `dialog.getByRole("button", { name: "添加 Agent" })` is disabled. `places.getByRole("button", { name: "打开我的机器" })` opens `我的机器`. `Escape` closes each dialog. `ben.request.post("/api/deliveries/<shared id>/agents", …)` with `host: { kind: "server" }` answers 403.
- **Assign work.** Navigate both `ben` and `page` to `/d/<shared id>`. On `ben`, send `@claude <request>` in `shared`. On both `ben` and `page`, the group `/^\d+ 个 Agent/` reaches `succeeded`. The timeline has one `article[data-author="agent"]` without opening the group. Open it. The card `/^Claude 的运行/` is `succeeded`. On `page`, the request's `article` shows the author `Ben`.
- **Read the member panel.** Run this before adding `ada` to `shared` (there is no leave/remove-member route, so joining `ada` raises the count to `成员（4）`). On `page`, click `page.getByRole("button", { name: "成员（3）" })`. In `panel = page.getByRole("dialog", { name: "成员" })`, `panel.getByRole("list", { name: "成员" }).getByRole("listitem")` has 3 items. Operator's row contains `所有者` and `（你）`. Ben's row contains `@ben` and neither of those. Claude's row contains `@claude`, `Claude Code`, `服务器`, `Haiku 5.5`, and `medium`, has an `img` named `Agent`, and shows no `推送` while `工作区与同步（Claude）` has `aria-expanded="false"`. `Escape` closes the panel and returns focus to `成员（3）`. On `ben`, Ben's row contains `（你）`, and Operator's row contains `所有者` and not `（你）`.
- **Use workspace controls as a member.** In Ben's panel, click `工作区与同步（Claude）`: it turns `aria-expanded="true"` and the row shows `远程工作桌`, `自动同步`, `拉取`, `推送`, and `改为手动`. Click `改为手动`: the button becomes `恢复自动`. Click `恢复自动`: the controls collapse (`aria-expanded="false"`).
- **Lose the invite button as an owner.** Ben creates `bens` with `ben.request.post("/api/deliveries", { data: { title } })`, invites `operator@example.com` with `ben.request`, and Operator accepts with `request.post("/api/invites/<token>/accept", { data: {} })`, as [Invite a member](./invite-a-member.md) shows. Open `/d/<bens id>` on `ben` and `page`. On `ben`, the room header has `邀请成员`; on `page`, Operator has count 0. Operator adds an agent on the server with `request`. Without a reload, `邀请成员` has count 0 on `ben`, and `成员（3）` opens a panel that contains `已有服务器 Agent，仅管理员可邀请。你发出的未用链接已失效。`. On `page`, Operator now sees `邀请成员`.
- **Check the team-admin split.** Invite `ada` as team `admin` (`request.post("/api/orgs/<orgId>/invites", { data: { email, role: "admin" } })`, then `ada.request.post("/api/org-invites/<token>/signup", { data: { displayName, password } })`), and have her join `shared` through a delivery invite and `/api/invites/<token>/accept`. `ada` sees `邀请成员` and the `服务器` radio in `shared`, and her `团队菜单` shows `团队成员`.
- **See a room without agents.** In `own`, `成员（1）` opens a panel whose list `成员` has one item and that does not contain `表示 Agent，其余为真人`.
- **Proof.** Call `evidence()` on the not-found page, on Ben's `添加 Agent` dialog, and on both panels. `pupa-verify timeline <shared id>` shows `member.joined human @ben member`, and Ben's `message.posted` followed by one `run.queued`.

## Gotchas

- Delivery roles (`所有者` vs member) are per delivery and team roles (`所有者`/`管理员`/`成员`) are per team. A team `owner` or `admin` sees the `服务器` radio and keeps `邀请成员` with server agents; a team `member` never sees the `服务器` radio and loses `邀请成员` once a server agent joins, even as the delivery's owner.
- Self-serve team sign-up is open in both scripted and live mode, so even a regular member sees `创建团队` in `团队菜单`. Only a server started with `PUPA_ORG_SIGNUP=closed` shows a member of a single team a plain-text `当前团队` with no button.
- Operator's team id is generated per instance; never hard-code `org_0000000000000000` (a request against it answers 404 for anyone outside that seeded team).
- `成员（N）` counts people and agents together; it reads `成员（N，工作区同步异常）` while any agent's workspace has a sync error, so match `/^成员（/` when that can happen. At `1280×820` (`>= 1100px`) it opens a docked rail rather than a popover, though both match `getByRole("dialog", { name: "成员" })`. At `<= 650px` the `邀请成员` and `添加 Agent` buttons move inside that popover.
- An agent's workspace controls are collapsed while its sync is healthy; open `工作区与同步（<name>）` before looking for `拉取` or `推送`.
- A member's add-agent dialog lists their own machines when they have some, as [Run an agent on a machine](./run-on-a-machine.md) shows.
