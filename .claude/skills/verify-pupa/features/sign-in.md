# Sign in and out

A person signs in to the server with an email and a password, works under that account, and signs out. Anyone can sign up a new team from the sign-in form unless the server runs with `PUPA_ORG_SIGNUP=closed`. Everyone else gets an account through an invite.

## Sub-features

- `auth-sign-in` shows the `登录` form to a visitor with no session on ordinary routes including `/`, `/o/…`, and `/d/…` (not `/invite/…` or `/join/…`, which use the invite page), and opens that route after sign-in. With sign-up open, the form's foot reads `有邀请链接可直接加入` beside a `创建团队` button. With sign-up closed, it reads `注册仅限邀请，请联系交付所有者或管理员。` and has no such button.
- `auth-wrong` refuses a malformed email with `请输入有效的邮箱地址。` before sending anything, and a wrong password or an unknown email with `邮箱或密码不对。`.
- `auth-slow` makes each sign-in for an email wait 1, 2, 4, then 8 seconds after 5 failures within 10 minutes, and the form says it is checking. Nothing locks.
- `auth-sign-out` ends the session, resets the client's account diagnostics, and returns to the sign-in form, which a reload keeps. While signing out is in flight, the button shows `正在退出…`; on failure, `账号菜单` stays open with `没能退出：<error>`.
- `auth-session-ends` returns a page to the sign-in form on the same URL. Sidebar `退出登录` tells the other tabs of this browser at once (and signing in broadcasts sign-in too), so each tab updates on its own URL without a reload. A session ended without that broadcast, including by `request.post("/api/logout")`, also closes the room's event stream (and any `401 unauthenticated` API response or returning to a hidden tab re-checks the session), so an open room shows the form within a few seconds without any action.
- `auth-signup` opens the `创建团队` form from the sign-in card (`团队名称`, `邮箱`, `名字`, `密码`, submit `创建团队并进入`), which creates the account and its team and opens `/o/<team id>`. Its `登录` link returns to the sign-in form. See [Teams and orgs](./teams.md) for the team itself.
- `auth-unreachable` shows `连不上 Pupa` with `重试` and `复制诊断信息` when `GET /api/session` fails or times out after 10 seconds. `重试` loads it again.

## How to get to it (user POV)

- Open a non-invite route of the instance without a session cookie.
- On the sign-in form, choose `创建团队` to sign up a new team.
- Open the account row at the bottom of the sidebar, then choose `退出登录`.
- Sign out from the sidebar in one tab. The other tabs show the form at once. Or end the session without that button, and an open room shows the form by itself.

## Driving it with pupa-verify

Preconditions:

- A visitor page in its own context: `const visitor = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage()`. Its sign-in and sign-out leave Operator's saved session alone.
- The room-link steps need a delivery that Operator owns.

In every step `card` is `visitor.getByRole("region", { name: "登录" })`, `account` is `visitor.getByRole("region", { name: "当前账号" })`, and signing in means filling `visitor.getByLabel("邮箱")` and `visitor.getByLabel("密码")`, then clicking `card.getByRole("button", { name: "登录", exact: true })`.

