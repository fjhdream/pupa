# Assign work

A person in a delivery writes a message in the composer, mentions an agent with `@`, and sends it. The mention gives the agent the message as work, and a run card appears under the message.

## Sub-features

- `assign-menu` opens a member menu on `@` (matching handle or display name prefix, never inside an email address) with agents first (showing their thinking mark, e.g. `medium`), then people, never yourself, listing blocked agents separately under `还不能提及`, and inserts the chosen handle from keyboard (`ArrowDown`/`ArrowUp`/`Tab`/`Enter`) or mouse.
- `assign-once` reveals `.mention-once` (`这一次 · <Agent>`) above the composer whenever the draft mentions a Claude Code, Codex, or Antigravity agent (not rendered for Grok CLI; for Antigravity `Orchestrator`, `.mention-once` renders empty with no controls inside), letting the user override `思考强度`, `超级编码`, or `速度` for that single send without changing the agent's defaults.
- `assign-send` sends on Enter, preserves `Shift+Enter` line breaks as `<br>` in the posted message, keeps the text while an input method is composing, rejects whitespace- or invisible-only text (such as U+200B, disabling `发送` and returning 400 with no images), and shows `aria-busy="true"` while a send is in flight. The placeholder names the first unblocked agent (`用 @claude 交办`) or `写点什么… 用 @ 交办` when none exist. For attaching files and sending attachment-only messages, see [Chat attachments](./attachments.md).
- `assign-draft` saves unsent composer text in `sessionStorage` per user and delivery (`pupa:composer-draft:<userId>:<deliveryId>`), restoring it after reloads or switching between rooms in the same tab and clearing it once sent or emptied.
- `assign-run` queues one run per unique agent the message mentions (deduplicating repeated mentions of the same agent), and shows each mention as a chip.
- `assign-person` shows a mentioned person as a chip and queues nothing.
- `assign-code` treats a handle written inside inline or fenced code as text, with no chip and no run.
- `assign-retry` keeps the text (and ready attachments/thinking overrides), distinguishes server rejection (`没有发出去`) from a missing acknowledgement (`发送结果未确认`) with an inline `复制诊断` button, and reuses the same `clientMessageId` on retry so a dropped response (`connectionreset`) never duplicates the message or runs.

## How to get to it (user POV)

- Type in the textbox named `消息` at the bottom of a room, pick members from `@` via keyboard or click, optionally adjust `这一次 · <Agent>`, and press Enter.
- Type in the same textbox (or attach images) and choose the `发送` button.

## Driving it with pupa-verify

Preconditions:

- A room is open with an agent named `Claude` whose handle is `claude`.
- The menu-order and two-agent steps also need a second agent, such as `Reviewer` with the handle `reviewer`.
- The menu-order and person steps also need a second person in the room, such as `Ben`, set up as [the index](./README.md) describes.

