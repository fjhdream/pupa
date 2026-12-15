# Sign in and out

A person signs in to the server with an email and a password, works under that account, and signs out. The first account is the administrator. Everyone else gets an account through an invite, or, only on a server started with `PUPA_ORG_SIGNUP=open`, by signing up a new team from the sign-in form.

## Sub-features

- `auth-sign-in` shows the `登录 Pupa` form to a visitor with no session on ordinary routes including `/`, `/o/…`, and `/d/…` (not `/invite/…` or `/join/…`, which use the invite page), and opens that route after sign-in.
- `auth-wrong` refuses a wrong password or an unknown email with `邮箱或密码不对。`.
- `auth-slow` makes each sign-in for an email wait 1, 2, 4, then 8 seconds after 5 failures within 10 minutes, and the form says it is checking. Nothing locks.
- `auth-sign-out` ends the session, resets the client's account diagnostics, and returns to the sign-in form, which a reload keeps. While signing out is in flight, the button shows `正在退出…`; on failure, `账号菜单` stays open with `没能退出：<error>`.
- `auth-session-ends` returns a page to the sign-in form on the same URL. Sidebar `退出登录` tells the other tabs of this browser at once (and signing in broadcasts sign-in too), so each tab updates on its own URL without a reload. A session ended without that broadcast, including by `request.post("/api/logout")`, also closes the room's event stream (and any `401 unauthenticated` API response or returning to a hidden tab re-checks the session), so an open room shows the form within a few seconds without any action.
- `auth-first-run` shows `创建管理员账号` on a server with no accounts. When other computers can reach the server, it also asks for the `设置码` that the server log prints. A launched instance shows neither. If `GET /api/session` fails to load, the auth page shows `连不上 Pupa` with `重试` and `复制诊断信息`.

## How to get to it (user POV)

- Open a non-invite route of the instance without a session cookie.
- Open the account row at the bottom of the sidebar, then choose `退出登录`.
- Sign out from the sidebar in one tab. The other tabs show the form at once. Or end the session without that button, and an open room shows the form by itself.

## Driving it with pupa-verify

Preconditions:

