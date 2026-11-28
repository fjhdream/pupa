# Follow a run

A message that mentions agents groups every run it starts under that message, one row per agent. While another agent in the room is still working, the asker's row says `在看 @对方`. Focusing that control shows `读取 @对方 进行中的步骤，不打断它`. After that other run ends, the same row says `@对方 的这次运行已经结束，读到的是结束前记下的步骤。` The line stays after a reload. The group starts open while any of those runs is still queued or working. The same summary button can close it early, and then the reply stays inside the rows. Once every run has finished, failed, or been stopped, the steps collapse to a summary such as `1 个 Agent · 1 完成` or `1 个 Agent · 1 完成 · 1 步失败`, and each finished or failed run's conclusion stays visible above that summary: the agent's reply, or the failure text that says what to do next. A stopped run has no reply. The user can open the summary to see the rows again. A finished row's chevron shows or hides that agent's steps. A running row shows the latest steps, and `显示全部 N 步` when there are more than three.

## Sub-features

- `run-group` puts every run started by one message in one group under that message, one row per agent.
- `run-progress` shows a running row with an elapsed time, the latest steps, and a `停止` button. The button reads `正在停止…` while the cancel is in flight.
- `run-finish` collapses a finished group's steps to a summary such as `1 个 Agent · 1 完成` or `3 个 Agent · 3 完成 · 1 步失败`. The reply or failure stays visible without opening it. Opening the summary shows the rows again. A finished row's chevron shows the steps.
- `run-reply` shows the agent's reply in its row while the group is still working, and above the summary once every run has settled.
- `run-stop` ends a queued or running run as `已停止` with no reply.
- `run-failure` shows a failed run's error text without opening the summary or the steps. While another run in the group is still going, that text sits in the row.
- `run-failed-step` marks a finished row that had a refused or failed step with `N 步失败`. The group's summary adds `N 步失败` only when no row's outcome is failed. A failed run's group summary says `N 失败` and does not repeat `N 步失败`. The failed row's own button still does, as in `Claude 运行失败 · 2 步 · 不到 1 秒 · 1 步失败`.
- `run-queue` holds a second run for a busy agent as `排队中` and starts it when the first ends. A second message is its own group.
- `run-watch` names, on the asker's row, another agent whose stored steps were already in the room when this run started. While that run is still going the row says `在看 @对方`. After it ends, the row says `@对方 的这次运行已经结束，读到的是结束前记下的步骤。`

## How to get to it (user POV)

- Send a message that mentions an agent. The card appears under that message.
- Open or reload a room that already has runs.

## Driving it with pupa-verify

Preconditions:

- A room is open with an agent named `Claude` whose handle is `claude`, on the server.
- The failure and failed-step steps need scripted mode.

In every step `group` is `page.getByRole("region", { name: /^\d+ 个 Agent/ })`, `run` is `page.getByRole("region", { name: /^Claude 的运行/ })`, and `timeline` is `page.getByRole("log", { name: "交付动态" })`. A finished group collapses its rows, so open `group.getByRole("button", { name: /^\d+ 个 Agent/ })` before reading `run`. The reply and the failure text stay in the timeline without that click.

