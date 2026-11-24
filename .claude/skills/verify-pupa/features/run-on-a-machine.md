# Run an agent on a machine

A person adds their own computer as a machine, starts the machine program there with the token Pupa shows once, and places an agent on it. That agent's runs happen on the computer, and everyone in the room sees them.

## Sub-features

- `machine-add` adds a machine in `我的机器` and shows its start command and token once.
- `machine-online` shows a machine as `在线` while its program is connected and `离线` otherwise.
- `machine-place` offers each of the person's own machines as a `运行位置` radio, beside `服务器` for the owner.
- `machine-run` runs the agent's work on the machine and shows the run and the reply to everyone in the room.
- `machine-offline` fails a run whose machine is not connected, and says why on the card.
- `machine-revoke` removes a machine, and its token stops working.

## How to get to it (user POV)

- Choose `我的机器` in the `当前账号` section of the sidebar.
- Choose `打开我的机器` or `管理我的机器` in the `添加 Agent` dialog.

## Driving it with pupa-verify

Preconditions:

- A room is open that Operator owns, and Ben joined it as [the index](./README.md) describes. `ben` is his page and has no machine.
- On a scripted instance the machine program is `e2e/machine.ts`. It finishes every job in about a second with the reply `machineReply` from `e2e/contract.ts`.

In every step `dialog` is `ben.getByRole("dialog", { name: "我的机器" })`, and `row` is `dialog.getByRole("listitem").filter({ hasText: "Ben 的笔记本" })`.

- **Open the dialog.** Call `ben.getByRole("region", { name: "当前账号" }).getByRole("button", { name: "我的机器" }).click()`. `dialog` contains `还没有机器。`, and its `添加机器` button is disabled.
- **Add a machine.** Fill `dialog.getByLabel("机器名称")` with `Ben 的笔记本` and click `添加机器`. `dialog.getByRole("region", { name: "新机器的令牌" })` contains `「Ben 的笔记本」已添加`. `dialog.getByRole("textbox", { name: "令牌" })` holds a value that matches `/^pmt_[A-Za-z0-9_-]{43}$/`. `dialog.getByRole("figure", { name: "启动命令" }).locator("pre")` reads `pnpm machine --server http://127.0.0.1:<port> --token <that token> --dir <你的项目目录>`. `dialog` contains `令牌只显示这一次`, and `row` contains `离线`.
- **Start it.** Call ``execFileSync(process.execPath, [".claude/skills/verify-pupa/scripts/pupa-verify.ts", "machine", token, `--run=${process.env.PUPA_VERIFY_RUN}`], { encoding: "utf8" })``. It returns a line that matches `/^machine\s+\d{2}, pid (\d+), connected to http/m`. `row` comes to contain `在线`.
- **See the token only once.** Click `完成` and open the dialog again. `row` is there, the `令牌` textbox has count 0, and `机器名称` is back.
- **Place an agent as a member.** Open `添加 Agent` from Ben's room header. `getByRole("radio", { name: "Ben 的笔记本" })` is checked and its accessible description contains `在线`. There is no `服务器` radio. Fill `名称` with `Ben 的 Claude`, and `提及名` becomes `ben-claude`. Click `添加 Agent`. Both people's timelines show `Ben 的 Claude 加入了交付 · Opus 5.5 · 在「Ben 的笔记本」上运行`.
- **Place an agent as the owner.** Add a machine named `Operator 的台式机` in Operator's own `我的机器`. Its list has no `Ben 的笔记本`. In Operator's `添加 Agent`, the radio `服务器` is checked, the radio `Operator 的台式机` is beside it and not checked, and there is no radio `Ben 的笔记本`.
- **Run on it.** On `ben`, send `@ben-claude 看一下项目目录`. On both pages, the card `/^Ben 的 Claude 的运行/` reaches `succeeded`, and the timeline contains `这是在 Ben 的电脑上跑出来的结果：工作目录里没有要改的东西。`. On `page`, the `Agent` list of `成员（3）` has a row with `@ben-claude`, `Ben 的笔记本`, and `Opus 5.5`.
- **Stop the machine.** Call `process.kill(pid, "SIGTERM")` with the pid that `machine` printed. Open `dialog` again. `row` contains `离线`.
- **Run while it is stopped.** On `ben`, send `@ben-claude 再看一次`. On both pages, the last card `/^Ben 的 Claude 的运行/` reaches `failed` and contains `The machine this agent runs on is not connected. Start the Pupa machine program there with its token, then mention the agent again.`
- **Revoke it.** Call `dialog.getByRole("button", { name: "撤销「Ben 的笔记本」" }).click()`. `dialog` contains `撤销后，这台机器的令牌立即失效`. Click `确认撤销`. `dialog` contains `还没有机器。`. Running `machine` again with the old token throws. Its stderr contains `The machine did not connect` and `rejected this machine token`.
- **Proof.** Call `evidence()` on `dialog` with the token, with the machine online, and with it offline, and on a room after each run. `pupa-verify timeline <delivery id>` shows `member.joined agent @ben-claude on machine "Ben 的笔记本"`. The first run has `run.progress` lines and ends in `run.finished` with `"kind":"succeeded"`. The second ends in `run.finished` with `"kind":"failed"` and the reason above.

## Gotchas

- Read the token before `完成`. The dialog never shows it again.
- `pupa-verify stop` stops every machine of the run. To get an offline machine in the middle of a journey, signal the machine's pid, and leave the instance running.
- Each person sees and places only their own machines. Operator cannot place an agent on Ben's machine.
