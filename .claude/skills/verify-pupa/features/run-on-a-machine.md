# Run an agent on a machine

A person adds their own computer as a machine, starts the machine program there and pastes the token Pupa shows once when the program asks, and places an agent on it. Placing it hands the agent to the whole delivery: anyone in it can make it run commands on that computer. That agent's runs happen on the computer, and everyone in the room sees them.

## Sub-features

- `machine-add` adds a machine in `我的机器` and shows its start command, which has no token, and its token once.
- `machine-online` shows a machine as `在线` while its program is connected and `离线` otherwise. While it is online, `连接状态` lists Claude Code, Codex, and Cursor as `正在检查`, `可以正常使用`, or `还不能用`. `可以正常使用` means that program is installed and logged in. Claude Code also needs version 2.1.295 or newer; an older `claude` stays `还不能用` and the note says to upgrade. `还不能用` also says `已安装` or `未安装`, `已登录` or `未登录`, and what to fix. A scripted machine reports Claude Code and Codex as `可以正常使用`, and Cursor as `还不能用`, because the fake `agent status` says it is not logged in. A live machine probes `claude`, `codex`, and `agent` on PATH, and a run uses the same command the probe accepted.
- `machine-place` offers each of the person's own machines as a `运行位置` radio, beside `服务器` for the administrator.
- `machine-consent` explains that everyone in the delivery, later members included, can make the agent run commands on the machine with its owner's Claude credits, and enables `添加 Agent` only after the owner ticks the consent box.
- `machine-run` runs the agent's work on the machine and shows the run and the reply to everyone in the room.
- `machine-offline` marks an agent whose machine is not connected. Its row in `成员（N）` shows the badge `离线`, whose `title` is the hint. The @ menu lists it under `还不能提及` with that hint, `发送` stays disabled, and the server refuses the message with 409 `program_not_ready`, so nothing is stored. An agent whose program is `正在检查` or `还不能用` is marked and refused the same way, with that badge. A run that was still queued when the machine dropped fails as `machine-offline`.
- `machine-revoke` removes a machine, and its token stops working.

## How to get to it (user POV)

- Open the account row at the bottom of the sidebar, then choose `我的机器`.
- Choose `打开我的机器` or `管理我的机器` in the `添加 Agent` dialog.

## Driving it with pupa-verify

Preconditions:

- A room is open that Operator owns, and Ben joined it as [the index](./README.md) describes. `ben` is his page and has no machine.
- `pupa-verify machine` runs `src/machine/main.ts`. On a scripted instance it puts fake `claude`, `codex`, and `agent` ahead on `PATH`, from `e2e/fake-programs.ts`. Those shims are outside the project directory, under the system temporary directory or `~/.pupa/verify-bin`. The directory is created with mode `0700`. A symlink or another user's directory is refused, and another machine in the run reuses the directory when this user still owns it. `machine` records the directory it chose, and `stop` removes that directory. `machine` refuses when both sit inside the project. A Codex job finishes with `machineReply` from `e2e/contract.ts` and writes `from-codex.md`. There is no `e2e/machine.ts`.

In every step `dialog` is `ben.getByRole("dialog", { name: "我的机器" })`, and `row` is `dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" })`.

