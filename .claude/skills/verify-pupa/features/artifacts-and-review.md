# Room artifacts and proof review

People and agents publish versioned deliverable files into a room's `交付文件` tab (`房间产物`), review them side-by-side or in a modal proof pane (`文件预览`), switch between versions, and mark one version as the final edition (`终稿`), updating the room's review status (`进行中`, `待确认`, `已定稿`) in the header and sidebar.

## Sub-features

- `artifact-upload` uploads any file up to 100 MB (rejecting larger files client-side with `文件超过 100 MB 上限，无法上传。`) with an optional `产物上传说明` summary from `房间产物` (`交付文件`), incrementing version numbers (`v1`, `v2`, …) per filename, publishing an `article[aria-label="产物 <name>"]` card in the timeline, and listing the latest version per lineage under `最新产物列表`.
- `artifact-review-status` moves the delivery between `进行中` (`data-review="working"`, no artifacts), `待确认` (`data-review="review"`, unaccepted artifact or newer version after final), and `已定稿` (`data-review="final"`, latest version accepted) in both the sidebar `nav "交付"` groups and the room header `role="status"` badge.
- `artifact-proof` opens `文件预览 · <name> v<N>` as a side-by-side `complementary` pane at viewport `>= 1100px` (closing the `成员` rail if open) and as a modal `dialog` below `1100px`. Markdown up to 32 KB renders formatted with static `.proof-reference` notes instead of live `<a>`/`<img>` elements (over 32 KB falls back to raw text with `Markdown 文件超过 32 KB，仅显示原文。`); plain text up to 128 KB renders inline; binary or oversized files show a download notice. `选择文件版本` switches versions (`· 终稿` marks the accepted one); `关闭预览` or `Escape` closes the pane and restores focus.
- `artifact-accept` lets any human member of the room accept a version as final (`采纳为终稿`), posting `<who> 采纳了《<name>》v<N>` to the timeline and stamping `终稿` / `已采纳`. Replacing an existing final version (`将 v<N> 设为终稿`) opens confirmation `dialog "将 v<N> 设为终稿？"` (`当前终稿 vM → 新终稿 vN`, `取消` / `设为终稿 vN`), auto-dismisses if the accepted version changes concurrently, and uses `409 stale_acceptance` CAS protection.

## How to get to it (user POV)

- Open `交付文件` (`region "房间产物"`) in the room workbench strip beside `讨论` and `共享约定`, then upload a file or click a filename to preview it.
- Click `预览 <name> v<N>` on an `article[aria-label="产物 <name>"]` card in the timeline, or click `下载` to download the file.
- Use `采纳为终稿` / `将 v<N> 设为终稿` from either `交付文件` or the open `文件预览` pane.

## Driving it with pupa-verify

Preconditions:

- A room is open on `page` (no machine or second person required; any room member has the same artifact permissions as the owner).

In every step `files` is `page.getByRole("region", { name: "房间产物" })`, `timeline` is `page.getByRole("log", { name: "交付动态" })`, and `nav` is `page.getByRole("navigation", { name: "交付", exact: true })`.

- **Check initial status.** `nav.locator('[data-review="working"] [aria-current="page"]')` contains the room title, and `.room-header [role="status"][data-review]` has count 0.
- **Upload a Markdown artifact.** Click `files.getByRole("button", { name: /交付文件/ })`, then call `files.getByLabel("选择要上传的房间产物文件").setInputFiles({ name: "方案.md", mimeType: "text/markdown", buffer: Buffer.from("# 初稿\n\n请查看[官网](https://example.com/1)。\n\n![图](a.png)\n") })`. `files.getByRole("button", { name: "预览 方案.md v1" })` becomes visible, `nav.locator('[data-review="review"] [aria-current="page"]')` matches the room, and `.room-header [role="status"][data-review="review"]` shows `待确认`.
- **Inspect desktop proof and mutual exclusion.** Click `page.getByRole("button", { name: "讨论", exact: true })`, then click `timeline.getByRole("button", { name: "预览 方案.md v1" })`. `proof = page.getByRole("complementary", { name: /文件预览/ })` shows heading `初稿`, `.proof-reference > bdi` holds `["https://example.com/1", "a.png"]`, and `.proof-content a, .proof-content img` has count 0. Call `evidence("01-artifact-proof")`. Clicking `成员（N）` opens `dialog "成员"` and closes `proof`; pressing `Escape` closes `成员`.
- **Accept as final.** Reopen `预览 方案.md v1` and click `proof.getByRole("button", { name: "采纳为终稿" })`. `nav.locator('[data-review="final"] [aria-current="page"]')` matches the room, `proof` shows `终稿` (`exact: true`), and `timeline` announces `Operator 采纳了《方案.md》v1`. Press `Escape` to close `proof`.
- **Upload v2 and replace final on narrow viewport.** Open `交付文件` and upload a second `方案.md` (`# 修订版\n\n已补全细节。\n`). Status moves back to `待确认`. Shrink viewport to `600×800` and click `files.getByRole("button", { name: "预览 方案.md v2" })`: `mobileProof = page.getByRole("dialog", { name: /文件预览/ })` opens as a modal dialog (with `选择文件版本` offering both versions). Click `mobileProof.getByRole("button", { name: "将 v2 设为终稿" })`: confirmation `dialog "将 v2 设为终稿？"` shows `当前终稿 v1` → `新终稿 v2`. Call `evidence("02-artifact-replace-confirm")`. Click `设为终稿 v2`: `mobileProof` shows `终稿` (`exact: true`). Press `Escape` to close `mobileProof`, then restore viewport to `1280×820`.
- **Review an older version.** When a newer version exists, check the shortcut to it. Selecting an older version as final requires confirmation even when no version has been accepted. If a preview request fails, retry in place and verify the original download remains available.
- **Proof.** Call `evidence()` on the side-by-side desktop proof and the replace-final confirmation dialog. `pupa-verify timeline <delivery id>` shows `artifact.published` for `v1` and `v2` and `artifact.accepted` for each finalization.

## Gotchas

- At viewport `>= 1100px`, an open `文件预览` pane renders as `<aside>` (`role="complementary"`), so an unscoped `page.getByRole("complementary")` collides with the sidebar while preview is open. Close preview or scope sidebar links to `navigation "交付"`.
- If `文件预览` is left open when shrinking the viewport below `1100px`, it morphs into a modal `<dialog open>` covering the room beneath it. Close it with `Escape` before clicking controls behind it.
- To upload artifacts over HTTP in preconditions, `POST /api/deliveries/:id/artifacts` takes raw bytes with `x-pupa-artifact-name` and `content-type`, and `POST /api/deliveries/:id/artifacts/:artifactId/accept` takes `{ data: {} }` (plus optional `expectedAcceptedArtifactId` to test `409 stale_acceptance`).
