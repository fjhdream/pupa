# Create a delivery

A signed-in person creates a delivery from a title, an optional brief, and, as the administrator, an optional working directory. They own the new delivery and land in its room.

## Sub-features

- `delivery-create` creates a delivery from a title and opens its room, with the creator as its owner.
- `delivery-brief` shows the brief at the top of the room's timeline.
- `delivery-workspace` lets the administrator give an existing absolute directory. A blank field creates a directory. A relative path, a missing path, and a file are rejected beside the field.
- `delivery-list` lists the deliveries the person belongs to in the sidebar, newest first, and marks the open one.
- `delivery-link` opens a room from its URL.

## How to get to it (user POV)

- Choose `新建交付` in the main area. It sits under the heading `还没有交付` when the person belongs to no delivery, and under `选择一个交付` otherwise.
- Choose `新建交付` in the sidebar at any time.
- Open `/d/<delivery id>` in the browser.

## Driving it with pupa-verify

Preconditions:

- `pupa-verify doctor` passes.
- The `还没有交付` heading needs an instance where Operator belongs to no delivery. Every other step works on a shared instance.

In every step `dialog` is `page.getByRole("dialog", { name: "新建交付" })`.

- **Open from the main area.** Call `page.goto("/")`, then `page.getByRole("main").getByRole("button", { name: "新建交付" }).click()`. `dialog` appears. On an instance with no deliveries the main area also contains `和 Agent 一起推进一件事。可以新建，也可以等别人邀请。`.
- **Open from the sidebar.** Call `page.getByRole("complementary").getByRole("button", { name: "新建交付" }).click()`. `dialog` appears, and `dialog.getByRole("button", { name: "创建交付" })` is disabled.
- **Fill it.** Call `dialog.getByLabel("标题").fill(title)` and `dialog.getByLabel("交付说明").fill(brief)`. After the title is filled, and while the brief and directory are empty, the dialog shows `眼前这一步` and the title. After a brief that does not open with the title, the preview is the title, a `。`, and the brief. A directory adds `在 <folder name>：` in front and does not show the full path.
- **Create.** Call `dialog.getByRole("button", { name: "创建交付" }).click()`. The URL matches `/\/d\/dlv_[0-9a-z]{16}$/`. The level 1 heading is the title. The compact row `共享约定` shows that opening step, not `还没写眼前这一步`. The button's accessible name is `完整约定`. The timeline shows `Operator 创建了交付`, and its region named `交付说明` holds the brief.
- **Check the list.** `page.getByRole("link", { name: new RegExp(title) })` has `aria-current="page"`. A delivery created later sits above it in the navigation named `交付`.
- **Reject a directory.** In a newly opened dialog, fill `标题`, fill `工作目录` with `/definitely/not/a/real/dir`, and create. The field has `aria-invalid="true"`, `dialog` contains `找不到这个目录`, and `dialog` stays open. `dialog.getByRole("button", { name: "取消" }).click()` closes it.
- **Accept a directory.** In a newly opened dialog, fill `标题`, fill `工作目录` with a directory the journey made with `mkdtempSync`, and create. The room opens, and `page.locator(".path")` has a `title` equal to `realpathSync` of that directory.
- **Open by link.** Call `page.goto("/d/<delivery id>")`. The same heading and timeline appear.
- **Proof.** Call `evidence()` on the open dialog and on the new room. `pupa-verify timeline <delivery id>` starts with `#1 member.joined human @operator owner`. The next line is `#2 context.patched` for the opening step.

## Gotchas

- `工作目录` shows only for the administrator. A member's dialog has no such field, as [What a member may see and do](./member-access.md) shows.
- The main area and the sidebar each have a `新建交付` button. Scope the locator to `complementary` or `main`.
- A typed directory is stored as its real path. On macOS a temp directory typed as `/var/…` is stored as `/private/var/…`. The directory Pupa creates for a blank field is the joined path, with no realpath.
- An empty `工作目录` creates `data/workspaces/<delivery id>` inside the run directory, which `pupa-verify stop` deletes.
- A path the server cannot see is accepted when one of the administrator's connected machines, on machine contract 1.11 or newer, resolves it to a directory. The stored path is that computer's real path. A path nobody can see is still rejected beside the field.
- `/` on an instance where Operator has deliveries shows the heading `选择一个交付`. It does not open the newest room.
