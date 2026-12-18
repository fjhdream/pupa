# Diagnostics and crash fallback

A user can copy a redacted, size-bounded diagnostic report (`=== PUPA DIAGNOSTIC REPORT v1 ===`) from `账号菜单` or from inline error surfaces, see a silent-failure alert dot on the menu's copy button when a background request fails, fall back to a manual-copy dialog when clipboard APIs fail, and recover from a render crash through the root error boundary.

## Sub-features

- `diag-menu-copy` places `复制诊断信息` (`button[data-diag-copy="menu"]`) inside `账号菜单` below `外观` and above `修改密码`. Clicking it copies a redacted report (`<= 16 KB`, no leaked secrets), shows `已复制` (`data-state="copied"`) for about 2 seconds before returning to `复制诊断信息` (`data-state="idle"`), and leaves `账号菜单` open. With no background failure in the last 5 minutes the report carries `code=manual_snapshot`.
- `diag-silent-alert` sets `data-silent-alert="true"` (with a dot) on `button[data-diag-copy="menu"]` inside `账号菜单` after a background API failure (such as a `503` on `/agent-readiness`) within the last 5 minutes; the closed account row shows no dot. The copied report includes that request's `x-pupa-trace-id`. The dot clears after any diagnostics copy (menu or inline), after 5 minutes, or upon signing out / switching accounts.
- `diag-inline-copy` shows an inline `复制诊断` button (`button[data-diag-copy="inline"]`) alongside actionable error surfaces: failed composer sends, failed run conclusions and stop/retry errors, `载入交付失败`, workspace sync errors, and non-validation auth form errors. The stream banner uses `button[data-diag-copy="banner"]` when the stream is broken (`收到了无法识别的更新，实时同步已停止。请刷新页面。`) or when `连接已断开，正在重新连接…` lasts `>= 3` failures or `15s`. `连不上 Pupa` labels its inline button `复制诊断信息`, beside `重试`.
- `diag-manual-fallback` falls back from `navigator.clipboard.writeText` to `document.execCommand("copy")` (still showing `已复制`) and then opens `dialog "手动复制诊断信息"` (`自动复制失败，请按 ⌘C 或 Ctrl+C 复制已选报告。`) containing a read-only, pre-selected `textbox "脱敏诊断报告"` and `关闭`; the clicked button reads `手动复制` (`data-state="manual"`) for about 2 seconds.
- `diag-crash-boundary` renders `section[role="alert"][aria-label="页面出现异常"]` (`<h1>页面出现异常</h1>`, `刷新可重试，诊断信息已脱敏。`, `复制诊断信息`, `刷新页面`) when the React tree throws during render.

## How to get to it (user POV)