- **Watch it work.** Send `@claude` with a request. `group` is expanded. `run` reaches `data-state="running"`. `run.locator(".step")` has at least one item, and `run.getByRole("button", { name: "停止" })` is visible.
- **See it finish.** `group` reaches `data-state="succeeded"` and `data-expanded="false"`, and its name matches `/1 个 Agent · 1 完成/`. Without opening it, `timeline.locator('article[data-author="agent"]')` has one item whose `.author` reads `Claude`. Open the group. `run` is `succeeded`. `run.getByRole("button", { name: /^Claude 完成 · \d+ 步 · .+$/ })` has `aria-expanded="false"`, `run.locator(".step")` and `run.locator("article")` have no items, the reply article is still visible, and the `停止` button is gone.
- **Read the reply.** While the group is collapsed, that article is in the timeline and not inside `run`.
- **Expand the steps.** Open the group and click the row's summary button. `run.locator('.step[data-kind="tool"]').first()` is visible with `data-state="succeeded"`, and the reply article is still visible. Click it again and the steps are gone while the reply stays.
- **Stop it.** Send another request. While `run.last()` is `running`, call `run.last().getByRole("button", { name: "停止" }).click()`. The button reads `正在停止…`, then the group collapses. Open it. The row reaches `data-state="cancelled"` and contains `Claude 已停止`. The count of `article[data-author="agent"]` does not change.
- **See a failure.** Send a request that contains `#让它失败`. `group.last()` reaches `data-state="failed"` and `data-expanded="false"`. Without opening it, `timeline.locator(".run-conclusion")` shows `Claude 运行失败`, the sentence `Agent 运行出错，下面是它报告的原因。`, and the `failureText` from `e2e/contract.ts`. Open the group. `run.last()` is `failed` and does not repeat that text. The button matching `/^Claude 运行失败/` expands to a tool step with `data-state="failed"`, and the conclusion stays visible.
- **See a failed step.** Send a request that contains `#拒绝一步`. The collapsed group contains `1 步失败`, and the timeline shows the `deniedReply` from `e2e/contract.ts` without opening the group. Open it. `run.last()` is `succeeded`, contains `1 步失败`, and does not contain the reply article.
- **Queue a second run.** In a room with no runs, send two requests to `@claude` one after the other. The second group's row is `queued`, contains `排队中`, and has a `停止` button. When the first ends, that row reaches `running`.
- **Read a run that is still going.** Send `@claude` a request that stays running, then send `@reviewer` a request that also stays running until the checks below finish. Open the Reviewer group if it is collapsed. `runCard(page, "Reviewer")` shows a button named `在看 @claude`. Focus it and `读取 @claude 进行中的步骤，不打断它` is visible. Reload, open the group again, and the button is still there. After Claude's run ends, the Reviewer row contains `的这次运行已经结束，读到的是结束前记下的步骤。` and the button is gone. Reload again and open the group. That sentence is still on the Reviewer row.
- **Stop a queued run.** While the second group is `running`, send a third request. The third group's row is `queued`. Click its `停止` button. Open that group once it collapses. The row reaches `data-state="cancelled"`.
- **Proof.** Call `evidence()` on the running card, on the collapsed card, and on the expanded card. `pupa-verify timeline <delivery id>` shows exactly one `run.finished` for each `run.queued`. A succeeded run has `run.started`, its `run.progress` lines, and the agent's `message.posted` right before `run.finished`. A failed or stopped run ends in `run.finished` with no `message.posted` from the agent, and a run stopped while queued has no `run.started`.

## Gotchas

- `run` matches every open row in the room. A collapsed group does not contain its rows. With more than one open row, select with `.nth()` or `.last()`.
- The default scripted run stays `running` for about 5 seconds. It pauses 700 ms before each of its six step events, which the card counts as `4 步`, and once more before the reply. A `#让它失败` run ends after about 0.7 seconds, and a `#拒绝一步` run ends at once. Click `停止` as soon as the row is `running`.
- A scripted stop ends the run within a moment, so `正在停止…` can vanish before an `expect` sees it. Watch for it with a `MutationObserver` set up before the click, as `clickStop` in `e2e/room.ts` does.
- An expanded row repeats the reply as its last step. Scope a reply assertion to `article[data-author="agent"]`. Once the group has settled, that article sits above the summary, not inside the row.
- The summary button's name carries the step count and the duration. Match it with a pattern.
- An agent on a machine runs there, and its card fails when the machine is not connected. [Run an agent on a machine](./run-on-a-machine.md) covers that card.
- A run whose sandbox could not start fails with the reason `sandbox-unavailable`, and its conclusion reads `Pupa 没能启动限制 Agent 的沙箱，所以 Agent 没有运行。运行它的电脑是 Linux 时要先装好 bubblewrap，装好后再 @ 它一次。下面是具体原因。` followed by the detail. Only real Claude Code fails this way, so no scripted journey reaches it.
