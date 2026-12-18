# Teams and orgs

One Pupa server hosts independent teams. Each delivery belongs to one team, and a person works inside the active team shown in the sidebar, switches teams, invites colleagues to their team, or joins another team's delivery as a guest.

## Sub-features

- `team-signup` lets a visitor create a new account and team from `登录` (`创建团队` → `创建团队并进入`) while the server takes sign-ups, landing on `/o/<org id>`. Sign-up is open unless the server runs with `PUPA_ORG_SIGNUP=closed`; then the card reads `注册仅限邀请，请联系交付所有者或管理员。` and has no `创建团队`.
- `team-switch` shows the active team in `当前团队`, opens `团队菜单`, creates another team (`创建团队`), switches between teams (`切换团队`, shown only to someone in two or more teams), and remembers the last active team across reloads.
- `team-members` lets a team `owner` or `admin` open `团队成员` from `团队菜单` to view roles (`所有者`, `管理员`, `成员`) and create `/join/<token>` invite links (`邀请加入团队`). A team `member` does not see `团队成员`. With sign-up closed, a member of only one team has no menu: `当前团队` shows the name and no button. A member of two teams still opens `团队菜单` to switch.
- `team-join` opens `/join/<token>` on the invite page (`加入「<team>」`) to create an account, sign in, or join with one click (`加入团队`), landing on `/o/<org id>`.
- `team-isolation` hides other teams' deliveries and routes (`/o/<other org id>` shows `找不到这个团队` and `/d/<other delivery id>` shows `找不到这个交付`).
- `team-guest` lists deliveries a person joined in a team they do not belong to under `其他团队的交付` in the sidebar, without granting that person team membership or server-agent rights inside that guest delivery.
- `team-server-agents` lets a team's `owner` and `admin` place `服务器` agents, and only they may invite people into a delivery once a server agent is in it. A team `member` or a guest sees no `服务器` choice and reads `只有管理员能把 Agent 放在服务器上，请添加自己的机器。`. This is a server-wide switch (`PUPA_SERVER_AGENTS`, on by default), not a per-team grant.

## How to get to it (user POV)

- On `登录` (while team sign-up is open), choose `创建团队`.
- In the sidebar above `新建交付`, open `当前团队` to use `切换团队`, `团队成员`, or `创建团队`.
- Open `/o/<org id>` or a team invite link `/join/<token>` in the browser.

## Driving it with pupa-verify

Preconditions:

