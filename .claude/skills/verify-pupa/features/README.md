# Pupa verification map

This directory is the maintained source for verifying what a user can do in Pupa. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- `pupa-verify launch` printed a run id, and `pupa-verify doctor` passes.
- Drive only the instance your run launched. The operator's own server, by default on port 8787, holds real deliveries.
- `launch` signs up `Operator`, with the handle `@operator`, the email `operator@example.com`, and the password `operator-password`. That sign-up creates a team named `默认团队` with a generated id, and Operator is its `owner`. Read the id with `request.get("/api/orgs")`, then `.orgs[0].id`. The seeded `org_0000000000000000`, also named `默认团队`, exists but Operator is not in it. A new instance has no other account and no deliveries.
- Pupa has no platform administrator. Server agents are on for every instance, and a team `owner` or `admin` may place an agent on the server. Operator, as `owner`, may.
- Every journey starts signed in as Operator. `page` and the `request` fixture carry Operator's session cookie, saved in `.verify/<run>/admin.json`.
- Use scripted mode unless the feature file says live. Both modes allow self-serve team sign-up (`orgSignup: true`). Scripted instances shorten the machine disconnect grace window to 4 seconds; live instances use the 2-minute grace window. The desktop app (`e2e/desktop.spec.ts`) and Tailscale mesh mode (`pnpm mesh`) are outside `pupa-verify`.

## Driving conventions

- Each journey creates its own delivery with a title no other journey uses, so journeys can share an instance.
- Locate by role and accessible name. These handles recur in every recipe:
  - Sidebar: `page.getByRole("complementary")` when neither `文件预览 · …` nor `交付印本 · …` is open (both are also `complementary` at viewport `>= 1100px`), or `page.getByRole("navigation", { name: "交付" })` for the delivery list. Below `760px`, opening `打开交付列表` turns the sidebar into `page.getByRole("dialog", { name: "交付列表" })`. Deliveries are grouped under review-status headings `待确认`, `进行中`, and `已定稿` (`data-review="review|working|final"`). Main area: `page.getByRole("main")`.
  - Team: `page.getByRole("region", { name: "当前团队" })`. When the person can switch teams, list members, or create a team (Operator can do the last two), its button shows the active team name and opens `page.getByRole("dialog", { name: "团队菜单" })`, which holds `切换团队` links (when the user belongs to more than one team), `团队成员` (for a team `owner` or `admin`), and `创建团队` (when allowed). When none of those actions exist, the region shows the team name and no button.
  - Account: `page.getByRole("region", { name: "当前账号" })`. Its closed row is the only button. Its avatar is a hidden SVG mark with no text, so the button's accessible name and its text are both the display name, such as `Operator`. Click that button to open `page.getByRole("dialog", { name: "账号菜单" })`, which holds the name and email, `我的机器`, a divider, the one-row `外观` theme picker (`group` `外观` with radios `跟随系统`, `日间`, `夜间`), `复制诊断信息` (`button[data-diag-copy="menu"]`, carrying `data-silent-alert="true"` after an unacknowledged silent failure), a second divider, `修改密码`, and `退出登录`. The closed row shows neither the email nor those actions.
  - Room workbench: under the room header sit four controls. Three are mutually exclusive panels: `page.getByRole("button", { name: "讨论", exact: true })`, `page.getByRole("region", { name: "房间产物" })` (`交付文件`), and `page.getByRole("region", { name: "共享约定" })` (`完整约定` / `写一下`). The fourth, `page.getByRole("button", { name: "交付印本", exact: true })`, toggles the `交付印本 · <title>` colophon pane (`aria-expanded`). Beside the room `<h1>`, an optional `role="status"` badge shows `待确认` (`data-review="review"`) or, with `data-review="final"`, `已定稿 · 第 N 版` after edition N, `已定稿 · 同步中` while an edition is being finalized, or `已定稿` when no edition exists. Match the final badge with `toContainText("已定稿")`.
  - Timeline: `page.getByRole("log", { name: "交付动态" })`.
  - Message: `article[data-author="human"]` or `article[data-author="agent"]` in the timeline (`article[aria-label^="产物 "]` is a room artifact card, not a message; unloaded paged messages carry `data-loading="true"`).
  - Composer: `page.getByRole("textbox", { name: "消息" })`. Its placeholder reads `写消息…` while no agent can be mentioned.
  - Run group: `page.getByRole("region", { name: /^\d+ 个 Agent/ })`. It stays expanded while any run it holds is active (`queued`, `running`, `waiting`, `recovering`, or `resumed`), and also when a settled group contains a failed tool step. Otherwise it collapses its rows when every run has finished, failed, or been stopped. The region's accessible name includes the step count, such as `1 个 Agent · 1 完成 · 4 步`; for a single succeeded run with no failed step, the toggle button uses the compact title `已完成 · 4 步` (accessible name `1 个 Agent · 已完成 · 4 步`) when collapsed and `收起执行记录` (`1 个 Agent · 收起执行记录`) when expanded. A group whose one agent ran again reads `1 个 Agent · 第 2 次…`, such as `1 个 Agent · 第 2 次完成`. A finished run's reply and a failed run's `.run-conclusion` stay visible as siblings above `<section class="run">`. Open a collapsed group with `group.getByRole("button", { name: /^\d+ 个 Agent/ })` before reading a row.
  - Run card: `page.getByRole("region", { name: /^Claude 的运行/ })`, one row inside the group. Its `data-state` is `queued`, `running`, `waiting`, `recovering`, `resumed`, `succeeded`, `failed`, or `cancelled`.
  - Members: the room header's button `成员（N）`, where N counts people and agents. It shows a stack of avatars and the number; `成员（N）` is its accessible name, so locate it by role and name, not by text. It reads `成员（N，工作区同步异常）` while an agent's workspace has a sync error, so match `{ name: /^成员（/ }`. It opens one list named `成员` that holds people and agents. Each agent's workspace controls stay collapsed behind the button `工作区与同步（<name>）`. At viewport width `>= 1100px` (including `pupa-verify`'s `1280×820`) it toggles a docked rail (closing any open `文件预览` pane); below `1100px` it opens a popover. Both match `page.getByRole("dialog", { name: "成员" })`. At `650px` and below, `邀请成员` and `添加 Agent` move from the header into that popover.
  - File preview: opening a room artifact renders `文件预览 · <name> v<N>` as `complementary` at viewport `>= 1100px` (closing the member rail) and as a modal `dialog` below `1100px`.