- A visitor page in its own context: `const visitor = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Its sign-in and sign-out leave Operator's saved session alone.
- The room-link steps need a delivery that Operator owns.

In every step `card` is `visitor.getByRole("region", { name: "登录 Pupa" })`, `account` is `visitor.getByRole("region", { name: "当前账号" })`, and signing in means filling `visitor.getByLabel("邮箱")` and `visitor.getByLabel("密码")`, then clicking `card.getByRole("button", { name: "登录", exact: true })`.

- **See the form.** Call `visitor.goto("/")`. `card` is visible. A scripted instance runs `e2e/serve.ts`, which takes sign-ups (`orgSignup: true`), so `card` contains `也可以打开别人发给你的邀请链接加入` and a `创建团队` button (see [Teams and orgs](./teams.md) for the team sign-up flow). A live instance takes none (`orgSignup: false`), so `card` contains `打开邀请链接就能创建账号并加入` and no such button. The `登录` button (`{ name: "登录", exact: true }`) is disabled until both fields have text.
- **Reject a malformed email.** Sign in with the email `operator`. `card.getByRole("alert")` reads `请输入有效的邮箱地址。`.
- **Reject wrong credentials.** Sign in as `operator@example.com` with a wrong password. `card.getByRole("alert")` reads `邮箱或密码不对。`. An email with no account gets the same text.
- **Sign in.** Sign in as `operator@example.com` with `operator-password`. The closed row's button has the accessible name `Operator` (its DOM `textContent` starts with the avatar monogram `O`, so match by `getByRole("button", { name: "Operator" })` or `toContainText`, not `toHaveText`) and hides `operator@example.com`. Click `account.getByRole("button", { name: "Operator" })` to open `menu = visitor.getByRole("dialog", { name: "账号菜单" })`. `menu` contains `operator@example.com`, the `外观` theme picker, and the buttons `我的机器`, `用户`, `复制诊断信息`, `修改密码`, and `退出登录` in that order.
- **Sign out.** Open a second tab in the same context (`other = await visitor.context().newPage()`) and navigate it to `/d/<delivery id>` so the room is open there. On `visitor`, open `menu` if closed and click `menu.getByRole("button", { name: "退出登录" })`. `card` is visible on `visitor` and its URL is `/`. `other` shows `card` too, staying on `/d/<delivery id>`. After `visitor.reload()`, `card` is still visible. Close `other`.
- **Open a room link without a session.** Call `visitor.goto("/d/<delivery id>")`. `card` is visible and the URL stays `/d/<delivery id>`. After signing in, the level 1 heading is the delivery's title.
- **End the session elsewhere.** With the room open, call `visitor.request.post("/api/logout", { data: {} })` and expect status 204. Without any action, `card` appears within 15 seconds and the URL stays `/d/<delivery id>`. Signing in again opens the same room.
- **Wait for a slow check.** Create a throwaway invited account (or use an unused email such as `slow.<stamp>@example.com`), and submit wrong passwords 6 times. Each attempt ends in `邮箱或密码不对。`, the first 5 at once and the 6th after about 1 second. On the 7th, which waits about 2 seconds, the button reads `正在登录…` and `card.getByRole("status")` reads `Pupa 正在核对密码。同一个邮箱连续输错几次后，每次核对最多要等 8 秒。` before the alert returns. With a real throwaway account, signing in on the 8th attempt with its correct password succeeds, proving nothing locks.
- **See the setup code field and session-load failure, client only.** On a new visitor page, call `visitor.route("**/api/session", (route) => route.fulfill({ json: { state: "setup", needsCode: true, orgSignup: false } }))`, then `visitor.goto("/")`. The level 1 heading is `创建管理员账号`, the page contains `server.setup_code`, and `visitor.getByLabel("设置码")` is visible. `创建并进入` stays disabled until `设置码`, `邮箱`, `名字`, and `密码` all have text. Do not submit it. Unroute and abort `**/api/session` on reload: the heading is `连不上 Pupa` with `重试` and `复制诊断信息`.
- **Proof.** Call `evidence()` on `card` with each alert, after sign-in, and after sign-out. `visitor.request.get("/api/session")` answers `{ state: "signed-in", user, mode: "shared", orgSignup }` after sign-in (with `email` and `isAdmin` inside `user`) and `{ state: "anonymous", mode: "shared", orgSignup }` after sign-out.

## Gotchas

- `创建管理员账号` appears only on a server with no accounts. `launch` creates Operator before it returns, so `request.post("/api/setup", …)` on a launched instance answers 409 with the code `setup_done`. `e2e/first-run.setup.ts` covers the screen when `pnpm e2e` runs. A real setup code exists only on a server that listens beyond loopback or has `PUPA_PUBLIC_URL`, which a launched instance never does.
- Sign out only on `visitor`. A sign-out on `page`, or `request.post("/api/logout")`, ends Operator's saved session, and the specs after it in the same `drive` fail.
- `pupa-verify launch` drops `PUPA_ORG_SIGNUP` from your shell, so scripted mode always runs with `orgSignup: true` and live mode always runs with `orgSignup: false`.
- Local mode (`pnpm local`, showing `用启动链接打开 Pupa` and signing in via `/enter?key=…`) is unreachable under `pupa-verify` and covered by `e2e/local.spec.ts`.
- Failed checks for one email count for 10 minutes, and a successful sign-in clears the count. The status text shows only while a check takes longer than 1 second, so assert it on the 7th attempt or later. Give those steps an `expect` timeout above 8 seconds.
- On auth forms, expected validation errors (`invalid_credentials`, `setup_done`, malformed email, short password) show only the `role="alert"` message, while unexpected/server errors (such as `403` wrong setup code, `429`, 5xx, or network errors) also append an inline `复制诊断` button.
- Direct HTTP calls (`request.*`, `visitor.request.*`) require the `x-pupa-contract` header; `playwright.config.ts` sets it automatically on `request` and `browser.newContext()`. Any standalone `request.newContext()` call must pass `versionHeaders("web")`.
