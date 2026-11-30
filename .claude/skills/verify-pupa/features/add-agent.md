# Add an agent

A person in a delivery adds an agent by giving it a name, a handle to mention it by, a program (Claude Code, Codex, or Cursor), a model for that program, and a place to run. The agent then appears in the member panel and can be assigned work.

## Sub-features

- `agent-add` adds an agent and announces it in the timeline with its model and where it runs.
- `agent-defaults` opens the dialog with the name `Claude`, the handle `claude`, the program `Claude Code`, the model Opus 5.5, and, for an administrator, the place `服务器`.
- `agent-program` switches among Claude Code, Codex, and Cursor. The model changes to that program's default on every switch. The name changes only while the name field is untouched. The handle changes only while the handle field is untouched, and then it is derived from the current name. Only Claude Code may use `服务器`.
- `agent-handle` derives the handle from the name until the user edits the handle.
- `agent-taken` rejects a handle another member has, beside the field.
- `agent-roster` counts the agent on the header's `成员（N）` button and lists it in the member panel.
- `agent-consent` keeps `添加 Agent` disabled for a place on a machine until the person ticks the box that lets everyone in the delivery run commands there. [Run an agent on a machine](./run-on-a-machine.md) drives it.
- `agent-permissions` shows the chosen program's own flags, one collapsed row each, inside the group `运行权限`. Claude Code starts as `--permission-mode auto` and `--permission-prompts none`. Codex starts as `--ask-for-approval never` and `--sandbox workspace-write`. Cursor starts as `--sandbox enabled` and `--force` 不传. Opening one row does not open the others. Switching program replaces the rows. `bypassPermissions`, Codex `danger-full-access`, Cursor sandbox `disabled`, and Cursor `--force` keep `添加 Agent` disabled until the checkbox `我了解放宽或关闭这些限制` is ticked. `--permission-prompts host` and Codex `--ask-for-approval on-request` are labeled `新能力`, say the group has no approval entry, and cannot be submitted.

## How to get to it (user POV)

- Choose `添加 Agent` in the room header.
- In a room with no agent, choose `添加 Agent` in the callout titled `还没有 Agent`. The line under it reads `添加后，在消息里写 @claude 即可交办。`.

## Driving it with pupa-verify

Preconditions:

- A room is open that Operator owns. Create one through the browser or over HTTP.

In every step `dialog` is `page.getByRole("dialog", { name: "添加 Agent" })`.