- **Open the dialog.** Call `ben.getByRole("region", { name: "当前账号" }).getByRole("button").click()`, then `ben.getByRole("region", { name: "当前账号" }).getByRole("button", { name: "我的机器" }).click()`. `dialog` contains `还没有机器。`, and its `添加机器` button is disabled.
- **Add a machine.** Fill `dialog.getByLabel("机器名称")` with `Ben 的笔记本` and click `添加机器`. `dialog.getByRole("region", { name: "新机器的令牌" })` contains `「Ben 的笔记本」已添加`. `dialog.getByRole("textbox", { name: "令牌" })` holds a value that matches `/^pmt_[A-Za-z0-9_-]{43}$/`. `dialog.getByRole("figure", { name: "启动命令" }).locator("pre")` reads `pnpm -C <Pupa 的代码目录> machine --server http://127.0.0.1:<port>` and does not contain the token. `dialog` contains `在那台电脑上运行下面的命令。Agent 在交付的工作目录里工作，这个目录要在那台电脑上。`, `程序显示 Machine token 时，粘贴下面的令牌并按回车。`, and `令牌只显示这一次`, and `row` contains `离线`.
- **Start it.** Call ``execFileSync(process.execPath, [".claude/skills/verify-pupa/scripts/pupa-verify.ts", "machine", `--run=${process.env.PUPA_VERIFY_RUN}`], { input: `${token}\n`, encoding: "utf8" })``. It returns a line that matches `/^machine\s+\d{2}, pid (\d+), connected to http/m`, and a `dir` line that names the machine's own directory. `row` comes to contain `在线`. Claude Code and Codex come to contain `可以正常使用`. Cursor contains `还不能用`. `添加 Agent` stays disabled for a program that is not `可以正常使用`, even after the consent box is ticked, and the server answers `program_not_ready` to the same request. A scripted machine's programs never change, so the only refused `@` a journey here reaches is an agent on a stopped or revoked machine.
- **See the token only once.** Click `完成` and open the dialog again. `row` is there, the `令牌` textbox has count 0, and `机器名称` is back.
- **Place an agent as a member.** Open `添加 Agent` from Ben's room header. `getByRole("radio", { name: "Ben 的笔记本" })` is checked and its accessible description contains `在线`. There is no `服务器` radio. Fill `名称` with `Ben 的 Claude`, and `提及名` becomes `ben-claude`.
- **Consent.** With Claude Code selected, the dialog contains `交付里的每个人，包括以后加入的人，都能 @ 它在这台电脑上运行命令，花的是你的 Claude 额度。`. Codex says `Codex 额度` and Cursor says `Cursor 额度`. `consent = addAgent.getByRole("checkbox", { name: "我同意交付里的所有人让它在「Ben 的笔记本」上运行命令" })` is not checked, and the dialog's `添加 Agent` button is disabled. After `consent.check()` it is enabled. Click it. Both people's timelines show `Ben 的 Claude 加入了交付 · Opus 5.5 · 在「Ben 的笔记本」上运行`.
- **Place an agent as the administrator.** Add a machine named `Operator 的台式机` in Operator's own `我的机器`. Its list has no `Ben 的笔记本`. In Operator's `添加 Agent`, the radio `服务器` is checked and the dialog has no consent box. The radio `Operator 的台式机` is beside it and not checked, and there is no radio `Ben 的笔记本`. Checking `Operator 的台式机` shows the consent box and disables `添加 Agent`. Ticking the box leaves it disabled, because that machine is offline.
- **Run on it.** The scripted `claude` command only answers `--version` and `auth status`, so a scripted run uses Codex. Before adding, check `Codex`, fill `名称` with `Ben 的 Codex`, and leave `提及名` so it becomes `ben-codex`. Tick the consent box and add. On `ben`, send `@ben-codex 看一下项目目录`. On both pages, the group `/^\d+ 个 Agent/` reaches `succeeded`. The timeline contains `我在 Ben 的电脑上写好了 from-codex.md。`. The delivery's 工作目录, the `title` of the room header's `.path` on Operator's page, contains `from-codex.md`. The machine's own directory, from the `dir` line of `machine`, does not. A live run can use Claude Code when that probe says `可以正常使用`.
- **Stop the machine.** Call `process.kill(pid, "SIGTERM")` with the pid that `machine` printed. Open `dialog` again. `row` contains `离线`.
- **Mention it while it is stopped.** The hint is `「Ben 的笔记本」还没连上。请先在那台电脑上启动机器程序，连上后再试。`. On `ben`, click the header button `成员（N）`. In `ben.getByRole("dialog", { name: "成员" }).getByRole("list", { name: "Agent" })`, the row with `@ben-codex` has the badge `离线`, whose `title` is the hint. Fill `消息` with `@ben-codex`. `ben.getByRole("list", { name: "还不能提及" })` contains `@ben-codex` and the hint, and there is no listbox `提及成员`. Fill `消息` with `@ben-codex 再看一次`. `发送` is disabled, and `消息` has the hint as its accessible description. Enter leaves the text in the box. `ben.request.post("/api/deliveries/<id>/messages", { data: { body: "@ben-codex 再看一次" } })` answers 409 with the code `program_not_ready`, and neither page's timeline contains `再看一次`. While every agent in the room is blocked, the placeholder of `消息` is `写点什么…… 添加 Agent 后，输入 @ 就能把工作交给它` instead of the `输入 @<handle> 把工作交给 <name>，Enter 发送` it showed before the stop.
- **Revoke it.** Call `dialog.getByRole("button", { name: "撤销「Ben 的笔记本」" }).click()`. `dialog` contains `撤销后，这台机器的令牌立即失效`. Click `确认撤销`. `dialog` contains `还没有机器。`. Running `machine` again with the old token on its standard input throws. Its stderr contains `The machine did not connect` and `rejected this machine token`.
- **Proof.** Call `evidence()` on `dialog` with the token, with the machine online, and with it offline, on a room after the run, and on `ben` with the refused draft. `pupa-verify timeline <delivery id>` shows `member.joined agent @ben-codex on machine "Ben 的笔记本"`. The run has `run.progress` lines and ends in `run.finished` with `"kind":"succeeded"`. No `message.posted` or `run.queued` follows it.

## Gotchas

- Read the token before `完成`. The dialog never shows it again.
- Pass the token only as the standard input of `machine`. In its arguments every process on the computer can read it.
- The screenshot and ARIA snapshot of the dialog with the token hold the token. It stops working when the machine is revoked or `pupa-verify stop` deletes the instance.
- `pupa-verify stop` stops every machine of the run. To get an offline machine in the middle of a journey, signal the machine's pid, and leave the instance running.
- Each person sees and places only their own machines. Operator cannot place an agent on Ben's machine.
- The desktop app connects its own computer as a machine when someone signs in there. A `pupa-verify` instance runs the plain server, so that machine never appears here. `e2e/desktop.spec.ts` covers it.
