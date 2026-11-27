# What a member may see and do

A member is a person who joined a delivery through an invite. They see only the deliveries they belong to, and in those rooms they send messages and assign work like the owner. A member who is not an administrator cannot place an agent on the server or choose a working directory. That member can invite only while they own the delivery and it has no agent on the server. An administrator can place an agent on the server. An administrator can invite in someone else's delivery only after that delivery has an agent on the server.

## Sub-features

- `member-list` lists only the deliveries the person belongs to.
- `member-missing` shows `找不到这个交付` for a delivery the person does not belong to, and for a malformed delivery URL.
- `member-no-invite` shows `邀请成员` only to the person the server lets invite: the owner, or, once the delivery has an agent on the server, an administrator alone.
- `member-owner-note` tells an owner who is not an administrator, in the member panel, why `邀请成员` went away when an agent on the server joined.
- `member-no-server` offers a member only their own machines under `运行位置`.
- `member-no-workspace` hides `工作目录` from everyone but the administrator.
- `member-assign` lets a member assign work to an agent on the server, and to a machine agent whose program says `可以正常使用`. A machine agent that is still being checked, or is not ready, is refused.
- `member-panel` lists people and agents under the header's `成员（N）` button, with the owner, the viewer, and each agent's host and model.

## How to get to it (user POV)

- Join a delivery through an invite, as [Invite a member](./invite-a-member.md) shows.
- Open `/d/<delivery id>` of a delivery you do not belong to.
- Choose `成员（N）` in the room header.

## Driving it with pupa-verify

Preconditions:

- Operator owns two deliveries: `shared`, with the agent `Claude` (handle `claude`, model Haiku 5.5) on the server, and `own`. Create them over HTTP with `request`.
- Ben joined `shared` as [the index](./README.md) describes, and `ben` is his page.
- Ben has no machine.

- **See only your deliveries.** Call `ben.goto("/d/<shared id>")`. `ben.getByRole("navigation", { name: "交付" }).getByRole("link")` has one item, which matches the shared title.
- **Open someone else's delivery.** Call `ben.goto("/d/<own id>")`. The level 1 heading is `找不到这个交付`, the main area contains `链接里的交付不存在，或者你还不是它的成员。请交付的所有者邀请你。`, and no heading names the own title. `ben.request.get("/api/deliveries/<own id>/events")` answers 404. `ben.getByRole("main").getByRole("button", { name: "回到首页" })` goes to `/`. `ben.goto("/d/nope")` shows the same heading.
- **Find no invite button.** In `shared`, `ben.getByRole("button", { name: "邀请成员" })` has count 0. `ben.request.post("/api/deliveries/<shared id>/invites", { data: { email } })` answers 403.
- **Lose the invite button as an owner.** Ben creates `bens` with `ben.request.post("/api/deliveries", { data: { title } })`, invites `operator@example.com` with `ben.request`, and Operator accepts over HTTP with `request`, as [Invite a member](./invite-a-member.md) shows. On `ben`, the room header of `bens` has `邀请成员`. Operator adds an agent on the server with `request`. Without a reload, `邀请成员` has count 0 on `ben`, and `成员（3）` opens a panel that contains `这个交付里有在服务器上运行的 Agent，所以只有管理员能邀请新成员。你发出的、还没用掉的邀请链接也已失效。需要加人时，请管理员来邀请。`. On `page`, Operator, a member of `bens`, now has `邀请成员`. Before the agent joined, Operator had none there, because only the owner could invite.
- **Find no server.** Open `添加 Agent` from the room header. `places = dialog.getByRole("group", { name: "运行位置" })` contains `只有管理员能把 Agent 放在服务器上`, `places.getByRole("radio")` has count 0, and the dialog's `添加 Agent` button is disabled. `places.getByRole("button", { name: "打开我的机器" })` opens the dialog `我的机器`. `Escape` closes each dialog. `ben.request.post("/api/deliveries/<shared id>/agents", …)` with `host: { kind: "server" }` answers 403.
- **Find no working directory.** Choose `新建交付` in Ben's sidebar. The dialog has `标题` and `getByLabel("工作目录")` has count 0.
- **Assign work.** On `ben`, send `@claude <request>` in `shared`. On both `ben` and `page`, the group `/^\d+ 个 Agent/` reaches `succeeded`. The timeline has one `article[data-author="agent"]` without opening the group. Open it. The card `/^Claude 的运行/` is `succeeded`. On `page`, the request's `article` shows the author `Ben`.
- **Read the member panel.** On `page`, call `page.getByRole("button", { name: "成员（3）" }).click()`. In `panel = page.getByRole("dialog", { name: "成员" })`, `panel.getByRole("list", { name: "人" }).getByRole("listitem")` has 2 items. Operator's row contains `所有者` and `（你）`. Ben's row contains `@ben` and neither of those. `panel.getByRole("list", { name: "Agent" }).getByRole("listitem")` has one item that contains `Claude`, `@claude`, `服务器`, and `Haiku 5.5`. `Escape` closes the panel. On `ben`, Ben's row contains `（你）`, and Operator's row contains `所有者` and not `（你）`.
- **See an empty agent group.** In `own`, `成员（1）` opens a panel that contains `还没有 Agent。` and has no list named `Agent`.
- **Proof.** Call `evidence()` on the not-found page, on Ben's `添加 Agent` dialog, and on both panels. `pupa-verify timeline <shared id>` shows `member.joined human @ben member` (`#4` with these preconditions, after the creation, the opening step, and Claude's join), and Ben's `message.posted` followed by one `run.queued`.

## Gotchas

- Roles belong to a delivery. A member who creates a delivery owns it, so in that room they see `邀请成员` until an agent on the server joins. They never see a `服务器` radio, and `工作目录` stays hidden, because only the administrator sees either.
- `成员（N）` counts people and agents together.
- A member's add-agent dialog lists their own machines when they have some, as [Run an agent on a machine](./run-on-a-machine.md) shows.
