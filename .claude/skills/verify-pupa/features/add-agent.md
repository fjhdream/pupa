# Add an agent

A person in a delivery adds an agent by giving it a name, a handle to mention it by, a program (Claude Code, Codex, Grok CLI, or Antigravity CLI), a model, thinking and speed defaults, permission settings, a place to run, and workspace and sync settings (`Pupa 远程工作桌` or a machine's declared `--mount` directory, with `自动同步` or `手动按需同步`). The agent then appears in the member panel and can be assigned work.

## Sub-features

- `agent-add` adds an agent and announces it in the timeline with its model and where it runs.
- `agent-defaults` opens the dialog with the name `Claude`, the handle `claude`, the program `Claude Code`, the model `Opus 5.5（默认）` (`claude-opus-5-5`), `思考强度 medium`, `超级编码 off`, when allowed to run server agents the place `服务器`, and `工作区与同步` set to `Pupa 远程工作桌` + `自动同步`.
- `agent-program` switches among Claude Code, Codex, Grok CLI, and Antigravity CLI. The model and thinking controls reset to that program's defaults on every switch. The name changes only while untouched, and the handle follows the name while untouched. Only Claude Code may use `服务器` (when allowed, `程序` always displays `只有 Claude Code 可以在服务器上运行，其他程序需用自己的机器。`).
- `agent-thinking` shows `思考与速度` controls for Claude Code (`思考强度` default `medium`, `超级编码` `off`/`ultracode`), Codex (`思考强度`, `速度` `关`/`fast`/`ultrafast`), and Antigravity CLI (`思考强度` per-model, hidden on `Orchestrator`, showing `这个模型没有<effort>。` when switching to a model that lacks the chosen tier). Grok CLI hides `思考与速度`.
- `agent-workspace` shows `工作区与同步` whenever a host is selected: fixed `Pupa 远程工作桌` on `服务器`, or radio choices for `Pupa 远程工作桌` (default) and any `--mount` directories declared on the selected machine (radio accessible name is the mount's `label`, description `本机挂载目录 · <name>`, or a `--mount 名称=目录` hint when none exist), plus `同步方式` (`自动同步` default vs `手动按需同步`).
- `agent-handle` derives the handle from the name until the user edits the handle (a name with no ASCII letters/digits, such as `校对`, auto-suggests the first untaken `agent`, `agent-2`, …). Empty name/handle or invalid syntax sets `aria-invalid="true"` with an inline alert.
- `agent-taken` rejects a handle another member has, focusing `提及名` beside the alert.
- `agent-roster` counts the agent on the header's `成员（N）` button and lists it in the member panel with its host, model, thinking mark, workspace backing/revision (`远程工作桌 r<N>` or `本机挂载:<name>`), and sync controls (`自动同步`/`手动同步`, `拉取`/`推送`).
- `agent-consent` keeps `添加 Agent` disabled for a place on a machine until the person ticks the box that lets everyone in the delivery run commands there. [Run an agent on a machine](./run-on-a-machine.md) drives it.
- `agent-permissions` shows the chosen program's own flags, one collapsed row each, inside the group `运行权限`, preserving drafts per program across switches. Claude Code starts with `--permission-mode auto`, `--permission-prompts none`, and `--allow-read / --allow-domain / --allow-env` (`仅 Claude Code`, rejecting `~/`, relative paths, non-hostnames, and blocked loader/`DATABASE_URL` env vars). Codex starts with `--ask-for-approval never` and `--sandbox workspace-write`. Grok CLI starts with `--sandbox enabled` and `--force` 不传. Antigravity CLI starts with `--mode auto` and `--dangerously-skip-permissions` 不传. Loosening access (`bypassPermissions` or any `--allow-*` on Claude Code, Codex `danger-full-access`, Grok CLI `--sandbox disabled` or `--force`, Antigravity `--dangerously-skip-permissions`) disables `添加 Agent` until the risk checkbox matching `/我了解放宽或关闭这些限制/` is ticked. `--permission-prompts host` and Codex `--ask-for-approval on-request` are labeled `新能力`, say the group has no approval entry, and cannot be submitted.

## How to get to it (user POV)

- Above 650 CSS pixels, choose `添加 Agent` in the room header.
- At 650 CSS pixels or narrower, open `成员` and choose `添加 Agent`.

## Driving it with pupa-verify

Preconditions:

- A room is open that Operator owns. Create one through the browser or over HTTP.

In every step `dialog` is `page.getByRole("dialog", { name: "添加 Agent" })` and `programs` is `dialog.getByRole("group", { name: "程序" })`.

- **Open from the header.** Call `page.locator(".room-header").getByRole("button", { name: "添加 Agent" }).click()`. `dialog` appears.
- **Open on a phone.** Set the viewport to 320 × 640. Open the button named `成员（N）`, then choose `添加 Agent`. Press Escape and verify that focus returns to the members button.
- **Check the defaults.** Claude Code is selected. The name is `Claude`, the handle is `claude`, and the default model is `Opus 5.5（默认）`. With the server selected, check that the closed `高级设置` summary shows `远程工作桌 · 自动同步`. Expand it to inspect thinking, workspace and permissions.
- **Switch programs and check thinking.**
  - Check `programs.getByRole("radio", { name: "Codex", exact: true })` before editing name or handle: name becomes `Codex`, handle `codex`, model `gpt-6.2-sol`, `服务器` disappears, `工作区与同步` hides when no machine exists, `dialog.getByRole("status")` shows `暂无可用的运行位置。`, and thinking shows `思考强度` and `速度` (no `超级编码`).
  - Check `programs.getByRole("radio", { name: "Grok CLI", exact: true })`: name becomes `Grok`, handle `grok`, model `grok-4.7`, and `思考强度` has count 0.
  - Check `programs.getByRole("radio", { name: "Antigravity CLI", exact: true })`: name becomes `Antigravity`, handle `antigravity`, model `gemini-4-hydrogen` (`Gemini 4 Hydrogen（默认）`). Select `Claude Sonnet 5.5`, open `思考强度`, check `high`, then select `Orchestrator`: the dialog shows `这个模型没有high。` and `思考强度` has count 0. In `运行权限`, opening `--dangerously-skip-permissions` and checking it shows `这是高风险选项。` and `会自动批准每一次工具调用，包括写文件和执行命令。`; uncheck it.
- **Return to Claude Code.** Check `programs.getByRole("radio", { name: "Claude Code", exact: true })`. The model returns to `claude-opus-5-5`, untouched name/handle return to `Claude`/`claude`, and `服务器` is checked again.
- **Choose a model, thinking level, and sync mode.** Call `dialog.getByLabel("模型").selectOption({ label: "Haiku 5.5" })`. Optionally open `思考强度 medium` and check `high` (`exact: true`) and check `手动按需同步` under `radiogroup "同步方式"`.
- **Read the permission rows.** `perms = dialog.getByRole("group", { name: "运行权限" })` shows three collapsed buttons (`--permission-mode` with `auto`, `--permission-prompts` with `none`, and `--allow-read / --allow-domain / --allow-env` with `仅 Claude Code`) and no radios until opened.
  - Open `--permission-mode` and check `bypassPermissions`: `添加 Agent` is disabled until `perms.getByRole("checkbox", { name: /我了解放宽或关闭这些限制/ })` is checked, and `perms` contains `包括以后加入的人`, `每次运行都关掉 Pupa 的沙箱`, `工作目录以外的路径`, `没有沙箱的 shell`, `其他 Agent 的限制就不能保证`, and (when `host` is `服务器`) `整个 Pupa 数据库` and `每一个交付`. It does not say `这一次运行`, `安全检查会被跳过`, `请管理员新建一个交付`, or `文件工具仍然只能用工作目录`. Switch back to `auto` (`/^auto/`) before submitting so the test agent does not stay in bypass mode.
  - Open `--permission-prompts` and check `/^host/`: `perms` shows `新能力` and `群里目前没有审批入口`, and `添加 Agent` stays disabled. Check `/^none/` again.
  - Open `--allow-read / --allow-domain / --allow-env`, fill `--allow-env` with `DATABASE_URL`: `perms.getByRole("alert")` appears and `添加 Agent` is disabled. Clear `--allow-env` before submitting.
- **Add.** With the name and handle at `Claude`/`claude`, call `dialog.getByRole("button", { name: "添加 Agent" }).click()`. The dialog closes. The timeline shows `Claude 加入了交付 · Haiku 5.5 · 在服务器上运行`. The heading `还没有 Agent` is gone. The header button `成员（1）` becomes `成员（2）`. The empty-room placeholder `写点什么… 用 @ 交办` becomes `用 @claude 交办`.
- **See it in the panel.** Call `page.getByRole("button", { name: "成员（2）" }).click()`. `page.getByRole("dialog", { name: "成员" }).getByRole("list", { name: "Agent" }).getByRole("listitem")` has one item that contains `Claude`, `@claude`, `服务器`, `Haiku 5.5`, the chosen thinking mark (`medium` by default, or `high` if changed), `远程工作桌`, `r0`, `group "同步模式"` (`自动同步`/`手动同步`), `拉取`, and `推送`. `Escape` closes the panel.
- **Reject a taken handle.** Open the dialog again and add with the defaults. `提及名` receives focus with `aria-invalid="true"`, and `dialog` contains `@claude 已经被这个交付的成员占用了`. Filling `提及名` with `claude-2` sets `aria-invalid="false"`. Close with `page.keyboard.press("Escape")`.
- **Derive the handle.** In a newly opened dialog, call `dialog.getByLabel("名称").fill("校对")` before touching `提及名`: `提及名` becomes `agent`. Call `dialog.getByLabel("名称").fill("Code Reviewer")`: `提及名` becomes `code-reviewer`. After `dialog.getByLabel("提及名").fill("rev")`, changing the name leaves `rev` in place. Close with `page.keyboard.press("Escape")` so the edited agent is not added.
- **Proof.** Call `evidence()` on the filled dialog (including the bypass disclosure) and on the room and member panel after the join line appears. `pupa-verify timeline <delivery id>` shows `member.joined agent @claude on the server`, and the saved `.jsonl` timeline records the agent's `model`, `thinking`, `permissions`, and `workspace`.

## Gotchas

- The `服务器` radio shows for any room member who satisfies `runServerAgents` in that delivery's team (the platform administrator, or a team `owner`/`admin` when the team has `server_agents` — true for `默认团队`, false for newly created teams until granted). Operator is the platform administrator of a verify instance. Everyone else places an agent on one of their own machines, as [Run an agent on a machine](./run-on-a-machine.md) shows.
- `服务器` needs no consent box. A machine radio does, so a step that picks a machine also ticks the checkbox named `我同意交付里的所有人让它在「<machine>」上运行命令` (when two machines share a name, both the radio and the consent checkbox disambiguate them with ` · <last 6 chars of machineId>`). The machine's chosen program must already show `可用` (accessible name `可以正常使用`). While it shows `检查中` (`正在检查`) or `还不能用`, `添加 Agent` stays disabled and `dialog.getByRole("status")` says what to wait for or fix. On a scripted machine, Grok CLI and Antigravity CLI stay `还不能用` unless `pupa-verify machine` was started with `--ready grok` / `--ready antigravity` (`--ready cursor` is kept as an alias for `grok`).
- Adding an agent on the server closes the open invite links of every inviter in the delivery who lacks `runServerAgents` in that team, as [Invite a member](./invite-a-member.md) shows.
- Scope program radio locators to `dialog.getByRole("group", { name: "程序" })` with `{ exact: true }` so they cannot collide with machine names containing `Codex` or `Grok CLI`.
- The dialog keeps what you typed until it closes, and permission drafts persist per program across switches. Reset `--permission-mode` back to `auto` after checking `bypassPermissions`, or add the agent later steps rely on from a newly opened dialog.
- The room has one entry for adding an Agent. Scope the submit button to the open dialog. The same name is used for both.
- When sending `POST /api/deliveries/:id/agents` over HTTP for preconditions, the request fields are `displayName`, `handle`, `runner` (`"claude-code"`, `"codex"`, `"cursor"` for Grok CLI, or `"antigravity"`), `model`, and `host` (optional `workspace`, `thinking`, `permissions`).
- The handle is what `@` matches. Recipes in the other feature files assume the handle `claude` and the name `Claude`.
