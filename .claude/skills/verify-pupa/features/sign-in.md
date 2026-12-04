# Sign in and out

A person signs in to the server with an email and a password, works under that account, and signs out. The first account is the administrator. Everyone else gets an account through an invite, or, only on a server started with `PUPA_ORG_SIGNUP=open`, by signing up a new team from the sign-in form.

## Sub-features

- `auth-sign-in` shows the `登录 Pupa` form to a visitor with no session on ordinary routes (not `/invite/…`, which uses the invite page), and opens that route after sign-in.
- `auth-wrong` refuses a wrong password or an unknown email with `邮箱或密码不对。`.
- `auth-slow` makes each sign-in for an email wait 1, 2, 4, then 8 seconds after 5 failures within 10 minutes, and the form says it is checking. Nothing locks.
- `auth-sign-out` ends the session and returns to the sign-in form, which a reload keeps.
- `auth-session-ends` returns a page to the sign-in form on the same URL. Sidebar `退出登录` tells the other tabs of this browser at once, and each shows the form on its own URL without a reload. A session ended without that broadcast, including by `request.post("/api/logout")`, also closes the room's event stream, so an open room shows the form within a few seconds without any action.
- `auth-first-run` shows `创建管理员账号` on a server with no accounts. When other computers can reach the server, it also asks for the `设置码` that the server log prints. A launched instance shows neither.

## How to get to it (user POV)

- Open a non-invite route of the instance without a session cookie.
- Open the account row at the bottom of the sidebar, then choose `退出登录`.
- Sign out from the sidebar in one tab. The other tabs show the form at once. Or end the session without that button, and an open room shows the form by itself.

## Driving it with pupa-verify

Preconditions:

- A visitor page in its own context: `const visitor = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Its sign-in and sign-out leave Operator's saved session alone.
- The room-link steps need a delivery that Operator owns.

In every step `card` is `visitor.getByRole("region", { name: "登录 Pupa" })`, `account` is `visitor.getByRole("region", { name: "当前账号" })`, and signing in means filling `visitor.getByLabel("邮箱")` and `visitor.getByLabel("密码")`, then clicking `card.getByRole("button", { name: "登录", exact: true })`.

- **See the form.** Call `visitor.goto("/")`. `card` is visible. A scripted instance runs `e2e/serve.ts`, which takes sign-ups, so `card` contains `也可以打开别人发给你的邀请链接加入` and a `创建团队` button. A live instance takes none, so `card` contains `打开邀请链接就能创建账号并加入` and no such button. The `登录` button is disabled until both fields have text.
- **Reject a malformed email.** Sign in with the email `operator`. `card.getByRole("alert")` reads `请输入有效的邮箱地址。`.
- **Reject wrong credentials.** Sign in as `operator@example.com` with a wrong password. `card.getByRole("alert")` reads `邮箱或密码不对。`. An email with no account gets the same text.
- **Sign in.** Sign in as `operator@example.com` with `operator-password`. The closed row's button shows `Operator` and not `operator@example.com`. The email is in the region, hidden until the menu opens, so do not assert its absence on the region. Click `account.getByRole("button")` to open the menu. The menu contains `operator@example.com`.
- **Sign out.** With the menu open, call `account.getByRole("button", { name: "退出登录" }).click()`. If the menu is closed, click `account.getByRole("button")` first. `card` is visible and the URL is `/`. Another page of the same context that has a room open shows `card` too, on the room's URL. After `visitor.reload()`, `card` is still visible.
- **Open a room link without a session.** Call `visitor.goto("/d/<delivery id>")`. `card` is visible and the URL stays `/d/<delivery id>`. After signing in, the level 1 heading is the delivery's title.
- **End the session elsewhere.** With the room open, call `visitor.request.post("/api/logout", { data: {} })` and expect status 204. Without any action, `card` appears within 15 seconds and the URL stays `/d/<delivery id>`. Signing in again opens the same room.
- **Wait for a slow check.** Sign in 6 times as an email no journey uses, such as `slow.<stamp>@example.com`, with wrong passwords. Each attempt ends in `邮箱或密码不对。`, the first 5 at once and the 6th after about 1 second. On the 7th, which waits about 2 seconds, the button reads `正在登录…` and `card.getByRole("status")` reads `Pupa 正在核对密码。同一个邮箱连续输错几次后，每次核对最多要等 8 秒。` before the alert returns.
- **See the setup code field, client only.** On a new visitor page, call `visitor.route("**/api/session", (route) => route.fulfill({ json: { state: "setup", needsCode: true } }))`, then `visitor.goto("/")`. The level 1 heading is `创建管理员账号`, the page contains `server.setup_code`, and `visitor.getByLabel("设置码")` is visible. `创建并进入` stays disabled until `设置码`, `邮箱`, `名字`, and `密码` all have text. Do not submit it.
- **Proof.** Call `evidence()` on `card` with each alert, after sign-in, and after sign-out. `visitor.request.get("/api/session")` answers `{ state: "signed-in", user }` after sign-in, with the account's `email` and `isAdmin` inside `user`, and `{ state: "anonymous" }` after sign-out.

## Gotchas

- `创建管理员账号` appears only on a server with no accounts. `launch` creates Operator before it returns, so `request.post("/api/setup", …)` on a launched instance answers 409 with the code `setup_done`. `e2e/first-run.setup.ts` covers the screen when `pnpm e2e` runs. A real setup code exists only on a server that listens beyond loopback or has `PUPA_PUBLIC_URL`, which a launched instance never does.
- Sign out only on `visitor`. A sign-out on `page`, or `request.post("/api/logout")`, ends Operator's saved session, and the specs after it in the same `drive` fail.
- Failed checks for one email count for 10 minutes, and a successful sign-in clears the count. The status text shows only while a check takes longer than 1 second, so assert it on the 7th attempt or later. Give those steps an `expect` timeout above 8 seconds.