- Either mode works: `launch` leaves team sign-up open in scripted and live mode. Operator is `owner` of the team `默认团队` that `launch` signed up, whose id is generated: read it with `(await (await request.get("/api/orgs")).json()).orgs`, picking the one named `默认团队`. `org_0000000000000000` also exists on a new instance, but Operator is not in it.
- Every additional person (`olivia`, `cai`) uses a fresh signed-out context: `await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Close extra contexts at the end.
- Create the second team on `olivia`, not on Operator, so Operator's team list stays as `launch` left it for other journeys.

In every step `orgRegion` is `getByRole("region", { name: "当前团队" })`, `orgMenu` is `getByRole("dialog", { name: "团队菜单" })`, and `nav` is `getByRole("navigation", { name: "交付" })`.

- **Sign up a new team.** On `olivia`, call `olivia.goto("/")`; `olivia.getByRole("region", { name: "登录", exact: true })` contains `有邀请链接可直接加入`. Click its `创建团队` button. In `form = olivia.getByRole("region", { name: "创建团队" })`, fill `团队名称` (`一号团队`), `邮箱`, `名字` (`exact: true`), and `密码` (`exact: true`), and click `创建团队并进入`. The URL matches `/\/o\/org_[0-9a-z]{16}$/`, `orgRegion` contains `一号团队`, and the main heading is `还没有交付`. Clicking `登录` on the sign-up card (beside `已经有账号了？`) returns to `登录` without creating an account.
- **Invite a colleague to the team.** On `olivia`, click `orgRegion.getByRole("button").first()`, then `orgMenu.getByRole("button", { name: "团队成员" })`. In `members = olivia.getByRole("dialog", { name: "团队成员" })`, the list has 1 item containing `（你）` and `所有者`. Click `邀请加入团队`. The dialog's title switches in place to `邀请加入团队「一号团队」` (`invite = olivia.getByRole("dialog", { name: "邀请加入团队" })`). Fill `邮箱` with `caiEmail`; the `角色` select defaults to `member` and offers `成员`, `管理员`, and `所有者` (an org `admin` sees only `成员` and `管理员`; a malformed email shows `请输入有效的邮箱地址。` and an existing org member shows `<email> 已经是这个团队的成员了。`, both in `role="alert"`). Click `生成邀请链接`. `invite.getByRole("textbox", { name: "邀请链接" })` matches `/\/join\/inv_[A-Za-z0-9_-]{43}$/`, the dialog contains `加入后为成员`, with `复制邀请链接` and `再邀请一位`. Click `完成` on the invite step (returning to `团队成员`) and `完成` again.
- **Join via `/join/<token>` and check closed-signup empty menu.** On `cai`, call `cai.goto(orgLink)`. `cai.getByRole("region", { name: "加入「一号团队」" })` contains `Olivia 邀请你加入团队。` (`admin`/`owner` invites read `，担任管理员。` / `，担任所有者。` at the end). Fill `名字` (`exact: true`) and `密码` (`exact: true`), and click `创建账号并加入`. The URL is `/o/<orgOneId>` and `orgRegion` contains `一号团队`. Opening `团队菜单` on `cai` shows `团队成员` count 0 and `创建团队` visible, and `cai.request.get("/api/orgs/<orgOneId>/members")` answers 403. To verify the closed-signup empty-menu branch, intercept `**/api/session` on `cai` to return `orgSignup: false` and reload: `orgRegion` shows `一号团队` with `orgRegion.getByRole("button")` count 0; unroute afterwards.
- **Server agents follow the team role.** On `olivia`, create a delivery in `一号团队` and open `添加 Agent` from `.room-header`: `getByRole("radio", { name: "服务器" })` is visible. Invite `caiEmail` to it (`olivia.request.post("/api/deliveries/<id>/invites", { data: { email } })`, 201) and accept on `cai` (`/invite/<token>` → `加入交付`). On `cai`, `添加 Agent` shows `只有管理员能把 Agent 放在服务器上，请添加自己的机器。` and the `服务器` radio has count 0. `olivia.request.get("/api/users")` answers 404.
- **Create and switch teams.** On `olivia`, open `团队菜单`, click `创建团队`, fill `团队名称` (`二号团队`) in `olivia.getByRole("dialog", { name: "创建团队" })`, and submit `创建团队`. The URL matches `/\/o\/org_[0-9a-z]{16}$/` and the main heading is `还没有交付` (even when `一号团队` has deliveries). Reopen `团队菜单`: `切换团队` is visible, the `二号团队` link has `aria-current="page"`, and clicking `一号团队` navigates to `/o/<orgOneId>`. Reloading `/` keeps `一号团队` active.
- **Check isolation and guest deliveries.** On `olivia`, visiting `/o/<Operator's org id>` shows `找不到这个团队`, and visiting `/d/<Operator's delivery id>` shows `找不到这个交付`. Invite `oliviaEmail` to Operator's delivery (`POST /api/deliveries/<id>/invites`) and accept on `olivia` (`/invite/<token>` → `加入交付`). On `olivia`, `nav` shows `其他团队的交付` containing that delivery, while `olivia`'s `当前团队` stays `一号团队`.
- **Proof.** Call `evidence()` on the `登录` card with `创建团队`, on the `/join/` invite link, on the joined colleague's `团队菜单`, on the member's `添加 Agent` without `服务器`, on `切换团队`, and on `其他团队的交付`.

## Gotchas

- `pupa-verify launch` drops `PUPA_ORG_SIGNUP` and `PUPA_SERVER_AGENTS` from your shell, so both modes take team sign-ups and allow server agents. To test closed-signup UI branches, intercept `**/api/session` with `orgSignup: false` (either `{ state: "anonymous", orgSignup: false }` for the sign-in screen or the signed-in session for the buttonless single-team `当前团队` row).
- Operator's `默认团队` id is not `org_0000000000000000`; that seeded team is empty, so `/o/org_0000000000000000` shows `找不到这个团队` even to Operator.
- Joining a team through `/join/<token>` gives team membership, not access to existing deliveries in that team. Each delivery still requires a delivery invite (`/invite/<token>`).
- Signing up a new account through a delivery invite (`/invite/<token>`) also adds that person to the delivery's team as a `member`. Accepting a delivery invite with an existing account from another team does not add them to the delivery's team; the delivery appears under `其他团队的交付` instead.
- A person who belongs to no team sees no `新建交付` button (`POST /api/deliveries` answers 403); when team sign-up is open, the sidebar shows a standalone `创建团队` button instead of `当前团队`, and any guest deliveries appear in the main `交付` list.
- Pupa has no platform administrator and no per-team capability grant: `/api/users` and `/api/orgs/:orgId/capabilities` answer 404. Creating a team while sign-up is closed answers 403 for everyone.
- `/join/<token>` shares the invite page's existing-account (`登录并加入` / `加入团队`), wrong-account, used, expired, missing, and failed-load states with [Invite a member](./invite-a-member.md).
