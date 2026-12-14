# Teams and orgs

One Pupa server hosts independent teams. Each delivery belongs to one team, and a person works inside the active team shown in the sidebar, switches teams, invites colleagues to their team, or joins another team's delivery as a guest.

## Sub-features

- `team-signup` lets a visitor create a new account and team from `登录 Pupa` when the server has open sign-up (`PUPA_ORG_SIGNUP=open`, always on in scripted mode, off in live mode), landing on `/o/<org id>`.
- `team-switch` shows the active team in `当前团队`, opens `团队菜单`, creates another team (`创建团队`), switches between teams (`切换团队`), and remembers the last active team across reloads.
- `team-members` lets a team `owner` or `admin` open `团队成员` from `团队菜单` to view roles (`所有者`, `管理员`, `成员`) and create `/join/<token>` invite links (`邀请加入团队`). A team `member` does not see `团队成员`. With sign-up closed, a member of only one team has no menu: `当前团队` shows the name and no button. A member of two teams still opens `团队菜单` to switch.
- `team-join` opens `/join/<token>` on the invite page (`加入「<team>」`) to create an account, sign in, or join with one click (`加入团队`), landing on `/o/<org id>`.
- `team-isolation` hides other teams' deliveries and routes (`/o/<other org id>` shows `找不到这个团队`, `/d/<other delivery id>` shows `找不到这个交付`).
- `team-guest` lists deliveries a person joined in a team they do not belong to under `其他团队的交付` in the sidebar, without granting that person team membership.
- `team-server-agents` grants `服务器` agent placement and post-server-agent delivery inviting to a team's `owner` and `admin` only when the platform administrator has granted that team `server_agents` (`默认团队` starts with it; new teams start without it). Workspace path selection (`工作目录` and `.path`) and global `用户` management remain platform-administrator only.

## How to get to it (user POV)

- On `登录 Pupa` (when team sign-up is open), choose `创建团队`.
- In the sidebar above `新建交付`, open `当前团队` to use `切换团队`, `团队成员`, or `创建团队`.
- Open `/o/<org id>` or a team invite link `/join/<token>` in the browser.

## Driving it with pupa-verify

Preconditions:

- Scripted mode (`orgSignup: true`) is required for `team-signup` and non-admin `创建团队`.
- Every additional person (`olivia`, `cai`) uses a fresh signed-out context: `await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Close extra contexts at the end.

In every step `orgRegion` is `getByRole("region", { name: "当前团队" })`, `orgMenu` is `getByRole("dialog", { name: "团队菜单" })`, and `nav` is `getByRole("navigation", { name: "交付" })`.

- **Sign up a new team.** On `olivia`, call `olivia.goto("/")`, then click `olivia.getByRole("region", { name: "登录 Pupa" }).getByRole("button", { name: "创建团队" })`. In `form = olivia.getByRole("region", { name: "创建团队" })`, fill `团队名称` (`一号团队`), `邮箱`, `名字` (`exact: true`), and `密码` (`exact: true`), and click `创建团队并进入`. The URL matches `/\/o\/org_[0-9a-z]{16}$/`, `orgRegion` contains `一号团队`, and the main heading is `还没有交付`. Clicking `登录` on the sign-up card returns to `登录 Pupa` without creating an account.
- **Invite a colleague to the team.** On `olivia`, click `orgRegion.getByRole("button").first()`, then `orgMenu.getByRole("button", { name: "团队成员" })`. In `members = olivia.getByRole("dialog", { name: "团队成员" })`, the list has 1 item containing `（你）` and `所有者`. Click `邀请加入团队`. In `invite = olivia.getByRole("dialog", { name: "邀请加入团队" })`, fill `邮箱` with `caiEmail`; the `角色` select offers `成员`, `管理员`, and `所有者` (an org `admin` sees only `成员` and `管理员`). Click `生成邀请链接`. `invite.getByRole("textbox", { name: "邀请链接" })` matches `/\/join\/inv_[A-Za-z0-9_-]{43}$/`. Click `完成` on both dialogs.
- **Join via `/join/<token>`.** On `cai`, call `cai.goto(orgLink)`. `cai.getByRole("region", { name: "加入「一号团队」" })` contains `邀请你加入团队「一号团队」`. Fill `名字` (`exact: true`) and `密码` (`exact: true`), and click `创建账号并加入`. The URL is `/o/<orgOneId>` and `orgRegion` contains `一号团队`. Opening `团队菜单` on `cai` shows `团队成员` count 0, and `cai.request.get("/api/orgs/<orgOneId>/members")` answers 403.
- **Create and switch teams.** On `page` (Operator), open `团队菜单`, click `创建团队`, fill `团队名称` (`二号团队`) in `page.getByRole("dialog", { name: "创建团队" })`, and submit `创建团队`. The URL matches `/\/o\/org_[0-9a-z]{16}$/` and the main heading is `还没有交付` (even when `默认团队` has deliveries). Reopen `团队菜单`: `切换团队` is visible, `二号团队` has `aria-current="page"`, and clicking `默认团队` navigates to `/o/org_0000000000000000`. Reloading keeps `默认团队` active.
- **Check isolation and guest deliveries.** On `olivia`, visiting `/o/org_0000000000000000` shows `找不到这个团队`, and visiting `/d/<Operator's delivery id>` shows `找不到这个交付`. Invite `oliviaEmail` to Operator's delivery (`POST /api/deliveries/<id>/invites`) and accept on `olivia` (`/invite/<token>` → `加入交付`). On `olivia`, `nav` shows `其他团队的交付` containing that delivery, while `olivia`'s `当前团队` stays `一号团队`.
- **Grant `server_agents`.** Create a delivery in `一号团队` on `olivia`. Open `添加 Agent` from `.room-header`: `getByRole("radio", { name: "服务器" })` has count 0. On Operator's `request`, call `request.post("/api/orgs/<orgOneId>/capabilities", { data: { capability: "server_agents", granted: true } })` (expect 200). Reload `olivia` and reopen `添加 Agent`: the `服务器` radio is now visible. Open `新建交付` on `olivia`: `getByLabel("工作目录")` still has count 0 because workspace selection is platform-administrator only.
- **Proof.** Call `evidence()` on the `创建团队` sign-up card, on `团队成员` and the `/join/` invite dialog, on `切换团队`, on `其他团队的交付`, and on `找不到这个团队`.

## Gotchas

- `pupa-verify launch` drops `PUPA_ORG_SIGNUP` from your shell. Scripted mode (`e2e/serve.ts`) always runs with `orgSignup: true`, and live mode (`src/server/main.ts`) always runs with `orgSignup: false`. To test the closed-signup sign-in screen in scripted mode, intercept `**/api/session` with `{ state: "anonymous", mode: "shared", orgSignup: false }`.
- Joining a team through `/join/<token>` gives team membership, not access to existing deliveries in that team. Each delivery still requires a delivery invite (`/invite/<token>`).
- Signing up a new account through a delivery invite (`/invite/<token>`) also adds that person to the delivery's team as a `member`. Accepting a delivery invite with an existing account from another team does not add them to the delivery's team; the delivery appears under `其他团队的交付` instead.
- A person who belongs to no team sees no `新建交付` button, and `POST /api/deliveries` answers 403.
- Newly created teams start with no `server_agents` capability; only the seeded `默认团队` starts with it.