In every step `composer` is `page.getByRole("textbox", { name: "消息" })`, `menu` is `page.getByRole("listbox", { name: "提及成员" })`, and `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Open the menu.** Call `composer.pressSequentially("@cl")`. `menu` appears, and its one option matches `/Claude@claude/` (showing `Agent` and its thinking mark such as `medium`). With the text `@`, the options match `/Claude@claude/`, `/Reviewer@reviewer/`, and `/Ben@ben/` in that order, and none contains `Operator`. Blocked agents appear under `page.getByRole("list", { name: "还不能提及" })` instead of `menu` (see [Run an agent on a machine](./run-on-a-machine.md)).
- **Move and pick.** With the text `@`, the first option has `aria-selected="true"`. `composer.press("ArrowDown")` selects the second (`ArrowUp` wraps), and `composer.press("Tab")` makes the composer hold `@reviewer ` and hides `menu`.
- **Pick from the keyboard and override thinking once.** In an empty composer, call `composer.pressSequentially("@cl")` and `composer.press("Enter")`. The composer holds `@claude ` and `menu` is hidden. `page.locator(".mention-once")` shows `这一次 · Claude` with `思考强度 medium` and `超级编码 off`. Open `思考强度 medium` and check `xhigh`: the button becomes `思考强度 xhigh`, and after sending the override resets while Claude's saved default in `成员` stays `medium`.
- **Send.** Type the request after the handle, press `Shift+Enter`, type a second line, and call `composer.press("Enter")`. The composer is empty. The timeline `article` preserves the line break (`<br>`), its `.mention-agent` reads `@claude`, and a run card appears.
- **Send by button, invisible-only guard, and draft persistence.** `page.getByRole("button", { name: "发送" })` is disabled while the composer has neither visible text nor ready images (whitespace-only and invisible Unicode such as `"\u200B"` count as empty and return 400 from `POST /api/deliveries/<id>/messages`), while a send is in flight (`aria-busy="true"`), while an attachment is uploading/failed, or while a mentioned agent is blocked. Typing a draft, switching to another room (or reloading), and returning restores the draft; clearing or sending removes it. Fill the composer and click `发送`. The composer is empty and the timeline has the message.
- **Compose with an input method.** Call `composer.dispatchEvent("keydown", { key: "Enter", isComposing: true })`. The composer's value is unchanged.
- **Mention two agents (and deduplicate).** Send `@claude @reviewer <request>`. One group named `/^2 个 Agent/` appears under that message containing `/^Claude 的运行/` and `/^Reviewer 的运行/` while active (the group collapses once both settle). Sending `@claude @claude <request>` creates only one `1 个 Agent` group with one `run.queued`.
- **Mention a person.** Send `@ben <text>`. The new `article` has a `.mention-human` that reads `@ben`, has no `.mention-agent`, and no run card appears.
- **Quote a handle.** Send ``输入 `@claude` 可以派活``. The new `article` has a `code` element that reads `@claude`, has no `.mention-agent`, and no run card appears.
- **Fail a send and retry idempotently.** Route `**/api/deliveries/<delivery id>/messages` to abort with `connectionrefused` and send: `page.locator(".composer").getByRole("alert")` reads `连接中断，发送结果未确认。恢复连接后可原样重试。`, an inline `复制诊断` button appears beside it, and the composer keeps the text. Unroute, then intercept once with `await route.fetch(); await route.abort("connectionreset");` and press Enter: the alert reappears and the text stays, even though the server saved the message. Press Enter once more: the composer clears, the alert hides, and the timeline contains the message exactly once (same `clientMessageId` reused). Repeat with a ready attachment or a changed effort setting, switching deliveries in the same tab before releasing the first response. Verify both requests have identical bodies and the other delivery keeps its draft.
- **Close the menu.** Call `composer.pressSequentially("@cl")` and `composer.press("Escape")`. `menu` is hidden and the composer still holds `@cl`.
- **Proof.** Call `evidence()` with `.mention-once` adjusted and again after the run card appears. `pupa-verify timeline <delivery id>` shows each mentioning `message.posted` followed by one `run.queued` per unique agent (with `context.patched` in between only when an agreement line actually changes context), and no `run.queued` for person or quoted mentions. Inspect `.verify/<run>/artifacts/timelines/<delivery id>.jsonl` to verify `run.thinking.effort === "xhigh"` on the overridden run.

## Gotchas

- Enter and `Shift+Enter` both pick from the menu while the menu is open. A composer that holds only `@claude` has the menu open, so the first Enter inserts the handle and sends nothing. Put text after the handle before you press Enter.
- `Escape` keeps the menu closed while the query still starts with the dismissed text, for example typing more letters after `@cl`. Shortening that query, such as back to `@c`, opens the menu on that edit. Clearing the composer waits for the next `@`. Run the `Escape` step after the steps that pick from the menu.
- `composer.fill()` replaces the text in one step. Use `pressSequentially()` when the step under test is typing.
- A handle the room does not know, such as `@zz`, stays plain text and opens no menu.
- A message from a member starts a run too, as [What a member may see and do](./member-access.md) shows.