- Wait on a state, such as `toHaveAttribute("data-state", "running")`. Fixed sleeps race the scripted agent.
- Set up a precondition that is not under test over HTTP with Playwright's `request` fixture (`playwright.config.ts` sends the required `x-pupa-contract` header automatically on `request` and `browser.newContext()`). `createRoomWithAgent` in `e2e/room.ts` shows the two calls. Every API write must carry `content-type: application/json`: a call with no body, such as `POST /api/invites/<token>/accept`, needs `{ data: {} }`, or it answers 400 `invalid_request`.
- Set up a second person in their own context. Invite them with `request.post("/api/deliveries/<delivery id>/invites", { data: { email } })`, which answers 201 with a `token`. Then sign them up on their own page:

  ```ts
  const ben = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage();
  await ben.request.post(`/api/invites/${token}/signup`, { data: { displayName: "Ben", password: "ben-password" } });
  await ben.goto("/d/<delivery id>");
  ```

  The sign-up answers 201, adds Ben to the delivery's team as a `member` (`默认团队` for Operator's default deliveries), and from then on `ben` and `ben.request` act as Ben, with the handle `@ben`. Call `ben.context().close()` at the end. `together.template.spec.ts` shows the same person joining through the invite page.
- Start a machine from a journey by running `pupa-verify machine --run=${process.env.PUPA_VERIFY_RUN}` (with optional repeatable `--mount <name>=<dir>`, `--dir <dir>`, and `--ready antigravity` / `--ready grok` in scripted mode) through `execFileSync` with the token as its standard input, ``{ input: `${token}\n` }``, as `together.template.spec.ts` does. Never put a token in arguments. It returns once the machine is connected, and its output names the machine's pid and workspaces root `dir`. `pupa-verify timeline <delivery id>` runs from a journey the same way, so a journey can assert the stored events.
- The scripted agent is defined in `e2e/runners.ts` (mounted by `e2e/serve.ts`, which leaves team sign-up open unless it is started with `--org-signup closed`, and sets `disconnectGraceMs: 4_000`), with its texts and timings in `e2e/contract.ts`. It pauses 700 ms before each of its six step events, which the run card counts as `4 步`, and once more before the reply, so a run stays `running` for about 5 seconds. A message that contains one of the `#…` triggers in `e2e/contract.ts` (such as `#让它失败`, `#按住`, or `#跑验收`) gets a different script; each feature file names the triggers it uses. The scripted agent never hands work to another agent.

Keep Operator's saved session alive. Every spec in one `drive` shares it.

