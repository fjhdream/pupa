# Create a delivery

A signed-in team member creates a delivery in the active team from a title, an optional brief, and, as the platform administrator, an optional working directory. They own the new delivery and land in its room.

## Sub-features

- `delivery-create` creates a delivery in the active team (`POST /api/orgs/:orgId/deliveries`) from a title and opens its room, with the creator as its owner. A person in no team has no `新建交付` button (`POST /api/deliveries` answers 403).
- `delivery-brief` shows the brief at the top of the room's timeline and includes it in the dialog's live `眼前这一步` preview.
- `delivery-workspace` lets the platform administrator (`isAdmin: true`, not team owners/admins) give an existing absolute directory on the server or on one of their connected computers (machine contract `>= 1.11.0`, probed for up to 2.5 seconds when absent on the server). A blank field creates a directory. A relative path, a server-visible regular file, or a path absent everywhere is rejected beside the field.
- `delivery-list` lists the active team's deliveries in the sidebar under `交付`, newest first, marks the open one, and lists cross-team guest deliveries separately under `其他团队的交付`.
- `delivery-link` opens a room from `/d/<delivery id>` (switching `当前团队` when the delivery belongs to one of the user's teams) and a team home from `/o/<org id>`.

## How to get to it (user POV)

- Choose `新建交付` in the main area. It sits under `还没有交付` when the active team and guest list have no deliveries, and under `选择一个交付` otherwise.
- Choose `新建交付` in the sidebar at any time (when the person belongs to at least one team; behind `打开交付列表` on narrow viewports).
- Open `/d/<delivery id>` or `/o/<org id>` in the browser.

## Driving it with pupa-verify

Preconditions:

- `pupa-verify doctor` passes.
- The `还没有交付` heading appears on `/` before any delivery is created, or after switching to a newly created empty team (with no guest deliveries). Every other step works on a shared instance.

In every step `dialog` is `page.getByRole("dialog", { name: "新建交付" })` and `nav` is `page.getByRole("navigation", { name: "交付" })`.

- **Open from the main area.** Call `page.goto("/")`, then `page.getByRole("main").getByRole("button", { name: "新建交付" }).click()`. `dialog` appears. On an empty team with no guest deliveries the main area shows `还没有交付` and `和 Agent 一起推进一件事。可以新建，也可以等别人邀请。`.
- **Open from the sidebar.** Call `page.getByRole("complementary").getByRole("button", { name: "新建交付" }).click()`. `dialog` appears, `dialog.getByRole("button", { name: "创建交付" })` is disabled, and the `工作目录` hint contains `你连着的电脑上的目录也可以`.
- **Fill it.** Call `dialog.getByLabel("标题").fill(title)` and `dialog.getByLabel("交付说明").fill(brief)`. After the title is filled, and while the brief and directory are empty, the dialog shows `眼前这一步` and the title. After a brief that does not open with the title, the preview is the title, a `。`, and the brief. A directory adds `在 <folder name>：` in front and does not show the full path.
- **Create.** Call `dialog.getByRole("button", { name: "创建交付" }).click()`. The URL matches `/\/d\/dlv_[0-9a-z]{16}$/`. The level 1 heading is the title. The compact row `共享约定` shows that opening step, not `还没写眼前这一步`. The button's accessible name is `完整约定`. The timeline shows `Operator 创建了交付`, and its region named `交付说明` holds the brief.
- **Check the list.** `nav.getByRole("link", { name: new RegExp(title) })` has `aria-current="page"`. A delivery created later in the same team sits above it in `nav`.
- **Reject invalid directories.** In a newly opened dialog, fill `标题`, try a relative path (`relative/dir`), a regular file, and `/definitely/not/a/real/dir` in `工作目录`, and submit each. Every one sets `aria-invalid="true"` on `工作目录`, shows `找不到这个目录`, and leaves `dialog` open. `dialog.getByRole("button", { name: "取消" }).click()` closes it.
- **Accept a server directory.** In a newly opened dialog, fill `标题`, fill `工作目录` with a directory the journey made with `mkdtempSync`, and create. The room opens, and `page.locator(".room-header .path")` has a `title` equal to `realpathSync` of that directory.
- **Accept a connected-computer directory.** Register an online machine for Operator via `POST /api/machines` and `POST /api/machine/heartbeat` with `x-pupa-contract: 1.11.0`, answering `POST /api/machine/workspace-probes` + `POST /api/machine/workspace-probes/:id` with `{ found: true, path: "/remote-only/pupa-probe-repo" }` for that path and `{ found: false, path: null }` otherwise. Creating a delivery with `/remote-only/pupa-probe-repo` succeeds with `.room-header .path[title="/remote-only/pupa-probe-repo"]` and opening step `在 pupa-probe-repo：…`; a path missing on both server and machine is rejected with `找不到这个目录`.
- **Open by link.** Call `page.goto("/d/<delivery id>")`. The same heading and timeline appear, and `当前团队` switches to that delivery's team. `/d/nope` shows `找不到这个交付`, and `/o/nope` shows `找不到这个团队`.
- **Proof.** Call `evidence()` on the open dialog, on the new room, and on the probed remote workspace room. `pupa-verify timeline <delivery id>` starts with `#1 member.joined human @operator owner`. The next line is `#2 context.patched` for the opening step.

## Gotchas

- `工作目录` and `.room-header .path` show only for the **platform administrator** (`isAdmin: true`). A team `owner` or team `admin` without platform admin status sees neither, as [What a member may see and do](./member-access.md) and [Teams and orgs](./teams.md) show.
- The main area and the sidebar each have a `新建交付` button, and `团队菜单` also has `aria-current="page"` links. Scope delivery links to `page.getByRole("navigation", { name: "交付" })` and `新建交付` to `complementary` or `main`.
- A typed directory on the server is stored as its real path. On macOS a temp directory typed as `/var/…` is stored as `/private/var/…`. The directory Pupa creates for a blank field is the joined path, with no realpath.
- An empty `工作目录` creates `data/workspaces/<delivery id>` inside the run directory, which `pupa-verify stop` deletes.
- Relative paths and paths the server sees as non-directories (such as regular files) are rejected immediately without probing connected computers. On a single host where `pupa-verify` and `pupa-verify machine` share a filesystem, a real temp directory is found on the server directly and does not exercise remote probing — use a path absent on the server answered by a contract `1.11.0` machine client to test the probe path.
- `/` lands on the last active team stored in `localStorage` (`pupa.last-org.<userId>`, defaulting to the first team). If that team has deliveries (or the user has guest deliveries), `/` shows `选择一个交付`; if it is empty and there are no guest deliveries, `/` shows `还没有交付` even when another team has deliveries.
