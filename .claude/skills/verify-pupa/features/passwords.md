# Change and reset a password

A signed-in person changes their own password in `修改密码`. A platform administrator who is told that someone forgot their password resets it in `用户` (which lists every account across all teams on the server), and hands the temporary password over in person. Pupa sends no email. When the account may have been used by someone else, the platform administrator also revokes all of its machines in `用户`.

## Sub-features

- `password-change` changes the signed-in person's password and ends their sessions everywhere else, keeping this one.
- `password-wrong-current` refuses a wrong current password beside the form and keeps the session.
- `users-list` shows the platform administrator every account across all teams on the server, with `（你）` and `管理员` marks.
- `users-reset` resets another account's password after a confirmation, shows the temporary password once, and ends that person's sessions.
- `users-revoke-machines` revokes every machine of another account after a confirmation and says how many. The machine programs exit, active runs fail as `machine-revoked`, and the agents on those machines stay in their rooms marked `已撤销`, where nobody can `@` them.
- `users-admin-only` restricts the `用户` button, the user list, and both actions to the platform administrator (`isAdmin: true`) only — team `owner`s and team `admin`s cannot open `用户` or call `/api/users*`.

## How to get to it (user POV)

- Open the account row at the bottom of the sidebar, then choose `修改密码`.
- As the administrator, open the same row, then choose `用户`.

## Driving it with pupa-verify

Preconditions:

- Ben has an account and his own page `ben`, as [the index](./README.md) describes, with the password `ben-password`.
- A page with no session for signing in again: `const visitor = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`.

In every step `account` is the page's `getByRole("region", { name: "当前账号" })`, `change` is `ben.getByRole("dialog", { name: "修改密码" })`, and `users` is `page.getByRole("dialog", { name: "用户" })`. While the menu is closed, `account.getByRole("button")` is the account row. Click it before choosing an action. A closed menu hides every action, including an administrator's `用户`, so count `用户` only while the menu is open.

- **Open 修改密码.** Call `account.getByRole("button").click()`, then `ben.getByRole("dialog", { name: "账号菜单" }).getByRole("button", { name: "修改密码" }).click()`. `change` has the fields `当前密码` and `新密码` (described by `至少 8 个字符。`), `取消`, and a `修改密码` button disabled until both have text (reading `正在修改…` while in flight; if a slow check takes over 1 second, a `role="status"` note explains the up-to-8-second backoff).
- **Refuse a wrong current password.** Fill `当前密码` with `wrong-password` and `新密码` with `ben-new-password`, then click `change.getByRole("button", { name: "修改密码" })`. `change.getByRole("alert")` reads `当前密码不对。`, and Ben is still signed in.
- **Refuse a short password.** Fill `新密码` with `short` and submit. The alert reads `密码要有 8 到 200 个字符。`.
- **Change it.** Before changing the password, sign `visitor` in as Ben (`POST /api/login` with `ben-password`) and open `/` so Ben holds a second live session. On `ben`, fill `当前密码` with `ben-password` and `新密码` with `ben-new-password`, then submit. `change.getByRole("status")` reads `密码已经改好了。你在其他浏览器和设备上的登录都已退出，这里仍然登录着。`. Click `完成`. After `ben.reload()`, Ben is still signed in; after `visitor.reload()`, `visitor` shows `登录 Pupa`. Signing in on `visitor` (`{ name: "登录", exact: true }`) with `ben-password` shows `邮箱或密码不对。`, and with `ben-new-password` works.
- **Find no 用户 as a non-platform-admin.** Open Ben's menu (`ben.getByRole("region", { name: "当前账号" }).getByRole("button").first().click()`). `ben.getByRole("dialog", { name: "账号菜单" }).getByRole("button", { name: "用户", exact: true })` has count 0. `ben.request.get("/api/users")`, `ben.request.post("/api/users/<benId>/password-reset", { data: {} })`, and `ben.request.post("/api/users/<benId>/machines/revoke", { data: {} })` all answer 403 (a team `owner` or team `admin` without platform admin status gets 403 too).
- **List the users.** On Operator's `page`, click `page.getByRole("region", { name: "当前账号" }).getByRole("button").first()`, then `page.getByRole("dialog", { name: "账号菜单" }).getByRole("button", { name: "用户", exact: true })`. `users.getByRole("list", { name: "用户" }).getByRole("listitem")` has one item for each account across all teams in creation order (Operator first; shows `正在载入用户…` while loading and `没能载入用户：<error>` on failure). Operator's row contains `（你）` and `管理员` and has no buttons. `benRow = users.getByRole("listitem").filter({ hasText: <Ben's email> })` has `重置 Ben 的密码` and `撤销 Ben 的机器`.
- **Reset Ben's password.** Click `重置 Ben 的密码`. `benRow` contains `重置后，Ben的旧密码立即失效` (**no space** after `Ben`, unlike the revoke confirmation below), `取消`, and `确认重置`, while `撤销 Ben 的机器` is hidden. Click `benRow.getByRole("button", { name: "确认重置" })` (`正在重置…` while pending). `benRow.getByRole("textbox", { name: "Ben 的临时密码" })` holds a 16-character value with a `复制临时密码` button, and `benRow` contains `临时密码只显示这一次`. After `ben.reload()`, `ben` shows the `登录 Pupa` form, because the reset ended Ben's sessions.
- **See it only once.** Click `我已记下`. The textbox has count 0 and `重置 Ben 的密码` is back.
- **Sign in with it.** The reset also ended Ben's session on `visitor`, so call `visitor.reload()` first. Sign in with Ben's email and the temporary password using `getByRole("button", { name: "登录", exact: true })`. The account area shows `Ben`. Change it in `visitor.getByRole("dialog", { name: "修改密码" })`, the same way as above.
- **Proof.** Call `evidence()` on `change` with the alert and after the change, on `users` with the temporary password, and on `visitor` after its sign-in.

