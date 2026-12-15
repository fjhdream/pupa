# Diagnostics and crash fallback

A user can copy a redacted, size-bounded diagnostic report (`=== PUPA DIAGNOSTIC REPORT v1 ===`) from `账号菜单` or from inline error banners, see a silent-failure alert dot when a background request fails, fall back to a manual-copy dialog when clipboard APIs fail, and recover from a render crash through the root error boundary.

## Sub-features

- `diag-menu-copy` places `复制诊断信息` (`button[data-diag-copy="menu"]`) inside `账号菜单` below `外观`. Clicking it copies a redacted report (`<= 16 KB`, no leaked secrets) and briefly shows `已复制`, leaving `账号菜单` open.
- `diag-silent-alert` sets `data-silent-alert="true"` on the account menu trigger / `复制诊断信息` button after a background API failure (such as a `503` on `/agent-readiness` within 5 minutes), includes that request's `x-pupa-trace-id` in the copied report, and clears the dot once copied or upon signing out / switching accounts.
- `diag-inline-copy` shows an inline `复制诊断` button alongside actionable error surfaces: failed composer sends, failed run conclusions and stop/retry errors, stalled (`>= 3` failures or `15s`) or broken SSE banners, `连不上 Pupa` / `载入交付失败`, workspace sync errors, and non-validation auth form errors.
- `diag-manual-fallback` falls back from `navigator.clipboard.writeText` to `document.execCommand("copy")` and then opens `dialog "手动复制诊断信息"` containing a read-only `textbox "脱敏诊断报告"` and `关闭`.
- `diag-crash-boundary` renders `section[role="alert"][aria-label="页面出现异常"]` (`<h1>页面出现异常</h1>`, `复制诊断信息`, `刷新页面`) when the React tree throws during render.

## How to get to it (user POV)

- Open `当前账号` → `账号菜单` and choose `复制诊断信息` (notice the dot when a silent background failure occurred).
- Choose `复制诊断` beside a failure banner, composer error, or failed run conclusion.

## Driving it with pupa-verify

Preconditions:

- A room is open on `page`.
- Grant clipboard permissions for clipboard-read assertions: `await context.grantPermissions(["clipboard-read", "clipboard-write"])`.

- **Trigger a silent background failure and copy from `账号菜单`.** Route `**/api/deliveries/*/agent-readiness` to HTTP 503 with header `x-pupa-trace-id: trc_verifydiag50301` and body `{ error: { code: "internal", message: "Readiness store unavailable" } }`, then reload the room. Open `当前账号` → `dialog "账号菜单"`: `copyBtn = menu.locator('button[data-diag-copy="menu"]')` has `data-silent-alert="true"`. Click `copyBtn`: it shows `已复制`, `data-silent-alert` clears, and `page.evaluate("navigator.clipboard.readText()")` contains `=== PUPA DIAGNOSTIC REPORT v1 ===` and `trc_verifydiag50301`. Unroute `agent-readiness`.
- **Exercise the manual copy fallback dialog.** Stub both `navigator.clipboard.writeText` (reject) and `document.execCommand` (return `false`) via `page.evaluate`. Because `账号菜单` stays open after copying, click `copyBtn` directly: `manual = page.getByRole("dialog", { name: "手动复制诊断信息" })` opens with `manual.getByRole("textbox", { name: "脱敏诊断报告" })` containing `=== PUPA DIAGNOSTIC REPORT v1 ===`. Call `evidence("01-diagnostics-manual-copy")`. Click `关闭` and verify `manual` is hidden.
- **Check inline `复制诊断` on failures.** Triggering a composer network error ([Assign work](./assign-work.md)) or a scripted `#让它失败` run ([Follow a run](./follow-a-run.md)) renders an inline `复制诊断` button beside the error; clicking it copies a report scoped to that failure.
- **Proof.** Call `evidence()` with the `data-silent-alert="true"` account menu and with `dialog "手动复制诊断信息"` open. Verify the copied report starts with `=== PUPA DIAGNOSTIC REPORT v1 ===` and carries the injected trace id.

## Gotchas

- Clicking `复制诊断信息` leaves `账号菜单` open; do not click `region "当前账号"`'s trigger again while the menu is already open (its `getByRole("button")` matches all menu buttons while open).
- Expected validation errors on auth forms (`invalid_credentials`, `setup_done`, malformed email, short password) intentionally omit the inline `复制诊断` button.
- Signing out or switching accounts clears the diagnostic buffer and any active silent-alert dot so one account's traces never leak into another's report.
