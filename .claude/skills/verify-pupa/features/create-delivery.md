# Create a delivery

A signed-in team member creates a delivery in the active team from a title and an optional brief. They own the new delivery and land in its room.

## Sub-features

- `delivery-welcome` shows the empty-team welcome screen when the active team and the guest list have no deliveries: a visually hidden `<h1>还没有交付</h1>`, the `Pupa` wordmark, the pancake illustration (`img` named `七张金黄的煎饼上，是最后半张朱红色的饼。`), the heading `每一步，都算数。`, `新建交付`, and `七张半煎饼的故事`, which opens a modal dialog. A person who may not create a delivery sees `受邀后，交付会出现在这里。` instead of `新建交付`.
- `delivery-create` creates a delivery in the active team (`POST /api/orgs/:orgId/deliveries`) from a non-blank title (whitespace-only and invisible-only titles such as U+200B keep `创建交付` disabled and return 400 `invalid_request`) and opens its room, with the creator as its owner. Any team `owner`, `admin`, or `member` may create one. A person in no team has no `新建交付` button (`POST /api/deliveries` answers 403 `forbidden`, "Join a team before you start a delivery.").
- `delivery-brief` shows the brief at the top of the room's timeline and includes it in the dialog's live `眼前这一步` preview.
- `delivery-list` lists the active team's deliveries in the sidebar under `交付`, grouped by review status (`待确认`, `进行中`, `已定稿`, newest first within each group), marks the open one with `aria-current="page"`, and lists cross-team guest deliveries separately under `其他团队的交付`. A person in no team sees every delivery they belong to under `交付`, with no `其他团队的交付` heading.
- `delivery-link` opens a room from `/d/<delivery id>` (switching `当前团队` when the delivery belongs to one of the user's teams) and a team home from `/o/<org id>`.

## How to get to it (user POV)

- Choose `新建交付` in the main area. It sits on the welcome screen (`每一步，都算数。`, hidden heading `还没有交付`) when the active team and guest list have no deliveries, and under `选择一个交付` otherwise.
- Choose `新建交付` in the sidebar at any time (when the person belongs to at least one team; behind `打开交付列表` on narrow viewports `<= 760px`, which opens `dialog "交付列表"`).
- Open `/d/<delivery id>` or `/o/<org id>` in the browser.

## Driving it with pupa-verify

Preconditions:

- `pupa-verify doctor` passes.
- The `还没有交付` / `每一步，都算数。` welcome screen needs an active team with no deliveries and a person with no guest deliveries. On a shared instance, get it by signing a fresh person up in their own context (`<person>.request.post("/api/signup", { data: { email, displayName, password, orgName } })` answers 201 with `orgId`), or by creating a new team from `团队菜单` → `创建团队` for a person with no guest deliveries. Every other step works on a shared instance.
- Operator's team id is generated at launch. Read it with `request.get("/api/orgs")` (`.orgs[0].id`); do not hard-code `org_0000000000000000`.

In every step `dialog` is `page.getByRole("dialog", { name: "新建交付" })` and `nav` is `page.getByRole("navigation", { name: "交付" })`.

- **See the welcome screen and story.** On an empty team with no guest deliveries, `page.goto("/")` renders heading `还没有交付` (visually hidden via `.sr-only`, so assert `toBeAttached`), heading `每一步，都算数。`, the `img` matching `/七张金黄/`, and `page.getByRole("main").locator("p:visible")` has count 0. Clicking `page.getByRole("button", { name: "七张半煎饼的故事" })` opens `page.getByRole("dialog", { name: "七张半煎饼的故事" })`, which contains `一份交付能定稿，也少不了前面的草稿、提问和修改。`; `关闭` or Escape dismisses it and focus returns to the story button.
- **Open from the main area or sidebar.** Click `page.getByRole("main").getByRole("button", { name: "新建交付" })` or `page.getByRole("complementary").getByRole("button", { name: "新建交付" })` (at viewport `<= 760px`, click `打开交付列表` and scope to `page.getByRole("dialog", { name: "交付列表" })`, which `关闭交付列表` closes). `dialog` appears with `标题`, `交付说明` (marked `可选`, placeholder `Agent 每次运行前都会读到`), `取消`, and `创建交付`. It has no `工作目录` field, and `dialog.getByRole("button", { name: "创建交付" })` is disabled.
- **Reject invisible-only titles.** Fill `dialog.getByLabel("标题")` with `"\u200B  \u200C"`: `创建交付` stays disabled and no `眼前这一步` preview appears. `request.post("/api/orgs/<orgId>/deliveries", { data: { title: "\u200B" } })` answers 400 with `error.code` `invalid_request`.
- **Fill it.** Call `dialog.getByLabel("标题").fill(title)` and `dialog.getByLabel("交付说明").fill(brief)`. After the title is filled and while the brief is empty, the dialog shows `眼前这一步` and the title. After a brief that does not open with the title, the preview is `<title>。<brief>`.
- **Create.** Call `dialog.getByRole("button", { name: "创建交付" }).click()` (it reads `正在创建…` while the request runs; a server refusal shows as a `role="alert"` in the dialog). The URL matches `/\/d\/dlv_[0-9a-z]{16}$/`. The level 1 heading is the title, and `.room-header` has no `.path` element. `page.getByRole("region", { name: "共享约定" })` contains that opening step (inside `.context-compact-text.sr-only`, not `还没写眼前这一步`), and its `完整约定` button has `title="完整约定 · <opening step>"`. The timeline shows `Operator 创建了交付`, and its region named `交付说明` holds the brief. With an empty brief, the room has no `交付说明` region.
- **Check the list.** In `nav`, the link matching `title` has `aria-current="page"` under the `进行中` (`[data-review="working"]`) section. A delivery created later in the same team and review group sits above it in `nav`.
- **Open by link.** Call `page.goto("/d/<delivery id>")`. The same heading and timeline appear, and `当前团队` switches to that delivery's team. `/d/nope` shows `找不到这个交付` (`请核对链接，或请交付所有者邀请你。`), and `/o/nope` shows `找不到这个团队`; both offer `回到首页`.
- **See a guest delivery.** Have Operator create a delivery and `request.post("/api/deliveries/<delivery id>/invites", { data: { email } })` for a person who already has a team of their own, then `<person>.request.post("/api/invites/<token>/accept", { data: {} })`, which answers 200 with `deliveryId`. On `<person>.goto("/")`, `nav` holds the heading `其他团队的交付` and a link to that delivery.
- **Proof.** Call `evidence()` on the welcome/story dialog, on the filled `新建交付` dialog, and on the new room. `pupa-verify timeline <delivery id>` starts with `#1 member.joined human @operator owner`. The next line is `#2 context.patched 1 field patch(es) by mem_…` for the opening step.

## Gotchas

- Deliveries no longer have a delivery-level `工作目录` or `.room-header .path` for any role; workspaces are now per-agent (`Pupa 远程工作桌` or a machine's declared `--mount`, configured in [Add an agent](./add-agent.md) and [Run an agent on a machine](./run-on-a-machine.md)).
- The main area and the sidebar each have a `新建交付` button, and `团队菜单` also has `aria-current="page"` links. Scope delivery links to `page.getByRole("navigation", { name: "交付" })` and `新建交付` to `complementary` (when neither `文件预览` nor `交付印本` is open, since both also render as `complementary` at viewport `>= 1100px`), `dialog "交付列表"` (narrow viewports), or `main`.
- The welcome screen's `还没有交付` heading is visually hidden, and the empty sidebar also shows the text `还没有交付`. Locate it with `getByRole("heading", { name: "还没有交付" })` and assert `toBeAttached`, not `getByText`.
- Sidebar ordering is newest-first **within each review-status group** (`待确认` → `进行中` → `已定稿`). A newly created delivery starts in `进行中`; rooms with uploaded artifacts move to `待确认` or `已定稿`, as [Room artifacts and proof review](./artifacts-and-review.md) shows.
- `/` lands on the last active team stored in `localStorage` (`pupa.last-org.<userId>`, defaulting to the first team). If that team has deliveries (or the user has guest deliveries), `/` shows `选择一个交付`; if it is empty and there are no guest deliveries, `/` shows the welcome screen with the `.sr-only` heading `还没有交付` even when another team has deliveries.
- The `完整约定` button's visible text is `共享约定`; its accessible name is `完整约定`. Locate it by role and name, not by text.
- Every API write (`POST`, `PATCH`, `DELETE`) must carry `content-type: application/json`, or it answers 400 `invalid_request` before any permission check. A bodyless call such as the invite accept needs `{ data: {} }`.
- Operator's own team may hold other journeys' deliveries and guest deliveries, so Operator never reliably sees the welcome screen on a shared instance. Use a fresh person for empty states.
