# Invite a member

The owner of a delivery creates an invite link for one email address and sends it to that person outside Pupa. Once the delivery has an agent on the server, only a person who may run server agents in that delivery's team (the platform administrator, or a team `owner`/`admin` when the team has `server_agents`) can invite, owner or not. The person who opens the link creates an account (which also joins that delivery's team as a `member`) or signs in, and joins the delivery as a member. For team invites (`/join/<token>`), which share the same invite page, see [Teams and orgs](./teams.md).

## Sub-features

- `invite-dialog` opens `邀请成员` from the room header for a person who may invite, and checks the email.
- `invite-link` shows a link that one email can use once within 7 days, with a copy button.
- `invite-member` refuses an email that is already a member of the delivery.
- `invite-sign-up` lets a person with no account create one on the invite page, automatically join the delivery's team as a `member`, and land in the room.
- `invite-sign-in` lets a person with an account sign in on the invite page and land in the room (as a guest under `其他团队的交付` if outside the delivery's team).
- `invite-join` lets an invitee who is already signed in join with one button.
- `invite-wrong-account` names both emails when another account opens the link, says whether the invited email should `登录` or `创建账号`, and offers to sign out in place.
- `invite-used` says that a used link cannot be used again, and names no delivery, inviter, or email.
- `invite-expired` says that a link no longer works, and names no delivery, inviter, or email. A link from an inviter who may not run server agents closes this way when a server agent joins (or if their team later loses `server_agents`).
- `invite-missing` says that a broken or unknown link cannot be found.
- `invite-failed` shows `载入邀请失败` and a `重试` button when fetching invite metadata fails with a non-404 error.

## How to get to it (user POV)

- As a person who may invite, choose `邀请成员` in the room header. At 650 CSS pixels or narrower, open `成员` first.
- As the invitee, open the link `/invite/<token>` in a browser.

## Driving it with pupa-verify

Preconditions:

- A room is open that Operator owns.
- Each invitee page is in its own context with no session: `await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Close the contexts at the end.
- Every invited email is new on the instance, such as `ben.<stamp>@example.com`.
- The copy step needs `test.use({ permissions: ["clipboard-read", "clipboard-write"] })`.
- Steps after the sign-up step invite over HTTP: `request.post("/api/deliveries/<delivery id>/invites", { data: { email } })` answers 201 with a `token`, and the link is `/invite/<token>`.

In every step `dialog` is `page.getByRole("dialog", { name: "邀请成员" })`.

- **Open the dialog.** Call `page.getByRole("button", { name: "邀请成员" }).click()`. `dialog` contains `不发邮件，请把链接发给对方`, and `dialog.getByRole("button", { name: "生成邀请链接" })` is disabled.
- **Reject a malformed email.** Fill `dialog.getByLabel("邮箱")` with `ben` and click `生成邀请链接`. The field has `aria-invalid="true"`, and `dialog.getByRole("alert")` reads `请输入有效的邮箱地址。`.
- **Refuse a member.** Fill `邮箱` with `operator@example.com` and click `生成邀请链接`. The alert reads `operator@example.com 已经是这个交付的成员了。`.
- **Create the link.** Fill `邮箱` with a new email and click `生成邀请链接`. `dialog.getByRole("textbox", { name: "邀请链接" })` has a value that matches `/^http:\/\/127\.0\.0\.1:\d+\/invite\/inv_[A-Za-z0-9_-]{43}$/`, and `dialog` contains `这个链接 7 天内有效，只能由 <email> 使用一次`.
- **Copy it.** Click `dialog.getByRole("button", { name: "复制邀请链接" })`. The button's `data-state` becomes `"copied"` (its visible text shows `已复制` for 2 seconds before reverting to `复制`, while its accessible name stays `复制邀请链接`), and `page.evaluate("navigator.clipboard.readText()")` returns the link.
- **Invite another.** Click `再邀请一位`. `邮箱` is empty again, and the form resets so `dialog.getByRole("button", { name: "取消" })` closes it (whereas `完成` closes the created-link view after creating a link).
- **Sign up.** Call `invitee.goto(link)`. `invitee.getByRole("region", { name: "加入「<title>」" })` contains `Operator 邀请你加入交付「<title>」` and `创建你的 Pupa 账号后就能进入`. `invitee.getByLabel("邮箱")` holds the invited email and is not editable. Fill `invitee.getByLabel("名字", { exact: true })` with `Ben` and `invitee.getByLabel("密码", { exact: true })` with `short`, then click `创建账号并加入`. The region's `alert` reads `密码要有 8 到 200 个字符。`. Fill `密码` with `ben-password` and click `创建账号并加入` again. The level 1 heading is the delivery's title, the URL is `/d/<delivery id>`, `当前团队` shows `默认团队`, and Operator's timeline shows `Ben 加入了交付` without a reload.
- **Open a used link.** Open the same link in a new context. The level 1 heading is `邀请已经用过了`, and the page contains `这个邀请链接已经被用过，不能再用了。` and neither the title, `Operator`, nor the email. `getByRole("link", { name: "回到首页" })` goes to `/`, which shows the `登录 Pupa` form.
- **Sign in to join.** Invite Ben's email to a second delivery in the same team and open the link in a new context. The region `加入「<second title>」` contains `这个邮箱已经有 Pupa 账号，登录后就会加入`. `邮箱` holds Ben's email and is not editable, and there is no `名字` field. A wrong password and `登录并加入` show `邮箱或密码不对。`. Ben's password and `登录并加入` open the room. The navigation `交付` lists the second delivery above the first. (If the invitee belongs to another team, accepting adds the delivery under `其他团队的交付` instead of their own team's list.)
- **Join while signed in.** Invite Ben's email to a third delivery and open the link on Ben's signed-in page. The region `加入「<third title>」` contains `你现在登录的是 <Ben's email>。`. Its `加入交付` button opens the room.
- **Close an owner's link.** Ben creates a delivery with `ben.request.post("/api/deliveries", { data: { title } })` and owns it. He invites `carol.<stamp>@example.com` and `operator@example.com` over HTTP with `ben.request`. Operator accepts with `request.post("/api/invites/<operator token>/accept", { data: {} })`, which answers 200, and adds an agent on the server with `request.post("/api/deliveries/<id>/agents", { data: { handle: "claude", displayName: "Claude", model: "claude-haiku-5-5", host: { kind: "server" } } })`, which answers 201. Carol's link on a new page shows the level 1 heading `邀请已过期`, contains `这个邀请链接已经失效了。请向邀请你的人要一个新的。`, names neither the title, `Ben`, nor Carol's email, and has the link `回到首页`. `GET /api/invites/<Carol's token>` answers `{ "state": "expired" }`.
- **Open another person's link.** Open a link that Operator made over HTTP for `carol.<stamp>@example.com` to the first delivery, on Ben's signed-in page. Operator's links stay open, unlike Carol's link to Ben's delivery. The region `这个邀请发给了另一个邮箱` contains `邀请是发给 <Carol's email> 的` and `你现在登录的是 <Ben's email>`, and has the link `回到首页`. Its `退出登录` button switches in place to `加入「<title>」` with Carol's email (and a `名字` field when Carol has no account, or sign-in when the invited email already has an account). That button signs Ben out of that page, and `ben.request.get("/api/deliveries")` then answers 401, so run this step after every step that uses `ben`.
- **Open a broken link or failed load.** Call `invitee.goto("/invite/inv_not-a-real-token")`. Because it fails token-format validation client-side, it renders `找不到这个邀请` immediately without calling `/api/invites/*`, with the link `回到首页`. A well-formed unknown token (`inv_` plus 43 `A`s) calls the server and shows the same page on 404; routing `**/api/invites/*` to HTTP 500 with that well-formed token shows `载入邀请失败` and a `重试` button, and unrouting and clicking `重试` transitions to `找不到这个邀请`.
- **Proof.** Call `evidence()` on the dialog with the link, on each invite page, and on the room after joining. `pupa-verify timeline <delivery id>` shows `member.joined human @ben member` after `#1 member.joined human @operator owner`.

## Gotchas

- Open invite links on the invitee's page, never on `page`. On `page` a link for another email shows the wrong-account step, and its `退出登录` ends Operator's saved session.
- The page picks its step from the session and the email. An email that already has an account gets the sign-in step, the invited account signed in gets `加入交付`, and any other signed-in account gets the wrong-account step.
- The server expires an invite after 7 days by its own clock. Inside a journey, an expired invite comes from adding an agent on the server (which closes open links of every inviter who may not run server agents in that team) or from revoking `server_agents` on that team while a team `owner`/`admin`'s link on a server-agent room is still open. Operator's own links stay open.
- Without an agent on the server, only the owner can invite. Platform or team standing is not consulted. Once a server agent joins, any room member who satisfies `runServerAgents` in that delivery's team (the platform administrator, or a team `owner`/`admin` when the team has `server_agents`) can invite.
- Signing up through a delivery invite also makes the new user a `member` of the delivery's team (`默认团队` in `pupa-verify`), which is why Ben can subsequently create deliveries via `POST /api/deliveries`. Accepting a delivery invite with an existing account from another team joins only the delivery, not the team.
- If `navigator.clipboard.writeText` rejects, the copy button tries a selection copy (`data-state="copied"` / `已复制` if it works, `data-state="failed"` / `复制失败` if both fail). The copy step grants clipboard permission, so it takes the first path.
- If the inviter loses permission while `邀请成员` is open (403 `forbidden`), the dialog alerts `你现在不能邀请成员。交付里有在服务器上运行的 Agent 时只有管理员能邀请，其他时候只有所有者能邀请。`. On the invite page, if sign-up races with an account created for that email (`email_taken`) or an invite closing (`invite_not_usable`), the page re-fetches and switches in place to sign-in or used/expired while keeping the error visible.
- The handle comes from the name, so `Ben` joins as `@ben`.
