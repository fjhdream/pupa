# Theme and appearance

A signed-in person chooses between following the system color scheme, light mode, or dark mode from the one-row icon picker inside `账号菜单`. The choice persists in a cookie across reloads and syncs live to other open tabs.

## Sub-features

- `theme-system` follows `prefers-color-scheme` by default (`跟随系统`) and updates live when the OS/browser scheme changes.
- `theme-pick` switches explicitly to `日间` (`light`) or `夜间` (`dark`), updating `document.documentElement.dataset.theme`, `<meta name="theme-color">`, and the `pupa.theme` cookie.
- `theme-persist` keeps an explicit choice across page reloads regardless of the system scheme, and clears the cookie when returning to `跟随系统`.
- `theme-sync` updates other open tabs of the same browser immediately without a reload.

## How to get to it (user POV)

- Open the account row (`当前账号`) at the bottom of the sidebar. Inside `账号菜单`, between the two dividers (right above `复制诊断信息`), choose `跟随系统`, `日间`, or `夜间` in the `外观` row.

## Driving it with pupa-verify

Preconditions:

- `page` is signed in as Operator.
- For cross-tab sync, open a second tab in the same context: `const other = await page.context().newPage()`.

In every step `account` is `page.getByRole("region", { name: "当前账号" })`, `menu` is `page.getByRole("dialog", { name: "账号菜单" })`, and `picker` is `menu.getByRole("group", { name: "外观" })`.

- **Follow the system scheme.** Call `page.emulateMedia({ colorScheme: "dark" })` and `page.goto("/")`. `page.evaluate(() => document.documentElement.dataset.theme)` is `"dark"`. Call `page.emulateMedia({ colorScheme: "light" })`; `dataset.theme` becomes `"light"`.
- **Inspect the picker.** Click `account.getByRole("button").first()`. `picker` is visible, and `picker.getByRole("radio", { name: "跟随系统" })` is checked. Call `evidence("01-theme-light")`.
- **Switch to dark mode and sync tabs.** Call `other.emulateMedia({ colorScheme: "light" })` and `other.goto("/")` (`other`'s `dataset.theme` is `"light"`). On `page`, click `picker.getByTitle("夜间", { exact: true })`. `picker.getByRole("radio", { name: "夜间" })` is checked, `page`'s `dataset.theme` is `"dark"`, `other`'s `dataset.theme` becomes `"dark"` without a reload, and `document.cookie` contains `pupa.theme=dark`. Call `evidence("02-theme-dark")`.
- **Survive reload.** Call `page.reload()` while light media is still emulated. `dataset.theme` stays `"dark"`.
- **Switch to light mode and back to system.** Open `menu`, click `picker.getByTitle("日间", { exact: true })`, and call `page.emulateMedia({ colorScheme: "dark" })`: both `page` and `other` stay `"light"`. Click `picker.getByTitle("跟随系统", { exact: true })`: the `pupa.theme` cookie is cleared, `page`'s `dataset.theme` becomes `"dark"` (matching its dark media), and `other` resolves `"system"` against its own emulated media (`"light"` while left on light media, or `"dark"` if `other.emulateMedia({ colorScheme: "dark" })` was also called). Close `other`.
- **Proof.** Call `evidence()` with `账号菜单` open in both light and dark modes.

## Gotchas

- The three options are icon-only radio buttons whose visible `<label>` carries `title` (`跟随系统`, `日间`, `夜间`) and `.sr-only` text for the radio's accessible name. The hidden `<input type="radio">` has `opacity: 0` and `pointer-events: none`, so click the label via `picker.getByTitle("夜间", { exact: true })` and assert selection on `picker.getByRole("radio", { name: "夜间" })`.
- `BroadcastChannel` syncs the theme choice (`system`, `light`, or `dark`), not the resolved color. When switching back to `跟随系统`, each tab resolves `system` against its own `prefers-color-scheme`, so emulate the same media on every tab where you expect the same resolved `dataset.theme`.
- Reset the choice back to `跟随系统` at the end of a journey if later tests on the same browser context expect the default light/system theme.