To revoke Ben's machines in the same journey, continue with `visitor` (or sign `ben` back in after the password reset above), then give Ben a running machine and an agent on it, as [Run an agent on a machine](./run-on-a-machine.md) describes: a machine `Ben 的笔记本` started with `pupa-verify machine`, whose printed pid is `pid`, and an agent `Ben 的 Claude` with the handle `@ben-claude` on it, in a room that Operator and Ben share.

- **Revoke Ben's machines.** Open `users`. Operator's row has no buttons. `benRow` has the button `撤销 Ben 的机器`. Click it. `benRow` contains `撤销后，Ben 名下所有机器的令牌立即失效，正在运行的机器程序会退出。放在这些机器上的 Agent 还留在交付里，但不能再 @ 它们。TA 要重新添加机器，再添加一个放在新机器上的 Agent。这一步不能撤回。`, and `重置 Ben 的密码` is hidden. Click `benRow.getByRole("button", { name: "确认撤销" })`. `benRow.getByRole("status")` reads `已撤销 Ben 的 1 台机器。`. Click `知道了`.
- **See the machine program exit.** Within a few seconds `process.kill(pid, 0)` throws `ESRCH`. The program's `machine.log` contains `rejected this machine token`.
- **See the machine gone.** Ben's `我的机器` contains `还没有机器`.
- **Mention the agent on the revoked machine.** The hint is `「Ben 的笔记本」已经撤销，这个 Agent 不能再运行了。请添加一个放在别的机器上的 Agent。`. On `ben`, click `成员（3）`. The agent is still there: in `ben.getByRole("dialog", { name: "成员" }).getByRole("list", { name: "Agent" })`, the row with `@ben-claude` has the badge `已撤销`, whose `title` is the hint. Fill `消息` with `@ben-claude`. `ben.getByRole("list", { name: "还不能提及" })` contains `@ben-claude` and the hint. Fill `消息` with `@ben-claude 还在吗`. `发送` is disabled, and `消息` has the hint as its accessible description. `ben.request.post("/api/deliveries/<id>/messages", { data: { body: "@ben-claude 还在吗" } })` answers 409 with the code `program_not_ready`, and the timeline does not contain `还在吗`.
- **Revoke with none left.** Click `撤销 Ben 的机器` and `确认撤销` again. The status reads `Ben 名下没有机器，没有可撤销的。`.
- **Proof.** Call `evidence()` on `page` with the confirmation and with the count, and on `ben` with the refused draft. `pupa-verify timeline <delivery id>` has no `message.posted` for `@ben-claude 还在吗` and no `run.queued` after the revocation.

## Gotchas

- A reset or a change of Operator's password breaks the tool's own sign-in, which uses `operator-password`. Change Ben's, or stop the instance after the journey. Operator's own row has no reset or revoke button in the UI (Operator revokes their own machines in `我的机器`), though the server endpoint itself accepts Operator's id — do not call `POST /api/users/<operatorId>/password-reset` on a shared instance.
- All JSON `/api/*` writes (every non-GET route except binary image/artifact/blob uploads) require `content-type: application/json`, so Playwright `request.post(...)` calls to `/password-reset` and `/machines/revoke` must pass `{ data: {} }`.
- A wrong current password counts as a failed check for that email, the same count sign-in uses, as [Sign in and out](./sign-in.md) describes.
- The temporary password appears in the screenshot and the ARIA snapshot of the step that shows it. It stops working when `pupa-verify stop` deletes the instance.
