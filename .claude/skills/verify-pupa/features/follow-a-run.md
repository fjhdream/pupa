# Follow a run

A message that mentions agents groups every run it starts under that message (including any retry of a failed machine run, which appends another row to the same group). While another agent in the room is still working, the asker's row says `在看 @对方`. Focusing that control shows `读取 @对方 进行中的步骤，不打断它`. After that other run ends, the same row says `@对方 的这次运行已经结束，读到的是结束前记下的步骤。` The line stays after a reload. The group starts open while any of those runs is still active (`queued`, `running`, `waiting`, `recovering`, or `resumed`). The same summary button can close it early, and then the reply stays inside the rows. Once every run has finished, failed, or been stopped, the steps collapse to a summary such as `1 个 Agent · 1 完成` or `1 个 Agent · 1 完成 · 1 步失败`, and each finished or failed run's conclusion stays visible above that summary: the agent's reply, or the failure text that says what to do next. A stopped run has no reply. The user can open the summary to see the rows again. A finished row with at least one step has a toggle button to show or hide its steps (0-step finished rows have no toggle button). A running row shows the latest three steps and toggles between `显示全部 N 步` and `只看最新几步` when there are more than three.

## Sub-features

- `run-group` puts every run started by one message (and any retried follow-up run) in one group under that message.
- `run-progress` shows an active row (`running` / `正在工作`, `waiting` / `等待连接`, `recovering` / `正在恢复`, `resumed` / `已恢复`) with elapsed time, the latest steps, and a `停止` button (`正在停止…` while cancel is in flight).
- `run-finish` collapses a settled group's steps to a summary such as `1 个 Agent · 1 完成` or `3 个 Agent · 3 完成 · 1 步失败`. The reply or failure stays visible without opening it. Opening the summary shows the rows again, and any row with steps has a chevron toggle.
- `run-reply` shows the agent's reply in its row while the group is still working, and above the summary once every run has settled.
- `run-stop` ends any active run (`queued`, `running`, `waiting`, `recovering`, `resumed`) as `已停止` with no reply; an interrupted tool step shows `未完成` (`data-state="interrupted"`).
- `run-failure` shows a failed run's error text without opening the summary or the steps (covering `agent`, `sandbox-unavailable`, `no-reply`, `machine-offline`, `machine-disconnected`, `machine-revoked`, `machine-not-ready`, and `server-restarted`). While another run in the group is still going, that text sits in the row.
- `run-failed-step` marks a finished row that had a refused or failed step with `N 步失败`. The group's summary adds `N 步失败` only when no row's outcome is failed. A failed run's group summary says `N 失败` and does not repeat `N 步失败`. The failed row's own button still does, as in `Claude 运行失败 · 2 步 · 不到 1 秒 · 1 步失败`.
- `run-queue` holds a second run for a busy agent as `排队中` and starts it when the first ends. A second message is its own group.
- `run-watch` names, on the asker's row, another agent whose stored steps were already in the room when this run started. While that run is still going the row says `在看 @对方`. After it ends, the row says `@对方 的这次运行已经结束，读到的是结束前记下的步骤。`
- `run-recovery` transitions a disconnected machine's run through `waiting` (`等待连接`) → `recovering` (`正在恢复`) → `resumed` (`已恢复`) if the machine returns within the grace window, or fails it and appends a `无法恢复` card (`立即重试连接`, `重新发起全部`) and per-row `重新发起这条任务` once grace expires. Retrying appends a follow-up row to the same group.

## How to get to it (user POV)

- Send a message that mentions an agent. The card appears under that message.
- Open or reload a room that already has runs.

## Driving it with pupa-verify

Preconditions:

- A room is open with an agent named `Claude` whose handle is `claude`, on the server.
- The `Read a run that is still going` step also needs a second server agent named `Reviewer` whose handle is `reviewer`.
- The failure, failed-step, and `#按住` hold steps need scripted mode.

In every step `group` is `page.getByRole("region", { name: /^\d+ 个 Agent/ })`, `run` is `page.getByRole("region", { name: /^Claude 的运行/ })`, and `timeline` is `page.getByRole("log", { name: "交付动态" })`. A finished group collapses its rows, so open `group.getByRole("button", { name: /^\d+ 个 Agent/ })` before reading `run`. The reply and the failure text stay in the timeline without that click.

