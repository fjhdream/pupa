# Invite a member

The owner of a delivery creates an invite link for one email address and sends it to that person outside Pupa. Once the delivery has an agent on the server, only a person who may run server agents in that delivery's team (a team `owner` or `admin`; server agents are a server-wide switch, on by default) can invite, owner or not. The person who opens the link creates an account (which also joins that delivery's team as a `member`) or signs in, and joins the delivery as a member. For team invites (`/join/<token>`), which share the same invite page, see [Teams and orgs](./teams.md).

## Sub-features

- `invite-dialog` opens `邀请成员加入交付「<title>」` from the room header's `邀请成员` button for a person who may invite, and checks the email.
- `invite-link` shows a link that one email can use once before a stated time (7 days after creation), with a copy button.
- `invite-member` refuses an email that is already a member of the delivery.
- `invite-forbidden` alerts in the open dialog when the inviter may no longer invite, such as after a server agent joined.
- `invite-owner-note` tells an owner who may not run server agents, in the `成员` list of a room with a server agent, that only administrators can invite and that their unused links stopped working. Their `邀请成员` button is gone.
- `invite-sign-up` lets a person with no account create one on the invite page, automatically join the delivery's team as a `member`, and land in the room.
- `invite-sign-in` lets a person with an account sign in on the invite page and land in the room (as a guest under `其他团队的交付` if outside the delivery's team).
- `invite-join` lets an invitee who is already signed in join with one button.
- `invite-wrong-account` names both emails and the delivery when another account opens the link, says whether the invited email should `登录` or `创建账号`, and offers to sign out in place.
- `invite-used` says that a used link was already used, and names no delivery, inviter, or email.
- `invite-expired` says that a link has expired, and names no delivery, inviter, or email. A link from an inviter who may not run server agents closes this way when a server agent joins.
- `invite-missing` says that a broken or unknown link cannot be found.
- `invite-failed` shows `载入邀请失败` and a `重试` button when fetching invite metadata fails with a non-404 error.

## How to get to it (user POV)

- As a person who may invite, choose `邀请成员` in the room header. At 650 CSS pixels or narrower, open `成员` first.
- As the invitee, open the link `/invite/<token>` in a browser.

## Driving it with pupa-verify

Preconditions:

- A room is open that Operator owns. Create it with `request.post("/api/deliveries", { data: { title } })`, which answers 201 with the delivery.
- Each invitee page is in its own context with no session: `await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Close the contexts at the end.
- Every invited email is new on the instance, such as `ben.<stamp>@example.com`.
- The copy step needs `test.use({ permissions: ["clipboard-read", "clipboard-write"] })`.
- Steps after the sign-up step invite over HTTP: `request.post("/api/deliveries/<delivery id>/invites", { data: { email } })` answers 201 with `token`, `email`, and `expiresAt`, and the link is `/invite/<token>`.

In every step `dialog` is `page.getByRole("dialog", { name: "邀请成员加入交付「<title>」" })` (a `{ name: "邀请成员" }` substring match also finds it).

- **Open the dialog.** Call `page.getByRole("button", { name: "邀请成员" }).click()`. `dialog` contains `仅生成链接，不发邮件`, and `dialog.getByRole("button", { name: "生成邀请链接" })` is disabled.
- **Reject a malformed email.** Fill `dialog.getByLabel("邮箱")` with `ben` and click `生成邀请链接`. The field has `aria-invalid="true"`, and `dialog.getByRole("alert")` reads `请输入有效的邮箱地址。`.
- **Refuse a member.** Fill `邮箱` with `operator@example.com` and click `生成邀请链接`. The alert reads `operator@example.com 已经是这个交付的成员了。`.
- **Create the link.** Fill `邮箱` with a new email and click `生成邀请链接`. `dialog.getByRole("textbox", { name: "邀请链接" })` has a value that matches `/^http:\/\/127\.0\.0\.1:\d+\/invite\/inv_[A-Za-z0-9_-]{43}$/`, `dialog` contains `请转发给 <email>` and `前使用一次`, and `dialog.locator("time")` has the `datetime` of the response's `expiresAt`.
- **Copy it.** Click `dialog.getByRole("button", { name: "复制邀请链接" })`. The button's `data-state` becomes `"copied"` (its visible text shows `已复制` for 2 seconds before reverting to `复制`, while its accessible name stays `复制邀请链接`), and `page.evaluate("navigator.clipboard.readText()")` returns the link.
- **Invite another.** Click `再邀请一位`. `邮箱` is empty again, and the form resets so `dialog.getByRole("button", { name: "取消" })` closes it (whereas `完成` closes the created-link view after creating a link).
- **Sign up.** Call `invitee.goto(link)`. `invitee.getByRole("region", { name: "加入「<title>」" })` contains `Operator 邀请你加入交付。`. `invitee.getByLabel("邮箱")` holds the invited email and is not editable. Fill `invitee.getByLabel("名字", { exact: true })` with `Ben` and `invitee.getByLabel("密码", { exact: true })` with `short`, then click `创建账号并加入`. The region's `alert` reads `密码要有 8 到 200 个字符。`. Fill `密码` with `ben-password` and click `创建账号并加入` again. The level 1 heading is the delivery's title, the URL is `/d/<delivery id>`, `当前团队` shows `默认团队`, and Operator's timeline shows `Ben 加入了交付` without a reload.
- **Open a used link.** Open the same link in a new context. The level 1 heading is `邀请已经用过了`, and the page contains `如已加入，登录后查看交付列表。` and neither the title, `Operator`, nor the email. `getByRole("link", { name: "回到首页" })` goes to `/`, which shows the region `登录`.
- **Sign in to join.** Invite Ben's email to a second delivery in the same team and open the link in a new context. The region `加入「<second title>」` contains `Operator 邀请你加入交付。`. `邮箱` holds Ben's email and is not editable, and there is no `名字` field. A wrong password and `登录并加入` show `邮箱或密码不对。`. Ben's password and `登录并加入` open the room. The navigation `交付` lists the second delivery above the first.
- **Join while signed in.** Invite Ben's email to a third delivery and open the link on Ben's signed-in page. The region `加入「<third title>」` contains `你现在登录的是 <Ben's email>。`. Its `加入交付` button opens the room.
- **Join as a guest.** Sign a person up with a team of their own on their page with `dana.request.post("/api/signup", { data: { email, displayName: "Dana", password, orgName } })` (201), invite that email to Operator's delivery, and open the link on that page. `加入交付` opens the room, and the navigation `交付` lists the delivery under the heading `其他团队的交付`.
- **Close an owner's link.** Ben creates a delivery with `ben.request.post("/api/deliveries", { data: { title } })` and owns it. He invites `carol.<stamp>@example.com` and `operator@example.com` over HTTP with `ben.request`. Operator accepts with `request.post("/api/invites/<operator token>/accept", { data: {} })`, which answers 200. Ben opens `邀请成员` in that room. Operator adds an agent on the server with `request.post("/api/deliveries/<id>/agents", { data: { handle: "claude", displayName: "Claude", model: "claude-haiku-5-5", host: { kind: "server" } } })`, which answers 201. Ben's still-open dialog, given a new email and `生成邀请链接`, alerts `请联系交付所有者邀请。有服务器 Agent 时，仅管理员可邀请。`. After `取消`, Ben has no `邀请成员` button, and his `成员（3）` list contains `已有服务器 Agent，仅管理员可邀请。你发出的未用链接已失效。`. Carol's link on a new page shows the level 1 heading `邀请已过期`, contains `请联系邀请人重新生成链接。`, names neither the title, `Ben`, nor Carol's email, and has the link `回到首页`. `GET /api/invites/<Carol's token>` answers `{ "state": "expired" }`. Operator, a team `owner`, still sees `邀请成员` in that room.
- **Open another person's link.** Open a link that Operator made over HTTP for `carol.<stamp>@example.com` to the first delivery, on Ben's signed-in page. Operator's links stay open, unlike Carol's link to Ben's delivery. The region `这个邀请发给了另一个邮箱` contains `当前账号为 <Ben's email>，请退出后用 <Carol's email> 创建账号，加入「<title>」。` (`登录` instead of `创建账号` when Carol has an account), and has the link `回到首页`. Its `退出登录` button switches in place to `加入「<title>」` with Carol's email (and a `名字` field when Carol has no account, or sign-in when the invited email already has an account). That button signs Ben out of that page, and `ben.request.get("/api/deliveries")` then answers 401, so run this step after every step that uses `ben`.
- **Open a broken link or failed load.** Call `invitee.goto("/invite/inv_not-a-real-token")`. Because it fails token-format validation client-side, it renders `找不到这个邀请` with `请向交付的所有者要一个新的邀请链接。` immediately, without calling `/api/invites/*`, and with the link `回到首页`. A well-formed unknown token (`inv_` plus 43 `A`s) calls the server and shows the same page on 404. Routing `**/api/invites/*` to HTTP 500 with that well-formed token shows `载入邀请失败` and a `重试` button, and unrouting and clicking `重试` transitions to `找不到这个邀请`.
- **Proof.** Call `evidence()` on the dialog with the link, on each invite page, and on the room after joining. `pupa-verify timeline <delivery id>` shows `member.joined human @ben member` after `#1 member.joined human @operator owner`.

## Gotchas

- Open invite links on the invitee's page, never on `page`. On `page` a link for another email shows the wrong-account step, and its `退出登录` ends Operator's saved session.
- The page picks its step from the session and the email. An email that already has an account gets the sign-in step, the invited account signed in gets `加入交付`, and any other signed-in account gets the wrong-account step.
- The server expires an invite after 7 days by its own clock. Inside a journey, an expired invite comes from adding an agent on the server, which closes the open links of every inviter who may not run server agents in that team. Operator's own links stay open.
- Without an agent on the server, only the owner can invite. Team standing is not consulted. Once a server agent joins, any room member who is a team `owner` or `admin` of the delivery's team can invite, and an owner who is a team `member` cannot.
- Signing up through a delivery invite also makes the new user a `member` of the delivery's team (`默认团队` in `pupa-verify`), which is why Ben can subsequently create deliveries via `POST /api/deliveries`. Accepting a delivery invite with an existing account from another team joins only the delivery, not the team.
- If `navigator.clipboard.writeText` rejects, the copy button tries a selection copy (`data-state="copied"` / `已复制` if it works, `data-state="failed"` / `复制失败` if both fail). The copy step grants clipboard permission, so it takes the first path.
- If the inviter loses permission while the dialog is open (403 `forbidden`), the dialog alerts `请联系交付所有者邀请。有服务器 Agent 时，仅管理员可邀请。`. On the invite page, if sign-up races with an account created for that email (`email_taken`) or an invite closing (`invite_not_usable`), the page re-fetches and switches in place to sign-in or used/expired while keeping the error visible.
- The handle comes from the name, so `Ben` joins as `@ben`.
