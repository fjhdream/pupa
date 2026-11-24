# Create a delivery

A user creates a delivery from a title, an optional brief, and an optional working directory, and lands in its room.

## Sub-features

- `delivery-create` creates a delivery from a title and opens its room.
- `delivery-brief` shows the brief at the top of the room's timeline.
- `delivery-workspace` accepts an existing absolute directory and rejects anything else beside the field.
- `delivery-list` lists deliveries in the sidebar, newest first, and marks the open one.
- `delivery-link` opens a room from its URL.

## How to get to it (user POV)

- On an instance with no deliveries, choose `新建交付` in the main area, under the heading `还没有交付`.
- Choose `新建交付` in the sidebar at any time.
- Open `/d/<delivery id>` in the browser.

## Driving it with pupa-verify

Preconditions:

- `pupa-verify doctor` passes.
- The main-area entry point needs an instance with no deliveries. Every other step works on a shared instance.

- **Open the dialog.** Choose the sidebar button. Call `page.getByRole("complementary").getByRole("button", { name: "新建交付" }).click()`. A dialog named `新建交付` appears.
- **Fill it.** With `dialog = page.getByRole("dialog", { name: "新建交付" })`, call `dialog.getByLabel("标题").fill(title)` and `dialog.getByLabel("交付说明").fill(brief)`.
- **Create.** Call `dialog.getByRole("button", { name: "创建交付" }).click()`. The URL matches `/\/d\/dlv_[0-9a-z]{16}$/`. The level 1 heading is the title. The timeline shows `Operator 创建了交付`, and its region named `交付说明` holds the brief.
- **Check the list.** `page.getByRole("link", { name: new RegExp(title) })` has `aria-current="page"`. A delivery created later sits above it in the navigation named `交付`.
- **Reject a directory.** In a newly opened dialog, fill `标题`, fill `工作目录` with `/definitely/not/a/real/dir`, and create. The field has `aria-invalid="true"`, the dialog contains `找不到这个目录`, and the dialog stays open. `dialog.getByRole("button", { name: "取消" }).click()` closes it.
- **Accept a directory.** In a newly opened dialog, fill `标题`, fill `工作目录` with a directory the journey made with `mkdtempSync`, and create. The room opens, and `page.locator(".path")` has a `title` equal to `realpathSync` of that directory.
- **Open by link.** Call `page.goto("/d/<delivery id>")`. The same heading and timeline appear.
- **Proof.** Call `evidence()` on the open dialog and on the new room. `pupa-verify timeline <delivery id>` starts with `#1 member.joined human @operator`.

## Gotchas

- `创建交付` stays disabled until `标题` has text.
- The empty instance shows two `新建交付` buttons. Scope the locator to `complementary` or `main`.
- The stored working directory is the real path. On macOS a temp directory typed as `/var/…` is stored as `/private/var/…`.
- An empty `工作目录` creates a directory inside the instance's data directory, which `pupa-verify stop` deletes.
- `/` on an instance that has deliveries shows the heading `选择一个交付`. It does not open the newest room.
- `e2e/acceptance.spec.ts` asserts the `还没有交付` screen, so it passes only on an instance with no deliveries.