- Sign out, and open invite links for other emails, only on a page of its own context. A sign-out on `page`, including the one on the wrong-account invite page, or `request.post("/api/logout")`, ends the saved session. The specs after it in the same `drive` then start signed out. The next `drive`, `snapshot`, `rooms`, `timeline`, or `machine` writes `signed in again as operator@example.com` to standard error. `rooms --json` keeps a single JSON object on standard output.
- Sign up and sign in only through another person's page. A sign-up or sign-in through the `request` fixture replaces its cookie, and later `request` calls act as that person.
- After 5 failed password checks for one email within 10 minutes, each later check for it waits 1, 2, 4, then 8 seconds, until one succeeds. Nothing locks, so Operator's sign-in still works, only slower.
- Change Operator's password only on an instance you then stop. The tool signs Operator in again with `operator-password`, and a changed password makes it fail.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- Browser proof is an `evidence()` pair: a full-page screenshot and an ARIA snapshot. For a second person, take it on their page.
- Stored-state proof is the output of `pupa-verify timeline <delivery id>`.
- Name each `evidence()` call after the sub-feature it proves, such as `evidence("02-run-stop")`.
- Report a path you could not reach with the step you tried and the precondition that was missing.
- A sub-feature verified through one entry point stays unverified for its other entry points.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph that describes what the user can do. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with pupa-verify` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact call and an observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, calls, and observable proof.

## Features

- [Sign in and out](./sign-in.md) covers the `登录` form, wrong credentials, the slowed check, signing out, a session that ends elsewhere, and the `创建团队` entry that signs up a new person with a new team.
- [Teams and orgs](./teams.md) covers self-serve team sign-up, `当前团队` and `团队菜单`, `团队成员` and `/join/…` invites, switching teams, cross-team guest deliveries (`其他团队的交付`), and which team roles may place agents on the server.
- [Theme and appearance](./theme.md) covers the `外观` theme picker inside `账号菜单`, system color-scheme tracking, reload persistence, and cross-tab sync.
- [Change a password](./passwords.md) covers `修改密码` for your own account: a short new password, a wrong current password, the slowed check, and signing out other devices.
- [Create a delivery](./create-delivery.md) covers the welcome screen and `七张半煎饼的故事` dialog, the `新建交付` dialog, invisible-only title rejection, the opening-step preview, the brief, the review-grouped sidebar list (and narrow-viewport `交付列表` drawer), and room/team links.
- [Invite a member](./invite-a-member.md) covers who may invite, the `邀请成员加入交付「…」` dialog, the link, org auto-join vs cross-team guest acceptance, and every state of the invite page.
- [What a member may see and do](./member-access.md) covers a member's team-scoped deliveries, `找不到这个交付`, what a team `owner` or `admin` may do that a `member` may not (including server agents), `邀请成员`, and the `成员（N）` list of people and agents with each agent's collapsed `工作区与同步（<name>）` controls.
- [Add an agent](./add-agent.md) covers the dialog's defaults, Claude Code / Codex / Grok CLI / Antigravity CLI, the models a machine reports, the closed `高级设置` section with `思考与速度`, `运行权限` (including bypass disclosures, widen flags, and the risk confirmation), and `工作区与同步`, handle derivation, a taken handle, and the member list.
- [Run an agent on a machine](./run-on-a-machine.md) covers `我的机器`, the token, starting and probing a machine (`--dir`, `--mount`, `--ready`), `Pupa 远程工作桌` vs host mounts, the consent box, placing an agent on it, runs while online, disconnect grace and recovery actions, and revocation.
- [Assign work](./assign-work.md) covers the composer, unsent draft persistence, invisible-only message rejection, the `@` menu, per-send thinking overrides (`这一次`), sending, retrying an unconfirmed send (`原样重试` / `发送新消息`), which mentions start a run, and an agent handing work to another agent.
- [Chat attachments](./attachments.md) covers attaching images, PDFs, audio, video, or text by file picker, paste, or drop, server-side upload failure/retry and per-item removal, attachment-only sends, reusing (`再次引用`) and promoting (`收录为交付文件`), the timeline lightbox with focus trap, validation limits, and unsupported-modality agent blocks.
- [Follow a run](./follow-a-run.md) covers a run card across all states (including `waiting`, `recovering`, `resumed`), compact single-run summaries, paged long steps, watching another live run, stopping, failure (with `复制诊断`), the `无法恢复` recovery card and retries (`1 个 Agent · 第 2 次…`), runs started by a handoff or a failed check, and the agent's reply.
- [Room sync](./room-sync.md) covers reload, paged replay and timeline virtualization, wheel scrolling that stays inside `交付动态`, separate rooms across back and forward, a second page, a second person, reconnecting after the stream drops, browser offline banners, and outdated/skew notices.
- [Shared agreement](./shared-context.md) covers the room's agreement workbench tab (`共享约定`), editing text and list fields, conflict handling (`对照最新内容` / `放弃我的修改`), saying the next step, and a patch reaching the room's agents.
- [Room artifacts and proof review](./artifacts-and-review.md) covers uploading and downloading room artifacts (`房间产物` / `交付文件`), timeline artifact cards, review-status transitions (`进行中` / `待确认` / `已定稿 · 第 N 版`), the side-by-side/modal `文件预览` proof pane, version switching, and file finals (`采纳为终稿`, `仅设 vN 为文件终稿`, `采纳 vN 并定稿交付`, replacing final versions).
- [Room checks](./room-checks.md) covers an agent proposing checks (`验收标准`), a person adopting, declining, or allowing one to run on the server, each check's result after a run, and the one repair run a failing check buys.
- [Delivery editions](./delivery-editions.md) covers `登记交付物`, the `交付印本` colophon, `定稿盖章`, `发起修订`, the edition status in the room header and sidebar, and the edition entries in the timeline.
- [Diagnostics and crash fallback](./diagnostics.md) covers copying redacted diagnostic reports from `账号菜单` (`复制诊断信息`) and inline failure banners (`复制诊断`), including a workspace sync error in the member list, the silent failure alert dot, clipboard fallbacks (`手动复制诊断信息`), and the render crash fallback (`页面出现异常`).
