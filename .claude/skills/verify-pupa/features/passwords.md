# Change a password

A signed-in person changes their own password in `修改密码`. Pupa sends no email and has no administrator reset: a person who forgot their password cannot recover it in the app.

## Sub-features

- `password-change` changes the signed-in person's password and ends their sessions everywhere else, keeping this one.
- `password-wrong-current` refuses a wrong current password beside the form and keeps the session.
- `password-too-short` refuses a new password shorter than 8 characters in the form, without sending it.
- `password-slow-check` explains the wait when repeated wrong current passwords slow the check down.

## How to get to it (user POV)

- Open the account row at the bottom of the sidebar, then choose `修改密码`.

## Driving it with pupa-verify

Preconditions:

- Ben has an account and his own page `ben`, as [the index](./README.md) describes, with the password `ben-password`. Give him a fresh email so the slowed check starts from zero failures.
- A page with no session for signing in again: `const visitor = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`.

In every step `account` is the page's `getByRole("region", { name: "当前账号" })` and `change` is `ben.getByRole("dialog", { name: "修改密码" })`. While the menu is closed, `account.getByRole("button")` is the account row. Click it before choosing an action.

- **Open 修改密码.** Call `account.getByRole("button").click()`. `ben.getByRole("dialog", { name: "账号菜单" }).getByRole("button")` reads `我的机器`, `复制诊断信息`, `修改密码`, `退出登录`. Click `修改密码`. `change` has the fields `当前密码` and `新密码` (described by `至少 8 个字符。`), `取消`, and a `修改密码` button disabled until both have text (reading `正在修改…` while in flight).
- **Refuse a wrong current password.** Fill `当前密码` with `wrong-password` and `新密码` with `ben-new-password`, then click `change.getByRole("button", { name: "修改密码" })`. `change.getByRole("alert")` reads `当前密码不对。`, and Ben is still signed in. `POST /api/password` answers 401 with the code `invalid_credentials`.
- **See the slowed check.** Submit the wrong current password until it has failed 6 times in a row. The 7th submission waits 2 seconds. After 1 second, `change.getByRole("status")` reads `正在核对当前密码，连续输错后最多需等 8 秒。` and the button reads `正在修改…`. Wait for `POST /api/password` to answer before each next submission, because every wrong try shows the same alert.
- **Refuse a short password.** Fill `当前密码` with `ben-password` and `新密码` with `short`, then submit. The alert reads `密码要有 8 到 200 个字符。`, no request is sent, and `至少 8 个字符。` is hidden while the alert shows.
- **Change it.** Before changing the password, sign `visitor` in as Ben (`登录` form, `ben-password`) so Ben holds a second live session. On `ben`, fill `当前密码` with `ben-password` and `新密码` with `ben-new-password`, then submit. After the slowed checks above this waits about 4 seconds. `change.getByRole("status")` reads `密码已修改，其他设备和浏览器均已退出登录。`. Click `完成`. After `ben.reload()`, Ben is still signed in; after `visitor.reload()`, `visitor.getByRole("region", { name: "登录" })` is visible. Signing in on `visitor` (`{ name: "登录", exact: true }`) with `ben-password` shows `邮箱或密码不对。`, and with `ben-new-password` works.
- **Proof.** Call `evidence()` on `ben` with the wrong-password alert, the slowed-check status, and after the change, and on `visitor` after its sign-in.

## Gotchas

- A change of Operator's password breaks the tool's own sign-in, which uses `operator-password`. Change Ben's, or stop the instance after the journey.
- A wrong current password counts as a failed check for that email, the same count sign-in uses, as [Sign in and out](./sign-in.md) describes. A successful check clears it.
- There is no administrator reset: `GET /api/users` answers 404. Revoking a machine happens only in the owner's own `我的机器`, as [Run an agent on a machine](./run-on-a-machine.md) describes.