- Open `当前账号` → `账号菜单` and choose `复制诊断信息` (the button carries a dot after a silent background failure).
- Choose `复制诊断` beside a failure banner, composer error, failed run conclusion, stop/retry error, `载入交付失败` notice, or a workspace sync error in `成员（N）` (expand `工作区与同步（<name>）` on the agent's row first).
- On the `连不上 Pupa` screen, choose `复制诊断信息` beside `重试`.
- On the `页面出现异常` screen, choose `复制诊断信息` or `刷新页面`.

## Driving it with pupa-verify

Preconditions:

- Create a delivery over `request` (as `createDelivery` in `e2e/room.ts` does) and open `/d/<id>` on `page`.
- Grant clipboard permissions for clipboard-read assertions: `await page.context().grantPermissions(["clipboard-read", "clipboard-write"])`.

- **Trigger a silent background failure and copy from `账号菜单`.** Route `**/api/deliveries/*/agent-readiness` to HTTP 503 with header `x-pupa-trace-id: trc_verifydiag50301` and body `{ error: { code: "internal", message: "Readiness store unavailable" } }`, then reload the room. Open `当前账号` → `dialog "账号菜单"`: `copyBtn = menu.locator('button[data-diag-copy="menu"]')` has `data-silent-alert="true"`, and it is the only `[data-silent-alert="true"]` inside `region "当前账号"`. Click `copyBtn`: it shows `已复制`, `data-silent-alert` clears, `账号菜单` stays open, and `page.evaluate("navigator.clipboard.readText()")` contains `=== PUPA DIAGNOSTIC REPORT v1 ===` and `trc_verifydiag50301`. Within a few seconds `copyBtn` reads `复制诊断信息` again. Unroute `agent-readiness`.
- **Exercise the copy fallbacks.** Stub `navigator.clipboard.writeText` to reject via `page.evaluate` and click `copyBtn`: it still shows `已复制` and the clipboard holds the report (copied through `execCommand`). Then also stub `document.execCommand` to return `false` and click `copyBtn` again: `manual = page.getByRole("dialog", { name: "手动复制诊断信息" })` opens with `manual.getByRole("textbox", { name: "脱敏诊断报告" })` containing `=== PUPA DIAGNOSTIC REPORT v1 ===`. Call `evidence("02-diagnostics-manual-copy")`. Click `关闭` and verify `manual` is hidden. Reload to drop the stubs.
- **Copy from the broken stream banner.** Route `**/api/deliveries/<id>/events*` to HTTP 200 `text/event-stream` with body `data: not-valid-json\n\n` and reload: `.banner[data-connection="broken"]` shows `收到了无法识别的更新，实时同步已停止。请刷新页面。` and `button[data-diag-copy="banner"]` (`复制诊断`). Clicking it shows `已复制`; the report contains `kind=sse`, `code=malformed_frame`, and `[slice:sse PRIMARY]`. Unroute `events`.
- **Check inline `复制诊断` on failures.** A scripted `#让它失败` run ([Follow a run](./follow-a-run.md)) renders `button[data-diag-copy="inline"]` (`复制诊断`) inside `.run-conclusion`; clicking it copies a report with `deliveryId=<id>` and `runId=run_…`. A composer network error ([Assign work](./assign-work.md)) shows the same button beside the error.
- **Copy from `连不上 Pupa`.** Route `**/api/session` to HTTP 503 with an `x-pupa-trace-id` header and open `/`: `region "连不上 Pupa"` shows `重试` and `复制诊断信息` (`button[data-diag-copy="inline"]`). Clicking it copies a report with that trace id and `http=503`. Unroute `session` and reload.
- **Check account isolation.** Invite two fresh people over `request` and sign the first up in a context of their own. Trigger the `agent-readiness` 503 there (dot appears), unroute it, choose `退出登录`, and sign in as the second person on the same page through `region "登录"`. Their `复制诊断信息` has no `data-silent-alert`, and the copied report carries `code=manual_snapshot` and none of the first person's trace id or error message.
- **Proof.** Call `evidence()` with the `data-silent-alert="true"` account menu and with `dialog "手动复制诊断信息"` open. Verify the copied report starts with `=== PUPA DIAGNOSTIC REPORT v1 ===` and carries the injected trace id.

## Gotchas

- Clicking `复制诊断信息` leaves `账号菜单` open; do not click `region "当前账号"`'s trigger again while the menu is already open (its `getByRole("button")` matches all menu buttons while open).
- The copy button's text changes to `已复制` / `手动复制` for about 2 seconds, so a locator by accessible name `复制诊断信息` stops matching right after a click; hold the button by `data-diag-copy` instead.
- Opening `dialog "手动复制诊断信息"` may close `账号菜单`; reopen the menu only if it is hidden.
- A menu copy within 5 minutes of a silent failure still reports that failure (not `manual_snapshot`), even after the dot has cleared.
- Expected validation errors on auth forms (`invalid_credentials`, `email_taken`, `handle_taken`, `invite_not_usable`, `invalid_request` at 400/422) and client-side checks (`请输入有效的邮箱地址。`, `密码要有 8 到 200 个字符。`) intentionally omit the inline `复制诊断` button.
- Signing out or switching accounts clears the diagnostic buffer and any active silent-alert dot so one account's traces never leak into another's report.
- Routes set on `page` survive reloads and account switches on that page; unroute each before moving on, or the next step (or the next account) sees the injected failure too.
- `页面出现异常` has no trigger in a running instance; it needs a render-time throw.