- **See the form.** Call `visitor.goto("/")`. `card` is visible, with the level 1 heading `登录`. Self-serve team sign-up is open in both scripted and live mode, so `card` contains `有邀请链接可直接加入` and a `创建团队` button. The `登录` button (`{ name: "登录", exact: true }`) is disabled until both fields have text.
- **See closed sign-up, client only.** Call `visitor.route("**/api/session", (route) => route.fulfill({ json: { state: "anonymous", orgSignup: false } }))`, then `visitor.goto("/")`. `card` has no `创建团队` button and contains `注册仅限邀请，请联系交付所有者或管理员。`. Unroute afterwards.
- **Reject a malformed email.** Sign in with the email `operator`. `card.getByRole("alert")` reads `请输入有效的邮箱地址。`.
- **Reject wrong credentials.** Sign in as `operator@example.com` with a wrong password. `card.getByRole("alert")` reads `邮箱或密码不对。`. An email with no account gets the same text.
- **Sign in.** Sign in as `operator@example.com` with `operator-password`. The closed row's button has the accessible name `Operator` and hides `operator@example.com`. Click `account.getByRole("button", { name: "Operator" })` to open `menu = visitor.getByRole("dialog", { name: "账号菜单" })`. `menu` contains `operator@example.com` and the `外观` theme picker (`group` `外观`), and `menu.getByRole("button")` reads `我的机器`, `复制诊断信息`, `修改密码`, and `退出登录` in that order.
- **Sign out.** Open a second tab in the same context (`other = await visitor.context().newPage()`) and navigate it to `/d/<delivery id>` so the room is open there. On `visitor`, open `menu` if closed and click `menu.getByRole("button", { name: "退出登录" })`. `card` is visible on `visitor` and its URL is `/`. `other` shows `card` too, staying on `/d/<delivery id>`. After `visitor.reload()`, `card` is still visible. Close `other`.
- **Open a room link without a session.** Call `visitor.goto("/d/<delivery id>")`. `card` is visible and the URL stays `/d/<delivery id>`. After signing in, the level 1 heading is the delivery's title.
- **End the session elsewhere.** With the room open and its event stream connected (`GET /api/deliveries/<delivery id>/events` answered 200), call `visitor.request.post("/api/logout", { data: {} })` and expect status 204. Without any action, `card` appears within 15 seconds and the URL stays `/d/<delivery id>`. Signing in again opens the same room.
- **Sign up a team.** On a fresh visitor page, click `card.getByRole("button", { name: "创建团队" })`. `signup = visitor.getByRole("region", { name: "创建团队" })` shows `团队名称`, `邮箱`, `名字` (`getByLabel("名字", { exact: true })`), and `密码` (`getByLabel("密码", { exact: true })`). A password under 8 characters alerts `密码要有 8 到 200 个字符。`. With a unique team name, an unused email such as `ben.signin.<stamp>@example.com`, a name, and a valid password, `创建团队并进入` opens `/o/<team id>` signed in as that person. An email that already has an account alerts `这个邮箱已经有账号了，请登录。`.
- **Wait for a slow check.** Use the account just signed up (sign it out through its own `账号菜单`), or any unused email, and submit wrong passwords 6 times. Each attempt ends in `邮箱或密码不对。`, the first 5 at once and the 6th after about 1 second. The 7th waits about 2 seconds: the button reads `正在登录…` and `card.getByRole("status")` reads `正在核对密码，连续输错后最多需等 8 秒。`. With the account's correct password that 7th attempt signs in, proving nothing locks.
- **See a session-load failure, client only.** On a visitor page, call `visitor.route("**/api/session", (route) => route.abort())`, then load `/`. The level 1 heading is `连不上 Pupa` with `重试` and `复制诊断信息`. Unroute and click `重试`: `card` appears.
- **Proof.** Call `evidence()` on `card` with each alert, after sign-in, and after sign-out. `visitor.request.get("/api/session")` answers `{ state: "signed-in", user, orgSignup }` after sign-in (with `id`, `email`, and `displayName` inside `user`) and `{ state: "anonymous", orgSignup }` after sign-out.

## Gotchas

- The first account on a server is made through `创建团队`, like any other team sign-up. `launch` signs Operator up through `POST /api/signup` as `owner` of a team named `默认团队` with a generated id (read it from `request.get("/api/orgs")`). `POST /api/setup` answers 404 `not_found`. `e2e/first-run.setup.ts` covers the first visitor creating a team when `pnpm e2e` runs.
- Sign out only on `visitor`. A sign-out on `page`, or `request.post("/api/logout")`, ends Operator's saved session, and the specs after it in the same `drive` fail.
- `pupa-verify launch` drops `PUPA_ORG_SIGNUP` from your shell, and sign-up is open by default, so both scripted and live mode run with `orgSignup: true`. Closed sign-up is reachable only by faking `/api/session` in the page.
- Each team sign-up adds a team to the shared instance. Use a unique team name and email per journey.
- Limit wrong-password attempts against `operator@example.com` to one per journey. Failed checks for one email count for 10 minutes, a successful sign-in clears the count, and Operator's own sign-in (including the tool's automatic one) would slow down too.
- The status text shows only while a check takes longer than 1 second, so assert it on the 7th attempt or later. Give those steps an `expect` timeout above 8 seconds when you go past the 7th.
- On auth forms, expected validation errors (`invalid_credentials`, `email_taken`, malformed email, short password) show only the `role="alert"` message, while unexpected/server errors (such as `429 too_many_attempts`, which reads `等待核对的密码太多了，请稍等片刻再试。`, 5xx, or network errors) also append an inline `复制诊断` button.
- Direct HTTP calls (`request.*`, `visitor.request.*`) require the `x-pupa-contract` header; `playwright.config.ts` sets it automatically on `request` and `browser.newContext()`. Any standalone `request.newContext()` call must pass `versionHeaders("web")`.
