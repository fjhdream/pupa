# Create a delivery

A signed-in team member creates a delivery in the active team from a title and an optional brief. They own the new delivery and land in its room.

## Sub-features

- `delivery-welcome` shows the empty-team welcome screen (`每一步，都算数。`, the pancake illustration, `新建交付`, `也可以等别人邀请。`, and `七张半煎饼的故事`, which opens a modal dialog) alongside a visually hidden `<h1>还没有交付</h1>` when the active team and guest list have no deliveries.
- `delivery-create` creates a delivery in the active team (`POST /api/orgs/:orgId/deliveries`) from a non-blank title (whitespace-only and invisible-only titles such as U+200B keep `创建交付` disabled and return 400 `invalid_request`) and opens its room, with the creator as its owner. A person in no team has no `新建交付` button (`POST /api/deliveries` answers 403).
- `delivery-brief` shows the brief at the top of the room's timeline and includes it in the dialog's live `眼前这一步` preview.
- `delivery-list` lists the active team's deliveries in the sidebar under `交付`, grouped by review status (`待确认`, `进行中`, `已定稿`, newest first within each group), marks the open one with `aria-current="page"`, and lists cross-team guest deliveries separately under `其他团队的交付`.
- `delivery-link` opens a room from `/d/<delivery id>` (switching `当前团队` when the delivery belongs to one of the user's teams) and a team home from `/o/<org id>`.

## How to get to it (user POV)

- Choose `新建交付` in the main area. It sits on the welcome screen (`每一步，都算数。`, hidden heading `还没有交付`) when the active team and guest list have no deliveries, and under `选择一个交付` otherwise.
- Choose `新建交付` in the sidebar at any time (when the person belongs to at least one team; behind `打开交付列表` on narrow viewports `<= 760px`, which opens `dialog "交付列表"`).
- Open `/d/<delivery id>` or `/o/<org id>` in the browser.

## Driving it with pupa-verify

Preconditions:

- `pupa-verify doctor` passes.
- The `还没有交付` / `每一步，都算数。` welcome screen appears on `/` before any delivery is created, or after switching to a newly created empty team (with no guest deliveries). Every other step works on a shared instance.

In every step `dialog` is `page.getByRole("dialog", { name: "新建交付" })` and `nav` is `page.getByRole("navigation", { name: "交付" })`.

- **See the welcome screen and story.** On an empty team with no guest deliveries, `page.goto("/")` renders heading `还没有交付` (visually hidden via `.sr-only`), `每一步，都算数。`, `和同事、Agent 在房间里讨论、改稿，`, `一起选出要交付的那一版。`, and `也可以等别人邀请。`. Clicking `page.getByRole("button", { name: "七张半煎饼的故事" })` opens `page.getByRole("dialog", { name: "七张半煎饼的故事" })`; `关闭` dismisses it.
- **Open from the main area or sidebar.** Click `page.getByRole("main").getByRole("button", { name: "新建交付" })` or `page.getByRole("complementary").getByRole("button", { name: "新建交付" })` (at viewport `<= 760px`, click `打开交付列表` and scope to `page.getByRole("dialog", { name: "交付列表" })`). `dialog` appears, has no `工作目录` field, and `dialog.getByRole("button", { name: "创建交付" })` is disabled.
- **Reject invisible-only titles.** Fill `dialog.getByLabel("标题")` with `"\u200B  \u200C"`: `创建交付` stays disabled and no preview appears. `request.post("/api/orgs/<orgId>/deliveries", { data: { title: "\u200B" } })` answers 400.
- **Fill it.** Call `dialog.getByLabel("标题").fill(title)` and `dialog.getByLabel("交付说明").fill(brief)`. After the title is filled and while the brief is empty, the dialog shows `眼前这一步` and the title. After a brief that does not open with the title, the preview is `<title>。<brief>`.
- **Create.** Call `dialog.getByRole("button", { name: "创建交付" }).click()`. The URL matches `/\/d\/dlv_[0-9a-z]{16}$/`. The level 1 heading is the title, and `.room-header` has no `.path` element. `page.getByRole("region", { name: "共享约定" })` contains that opening step (inside `.context-compact-text.sr-only`, not `还没写眼前这一步`), and its `完整约定` button has `title="完整约定 · <opening step>"`. The timeline shows `Operator 创建了交付`, and its region named `交付说明` holds the brief.
- **Check the list.** In `nav`, the link matching `title` has `aria-current="page"` under the `进行中` (`[data-review="working"]`) section. A delivery created later in the same team and review group sits above it in `nav`.
- **Open by link.** Call `page.goto("/d/<delivery id>")`. The same heading and timeline appear, and `当前团队` switches to that delivery's team. `/d/nope` shows `找不到这个交付`, and `/o/nope` shows `找不到这个团队`.
- **Proof.** Call `evidence()` on the welcome/story dialog, on the filled `新建交付` dialog, and on the new room. `pupa-verify timeline <delivery id>` starts with `#1 member.joined human @operator owner`. The next line is `#2 context.patched` for the opening step.

## Gotchas

- Deliveries no longer have a delivery-level `工作目录` or `.room-header .path` for any role; workspaces are now per-agent (`Pupa 远程工作桌` or a machine's declared `--mount`, configured in [Add an agent](./add-agent.md) and [Run an agent on a machine](./run-on-a-machine.md)).
- The main area and the sidebar each have a `新建交付` button, and `团队菜单` also has `aria-current="page"` links. Scope delivery links to `page.getByRole("navigation", { name: "交付" })` and `新建交付` to `complementary` (when `文件预览` is closed), `dialog "交付列表"` (narrow viewports), or `main`.
- Sidebar ordering is newest-first **within each review-status group** (`待确认` → `进行中` → `已定稿`). A newly created delivery starts in `进行中`; rooms with uploaded artifacts move to `待确认` or `已定稿`, as [Room artifacts and proof review](./artifacts-and-review.md) shows.
- `/` lands on the last active team stored in `localStorage` (`pupa.last-org.<userId>`, defaulting to the first team). If that team has deliveries (or the user has guest deliveries), `/` shows `选择一个交付`; if it is empty and there are no guest deliveries, `/` shows the welcome screen with the `.sr-only` heading `还没有交付` even when another team has deliveries.