- **Watch it work.** Send `@claude` with a request. `group` is expanded. `run` reaches `data-state="running"`. `run.locator(".step")` has at least one item, and `run.getByRole("button", { name: "停止" })` is visible.
- **See it finish.** `group` reaches `data-state="succeeded"` and `data-expanded="false"`, and its name matches `/1 个 Agent · 1 完成/`. Without opening it, `timeline.locator('article[data-author="agent"]')` has one item whose `.author` reads `Claude`. Open the group. `run` is `succeeded`. `run.getByRole("button", { name: /^Claude 完成 · \d+ 步 · .+$/ })` has `aria-expanded="false"`, `run.locator(".step")` and `run.locator("article")` have no items, the reply article is still visible, and the `停止` button is gone.
- **Read the reply.** While the group is collapsed, that article is in the timeline and not inside `run`.
- **Expand the steps.** Open the group and click the row's summary button. `run.locator('.step[data-kind="tool"]').first()` is visible with `data-state="succeeded"`, and the reply article is still visible. Click it again and the steps are gone while the reply stays.
- **Stop it.** Send another request. While `run.last()` is `running`, call `run.last().getByRole("button", { name: "停止" }).click()`. The button reads `正在停止…`, then the group collapses. Open it. The row reaches `data-state="cancelled"` and contains `Claude 已停止`. The count of `article[data-author="agent"]` does not change.
- **See a failure.** Send a request that contains `#让它失败`. `group.last()` reaches `data-state="failed"` and `data-expanded="false"`. Without opening it, `timeline.locator(".run-conclusion")` shows `Claude 运行失败`, the sentence `Agent 运行出错，下面是它报告的原因。`, and the `failureText` from `e2e/contract.ts`. Open the group. `run.last()` is `failed` and does not repeat that text. The button matching `/^Claude 运行失败/` expands to a tool step with `data-state="failed"`, and the conclusion stays visible.
- **See a failed step.** Send a request that contains `#拒绝一步`. The collapsed group contains `1 步失败`, and the timeline shows the `deniedReply` from `e2e/contract.ts` without opening the group. Open it. `run.last()` is `succeeded`, contains `1 步失败`, and does not contain the reply article.
- **Queue and stop a queued run.** In a fresh room, send `@claude #按住 第一件` (which holds `Claude` in `running` for 15 seconds per step in scripted mode), wait for the first row to reach `running`, then send `@claude 第二件` and `@claude 第三件`. The second and third groups' rows are `queued` (`排队中`) with `停止`. Click `停止` on the third group's row: it collapses and reaches `data-state="cancelled"` with 0 steps (so the expanded row has no toggle button). When the first run ends or is stopped, the second row reaches `running`.
- **Read a run that is still going.** In a room with `Claude` and `Reviewer`, send `@claude #按住 第一件` and wait for `run` to reach `running`. Then send `@reviewer #按住 第二件` and wait for `reviewer = page.getByRole("region", { name: /^Reviewer 的运行/ })` to reach `running`. `reviewer` shows a button named `在看 @claude`. Focus it and `读取 @claude 进行中的步骤，不打断它` is visible. Reload, reopen the group if collapsed, and the button is still there. Stop Claude's run: `reviewer` switches to `@claude 的这次运行已经结束，读到的是结束前记下的步骤。` and the button is gone, persisting after another reload. Stop Reviewer.
- **Disconnect grace and recovery.** See [Run an agent on a machine](./run-on-a-machine.md) for driving `waiting` → quiet resume, grace expiry → `无法恢复` (`立即重试连接`, `重新发起全部`), and per-row `重新发起这条任务`. Note that retrying appends a second row to the same group, so after the retry succeeds the group's settled `aria-label` is `2 个 Agent · 1 完成 · 1 失败` and its `data-state` stays `failed`, while the second row is `succeeded`.
- **Proof.** Call `evidence()` on the running card, on the collapsed card, on the expanded card, and on `在看 @claude`. `pupa-verify timeline <delivery id>` shows exactly one `run.finished` for each `run.queued`. Usually a succeeded run has `run.started`, its `run.progress` lines, and the agent's `message.posted` before `run.finished` — two exceptions are `context.patched` sitting between `message.posted` and `run.finished` when the reply updates the shared agreement, and a queued machine run recovered during grace emitting `run.recovering` + `run.resumed` instead of `run.started`. A failed or stopped run ends in `run.finished` with no `message.posted` from the agent, and a run stopped while queued has no `run.started`.

## Gotchas

- `run` matches every open row in the room. A collapsed group does not contain its rows. With more than one open row, select with `.nth()` or `.last()`.
- The default scripted run stays `running` for about 5 seconds (700 ms before each of its six step events, which the card counts as `4 步`, and once more before the reply). `#按住` stretches the step delay to 15 seconds for queue/watch tests. `#让它失败` ends after about 0.7 seconds, and `#拒绝一步` ends at once. Click `停止` as soon as the row is `running`.
- A scripted stop ends the run within a moment, so `正在停止…` can vanish before an `expect` sees it. Watch for it with a `MutationObserver` set up before the click, as `clickStop` in `e2e/room.ts` does.
- An expanded row repeats the reply as its last step. Scope a reply assertion to `article[data-author="agent"]`. Once the group has settled, that article sits above the summary, not inside the row.
- The summary button's name carries the step count and the duration. Match it with a pattern. Finished rows with 0 steps (such as a run stopped while `queued`) render no toggle button.
- An agent on a machine enters `waiting` during the disconnect grace window (4 seconds in scripted `e2e/serve.ts`, 2 minutes in live mode) before failing on timeout. [Run an agent on a machine](./run-on-a-machine.md) covers disconnect grace and recovery cards.
- A run whose sandbox could not start fails with the reason `sandbox-unavailable`, and its conclusion reads `Pupa 没能启动限制 Agent 的沙箱，所以 Agent 没有运行。运行它的电脑是 Linux 时要先装好 bubblewrap，装好后再 @ 它一次。下面是具体原因。` followed by the detail. Only real Claude Code fails this way, so no scripted journey reaches it.
