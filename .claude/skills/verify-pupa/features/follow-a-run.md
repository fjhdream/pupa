# Follow a run

A run card shows one piece of assigned work from the moment it is queued until it ends. The user watches its steps, can stop it, and reads the agent's reply as a message in the same timeline.

## Sub-features

- `run-progress` shows a running card with an elapsed time, the latest steps, and a `停止` button.
- `run-finish` collapses a finished card to one summary row that expands to the steps.
- `run-reply` posts the agent's reply as a message from the agent.
- `run-stop` ends a queued or running run as `已停止` with no reply.
- `run-failure` shows a failed run's error text without a click.
- `run-failed-step` marks a finished run that had a refused or failed step with `N 步失败`.
- `run-queue` holds a second run for a busy agent as `排队中` and starts it when the first ends.

## How to get to it (user POV)

- Send a message that mentions an agent. The card appears under that message.
- Open or reload a room that already has runs.

## Driving it with pupa-verify

Preconditions:

- A room is open with an agent named `Claude` whose handle is `claude`, on the server.
- The failure and failed-step steps need scripted mode.

In every step `run` is `page.getByRole("region", { name: /^Claude 的运行/ })` and `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Watch it work.** Send `@claude` with a request. `run` reaches `data-state="running"`. `run.locator(".step")` has at least one item, and `run.getByRole("button", { name: "停止" })` is visible.
- **See it finish.** `run` reaches `data-state="succeeded"`. `run.getByRole("button", { name: /^Claude 完成 · \d+ 步 · .+$/ })` has `aria-expanded="false"`, `run.locator(".step")` has no items, and the `停止` button is gone.
- **Read the reply.** `timeline.locator('article[data-author="agent"]')` has one item whose `.author` reads `Claude`.
- **Expand the steps.** Click the summary button. `run.locator('.step[data-kind="tool"]').first()` is visible with `data-state="succeeded"`.
- **Stop it.** Send another request. While `run.last()` is `running`, call `run.last().getByRole("button", { name: "停止" }).click()`. It reaches `data-state="cancelled"` and contains `Claude 已停止`. The count of `article[data-author="agent"]` does not change.
- **See a failure.** Send a request that contains `#让它失败`. `run.last()` reaches `data-state="failed"` and shows the `failureText` from `e2e/contract.ts`. The button matching `/^Claude 运行失败/` expands to a tool step with `data-state="failed"`.
- **See a failed step.** Send a request that contains `#拒绝一步`. `run.last()` reaches `data-state="succeeded"` and contains `1 步失败`.
- **Queue a second run.** In a room with no runs, send two requests to `@claude` one after the other. `run.nth(0)` is `running`. `run.nth(1)` is `queued`, contains `排队中`, and has a `停止` button. When the first ends, the second reaches `running`.
- **Stop a queued run.** While `run.nth(1)` is `running`, send a third request. `run.nth(2)` is `queued`. Click its `停止` button. It reaches `data-state="cancelled"`.
- **Proof.** Call `evidence()` on the running card, on the collapsed card, and on the expanded card. `pupa-verify timeline <delivery id>` shows exactly one `run.finished` for each `run.queued`. A succeeded run has `run.started`, its `run.progress` lines, and the agent's `message.posted` right before `run.finished`. A failed or stopped run ends in `run.finished` with no `message.posted` from the agent, and a run stopped while queued has no `run.started`.

## Gotchas

- `run` matches every card in the room. With more than one run, select with `.nth()` or `.last()`.
- The scripted agent stays `running` for about 4 seconds. Click `停止` as soon as the card is `running`.
- An expanded card repeats the reply as its last step. Scope a reply assertion to `article[data-author="agent"]`.
- The summary button's name carries the step count and the duration. Match it with a pattern.
- An agent on a machine runs there, and its card fails when the machine is not connected. [Run an agent on a machine](./run-on-a-machine.md) covers that card.
- A run whose sandbox could not start fails with the reason `sandbox-unavailable`, and its card reads `Pupa 没能启动限制 Agent 的沙箱，所以 Agent 没有运行。运行它的电脑是 Linux 时要先装好 bubblewrap，装好后再 @ 它一次。下面是具体原因。` followed by the detail. Only real Claude Code fails this way, so no scripted journey reaches it.
