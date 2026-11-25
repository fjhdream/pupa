# Follow a run

A message that mentions agents groups every run it starts under that message, one row per agent. The group stays open while any of those runs is still queued or working, and collapses to a summary once every run has finished, failed, or been stopped. The user can open it again. Inside a row, the chevron shows or hides that agent's steps; the reply stays in the row.

## Sub-features

- `run-group` puts every run started by one message in one group under that message, one row per agent.
- `run-progress` shows a running row with an elapsed time, the latest steps, and a `停止` button. The button reads `正在停止…` while the cancel is in flight.
- `run-finish` collapses a finished group to a summary such as `1 个 Agent · 1 完成` or `3 个 Agent · 3 完成 · 1 步失败`. Opening it shows the rows again. A finished row's chevron shows the steps and leaves the reply visible.
- `run-reply` nests the agent's reply inside its row.
- `run-stop` ends a queued or running run as `已停止` with no reply.
- `run-failure` shows a failed run's error text once its group is open, without opening the steps.
- `run-failed-step` marks a finished run that had a refused or failed step with `N 步失败`, on the row and in a finished group's summary.
- `run-queue` holds a second run for a busy agent as `排队中` and starts it when the first ends. A second message is its own group.

## How to get to it (user POV)

- Send a message that mentions an agent. The card appears under that message.
- Open or reload a room that already has runs.

## Driving it with pupa-verify

Preconditions:

- A room is open with an agent named `Claude` whose handle is `claude`, on the server.
- The failure and failed-step steps need scripted mode.

In every step `group` is `page.getByRole("region", { name: /^\d+ 个 Agent/ })`, `run` is `page.getByRole("region", { name: /^Claude 的运行/ })`, and `timeline` is `page.getByRole("log", { name: "交付动态" })`. A finished group is collapsed, so open `group.getByRole("button", { name: /^\d+ 个 Agent/ })` before reading `run` or the reply.

- **Watch it work.** Send `@claude` with a request. `group` is expanded. `run` reaches `data-state="running"`. `run.locator(".step")` has at least one item, and `run.getByRole("button", { name: "停止" })` is visible.
- **See it finish.** `group` reaches `data-state="succeeded"` and `data-expanded="false"`, and its name matches `/1 个 Agent · 1 完成/`. Open it. `run` is `succeeded`. `run.getByRole("button", { name: /^Claude 完成 · \d+ 步 · .+$/ })` has `aria-expanded="false"`, `run.locator(".step")` has no items, the reply article is still visible, and the `停止` button is gone.
- **Read the reply.** After the group is open, `run.locator('article[data-author="agent"]')` has one item whose `.author` reads `Claude`.
- **Expand the steps.** Click the row's summary button. `run.locator('.step[data-kind="tool"]').first()` is visible with `data-state="succeeded"`, and the reply article is still visible. Click it again and the steps are gone while the reply stays.
- **Stop it.** Send another request. While `run.last()` is `running`, call `run.last().getByRole("button", { name: "停止" }).click()`. The button reads `正在停止…`, then the group collapses. Open it. The row reaches `data-state="cancelled"` and contains `Claude 已停止`. The count of `article[data-author="agent"]` does not change.
- **See a failure.** Send a request that contains `#让它失败`. `group.last()` reaches `data-state="failed"`. Open it. `run.last()` shows the `failureText` from `e2e/contract.ts` before the steps are opened. The button matching `/^Claude 运行失败/` expands to a tool step with `data-state="failed"`.
- **See a failed step.** Send a request that contains `#拒绝一步`. The collapsed group contains `1 步失败`. Open it. `run.last()` is `succeeded` and contains `1 步失败`.
- **Queue a second run.** In a room with no runs, send two requests to `@claude` one after the other. The second group's row is `queued`, contains `排队中`, and has a `停止` button. When the first ends, that row reaches `running`.
- **Stop a queued run.** While the second group is `running`, send a third request. The third group's row is `queued`. Click its `停止` button. Open that group once it collapses. The row reaches `data-state="cancelled"`.
- **Proof.** Call `evidence()` on the running card, on the collapsed card, and on the expanded card. `pupa-verify timeline <delivery id>` shows exactly one `run.finished` for each `run.queued`. A succeeded run has `run.started`, its `run.progress` lines, and the agent's `message.posted` right before `run.finished`. A failed or stopped run ends in `run.finished` with no `message.posted` from the agent, and a run stopped while queued has no `run.started`.

## Gotchas

- `run` matches every open row in the room. A collapsed group does not contain its rows. With more than one open row, select with `.nth()` or `.last()`.
- The scripted agent stays `running` for about 4 seconds. Click `停止` as soon as the row is `running`.
- An expanded row repeats the reply as its last step. Scope a reply assertion to `article[data-author="agent"]`.
- The summary button's name carries the step count and the duration. Match it with a pattern.
- An agent on a machine runs there, and its card fails when the machine is not connected. [Run an agent on a machine](./run-on-a-machine.md) covers that card.
- A run whose sandbox could not start fails with the reason `sandbox-unavailable`, and its card reads `Pupa 没能启动限制 Agent 的沙箱，所以 Agent 没有运行。运行它的电脑是 Linux 时要先装好 bubblewrap，装好后再 @ 它一次。下面是具体原因。` followed by the detail. Only real Claude Code fails this way, so no scripted journey reaches it.
