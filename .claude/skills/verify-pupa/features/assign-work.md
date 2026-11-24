# Assign work

A user writes a message in the composer, mentions an agent with `@`, and sends it. The mention gives the agent the message as work, and a run card appears under the message.

## Sub-features

- `assign-menu` opens a member menu on `@`, agents first, and inserts the chosen handle from the keyboard.
- `assign-send` sends on Enter, adds a line on Shift+Enter, and keeps the text while an input method is composing.
- `assign-run` queues one run for each agent the message mentions, and shows the mention as a chip.
- `assign-code` treats a handle written inside code as text: no chip and no run.
- `assign-retry` keeps the text and says why when a send fails.

## How to get to it (user POV)

- Type in the textbox named `消息` at the bottom of a room and press Enter.
- Type in the same textbox and choose the `发送` button.

## Driving it with pupa-verify

Preconditions:

- A room is open with an agent named `Claude` whose handle is `claude`.
- The menu-order step also needs a second agent, such as `Reviewer` with the handle `reviewer`.

In every step `composer` is `page.getByRole("textbox", { name: "消息" })` and `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Open the menu.** Call `composer.pressSequentially("@cl")`. `page.getByRole("listbox", { name: "提及成员" })` appears, and its one option matches `/Claude@claude/`. With two agents and the text `@`, the options list `Claude` before `Reviewer`.
- **Pick from the keyboard.** Call `composer.press("Enter")`. The composer holds `@claude ` and the menu is hidden. `Tab` inserts too, `ArrowDown` moves the selection, and `Escape` closes the menu.
- **Send.** Type the request after the handle and call `composer.press("Enter")`. The composer is empty. The timeline has an `article` with the request, and its `.mention-agent` reads `@claude`. A run card appears.
- **Send by button.** Fill the composer and call `page.getByRole("button", { name: "发送" }).click()`. The button is disabled while the composer is empty.
- **Add a line.** Call `composer.press("Shift+Enter")`. The composer's value gains a newline and nothing is sent.
- **Compose with an input method.** Call `composer.dispatchEvent("keydown", { key: "Enter", isComposing: true })`. The composer's value is unchanged.
- **Quote a handle.** Send ``输入 `@claude` 可以派活``. The new `article` has a `code` element that reads `@claude`, has no `.mention-agent`, and no run card appears.
- **Fail a send.** Call `page.route("**/api/deliveries/<delivery id>/messages", (route) => route.abort("connectionrefused"))` and send. `page.getByRole("alert")` reads `没有发出去：连不上 Pupa 服务。请确认它正在运行，然后重试。` and the composer keeps the text. After `page.unroute(…)`, Enter sends it and the alert is hidden.
- **Proof.** Call `evidence()` with the composer filled and again after the run card appears. `pupa-verify timeline <delivery id>` shows `message.posted` followed by one `run.queued`. For the quoted handle it shows `message.posted` with no `run.queued` after it.

## Gotchas

- Enter picks from the menu while the menu is open. A composer that holds only `@claude` has the menu open, so the first Enter inserts the handle and sends nothing. Put text after the handle before you press Enter.
- `composer.fill()` replaces the text in one step. Use `pressSequentially()` when the step under test is typing.
- Only a human's message starts a run. A handle in an agent's reply renders as a chip and queues nothing.
- A handle the room does not know, such as `@zz`, stays plain text and opens no menu.