- **Open from the header.** Call `page.locator(".room-header").getByRole("button", { name: "添加 Agent" }).click()`. `dialog` appears.
- **Open from the callout.** Call `page.locator(".callout").getByRole("button", { name: "添加 Agent" }).click()`. The same dialog appears.
- **Check the defaults.** `dialog.getByLabel("名称")` has the value `Claude`, `dialog.getByLabel("提及名")` has `claude`, the radio `Claude Code` in the group `程序` is checked, `dialog.getByLabel("模型")` has `claude-opus-5-5`, and `dialog.getByRole("radio", { name: "服务器" })` is checked.
- **Choose Codex.** `dialog.getByRole("radio", { name: "Codex" }).check()` before either field is edited. The name becomes `Codex`, the handle becomes `codex`, and the model becomes `gpt-6.2-sol`. The `服务器` radio is gone, and the dialog says Codex and Cursor cannot be placed on the server. Cursor behaves the same way, with the model `grok-4.7`. A typed handle stays. A typed name stays, and an untyped handle follows that name rather than becoming `codex`.
- **Return to Claude Code.** `dialog.getByRole("radio", { name: "Claude Code" }).check()`. The model returns to the Claude default. The name returns only when it was never edited. The handle returns only when it was never typed. `服务器` is available again.
- **Choose a model.** Call `dialog.getByLabel("模型").selectOption({ label: "Haiku 5.5" })`.
- **Read the permission rows.** `dialog.getByRole("group", { name: "运行权限" })` shows a button matching `--permission-mode` that contains `auto`, and one matching `--permission-prompts` that contains `none`, and no radios until a row is opened. Opening `--permission-mode` shows the `plan` radio and does not show the `none` radio. Choosing `bypassPermissions` disables `添加 Agent` until the checkbox matching `我了解放宽或关闭这些限制` is checked, and the dialog contains `包括以后加入的人`, `不受这个选项影响`, `新建一个交付`, and `请管理员`. It does not say `安全检查会被跳过` or `仍然读不到`. File tools stay inside the workspace. Shell commands can also write the workspace's temporary directory and Claude Code's own temporary directory. They can still read outside the home and data directories, and paths listed in `--allow-read`. The dialog contains `临时目录` and does not say `写不出工作目录`. An existing delivery's workspace cannot be changed. Only an administrator can set the workspace on a new delivery. Choosing `--permission-prompts` value `host` shows `新能力` and `群里目前没有审批入口`, and `添加 Agent` stays disabled. Check `none` again before adding. Codex replaces those rows with `--ask-for-approval` containing `never` and `--sandbox` containing `workspace-write`.
- **Add.** With the name and the handle still at their Claude defaults, call `dialog.getByRole("button", { name: "添加 Agent" }).click()`. The dialog closes. The timeline shows `Claude 加入了交付 · Haiku 5.5 · 在服务器上运行`. The heading `还没有 Agent` is gone. The header button `成员（1）` becomes `成员（2）`. The empty-room placeholder `写点什么… 用 @ 交办` becomes `用 @claude 交办`.
- **See it in the panel.** Call `page.getByRole("button", { name: "成员（2）" }).click()`. `page.getByRole("dialog", { name: "成员" }).getByRole("list", { name: "Agent" }).getByRole("listitem")` has one item that contains `Claude`, `@claude`, `服务器`, and `Haiku 5.5`. `Escape` closes the panel.
- **Reject a taken handle.** Open the dialog again and add with the defaults. `提及名` has `aria-invalid="true"`, and `dialog` contains `@claude 已经被这个交付的成员占用了`. Filling `提及名` with `claude-2` sets `aria-invalid="false"`. Close with `page.keyboard.press("Escape")`.
- **Derive the handle.** In a newly opened dialog, call `dialog.getByLabel("名称").fill("Code Reviewer")` before you touch `提及名`. `提及名` becomes `code-reviewer`. After `dialog.getByLabel("提及名").fill("rev")`, changing the name leaves `rev` in place. Close with `page.keyboard.press("Escape")` so the edited agent is not added.
- **Proof.** Call `evidence()` on the filled dialog and on the room after the join line appears. `pupa-verify timeline <delivery id>` shows `member.joined agent @claude on the server`.

## Gotchas

- Only an administrator sees the `服务器` radio, in any delivery they belong to. Operator is the administrator of a verify instance. Everyone else places an agent on one of their own machines, as [Run an agent on a machine](./run-on-a-machine.md) shows.
- `服务器` needs no consent box. A machine radio does, so a step that picks a machine also ticks the checkbox named `我同意交付里的所有人让它在「<machine>」上运行命令`. The machine's chosen program must already show `可用`. Its accessible name is still `可以正常使用`. While it shows `检查中` or `还不能用`, `添加 Agent` stays disabled and the dialog says what to wait for or fix. The accessible name of `检查中` is `正在检查`.
- Adding an agent on the server closes the open invite links of every inviter in the delivery who is not an administrator, as [Invite a member](./invite-a-member.md) shows.
- The dialog keeps what you typed until it closes. Add the agent the later steps rely on from a newly opened dialog.
- A room with no agent has two `添加 Agent` buttons, and the dialog's submit button has the same name. Scope each locator to `.room-header`, `.callout`, or the dialog.
- The handle is what `@` matches. Recipes in the other feature files assume the handle `claude` and the name `Claude`.
