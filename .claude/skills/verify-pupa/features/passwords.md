# Change and reset a password

A signed-in person changes their own password in `修改密码`. An administrator who is told that someone forgot their password resets it in `用户`, and hands the temporary password over in person. Pupa sends no email.

## Sub-features

- `password-change` changes the signed-in person's password and ends their sessions everywhere else, keeping this one.
- `password-wrong-current` refuses a wrong current password beside the form and keeps the session.
- `users-list` shows an administrator every account on the server, with `（你）` and `管理员` marks.
- `users-reset` resets another account's password after a confirmation, shows the temporary password once, and ends that person's sessions.
- `users-admin-only` gives the `用户` button and the user list to the administrator only.

## How to get to it (user POV)

- Choose `修改密码` in the `当前账号` section of the sidebar.
- As the administrator, choose `用户` in the same section.

## Driving it with pupa-verify

Preconditions:

- Ben has an account and his own page `ben`, as [the index](./README.md) describes, with the password `ben-password`.
- A page with no session for signing in again: `const visitor = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`.

In every step `account` is the page's `getByRole("region", { name: "当前账号" })`, `change` is `ben.getByRole("dialog", { name: "修改密码" })`, and `users` is `page.getByRole("dialog", { name: "用户" })`.

- **Open 修改密码.** Call `ben.getByRole("region", { name: "当前账号" }).getByRole("button", { name: "修改密码" }).click()`. `change` has the fields `当前密码` and `新密码`, and its `修改密码` button is disabled until both have text.
- **Refuse a wrong current password.** Fill `当前密码` with `wrong-password` and `新密码` with `ben-new-password`, then click `change.getByRole("button", { name: "修改密码" })`. `change.getByRole("alert")` reads `当前密码不对。`, and Ben is still signed in.
- **Refuse a short password.** Fill `新密码` with `short` and submit. The alert reads `密码要有 8 到 200 个字符。`.
- **Change it.** Fill `当前密码` with `ben-password` and `新密码` with `ben-new-password`, then submit. `change.getByRole("status")` reads `密码已经改好了。你在其他浏览器和设备上的登录都已退出，这里仍然登录着。`. Click `完成`. Signing in on `visitor` with `ben-password` shows `邮箱或密码不对。`, and with `ben-new-password` works.
- **Find no 用户 as a member.** `ben.getByRole("region", { name: "当前账号" }).getByRole("button", { name: "用户", exact: true })` has count 0. `ben.request.get("/api/users")` answers 403.
- **List the users.** Call `page.getByRole("region", { name: "当前账号" }).getByRole("button", { name: "用户", exact: true }).click()`. `users.getByRole("list", { name: "用户" }).getByRole("listitem")` has one item for each account. Operator's row contains `（你）` and `管理员` and has no reset button. `benRow = users.getByRole("listitem").filter({ hasText: <Ben's email> })` has the button `重置 Ben 的密码`.
- **Reset Ben's password.** Click `重置 Ben 的密码`. `benRow` contains `重置后，Ben的旧密码立即失效`. Click `benRow.getByRole("button", { name: "确认重置" })`. `benRow.getByRole("textbox", { name: "Ben 的临时密码" })` holds a 16-character value, and `benRow` contains `临时密码只显示这一次`. After `ben.reload()`, `ben` shows the `登录 Pupa` form, because the reset ended Ben's sessions.
- **See it only once.** Click `我已记下`. The textbox has count 0 and `重置 Ben 的密码` is back.
- **Sign in with it.** On `visitor`, sign in with Ben's email and the temporary password. The account area shows `Ben`. Change it with `修改密码` as above.
- **Proof.** Call `evidence()` on `change` with the alert and after the change, on `users` with the temporary password, and on `visitor` after its sign-in.

## Gotchas

- A reset or a change of Operator's password breaks the tool's own sign-in, which uses `operator-password`. Change Ben's, or stop the instance after the journey. Operator's own row has no reset button.
- A wrong current password counts as a failed check for that email, the same count sign-in uses, as [Sign in and out](./sign-in.md) describes.
- The temporary password appears in the screenshot and the ARIA snapshot of the step that shows it. It stops working when `pupa-verify stop` deletes the instance.
