# Room checks

An agent proposes the checks that decide whether a delivery is done, as a short title and the command that decides it. The proposal shows in the room's timeline as one row, and only a person in the room can adopt or decline each check. Adopting from the room also allows the room to run the command after every later turn of the agent, in the agent's workspace on the server. A check that fails stays red and holds nothing back: the delivery goes on, the composer stays open, and the agent gets exactly one repair run to fix it.

## Sub-features

- `check-propose` turns an agent reply that ends with a 3-backtick `pupa-check` fence into prose plus a `region "验收标准"` row in the timeline that reads `<agent> 提出 N 条验收标准，采用后这次交付按它们判断`, listing each check's title and command. The fence itself never shows in the reply. One reply proposes at most 5 checks and a room holds at most 20; a check whose command the room already holds is not proposed again.
- `check-adopt` shows, under each undecided check, the notes `采用后每轮都在服务器上跑这条命令。` and `失败不挡交付，只多给一次修复。` and the buttons `采用` (accessible name `采用验收标准：<title>`) and `不采用` (`不采用验收标准：<title>`). Choosing `采用` replaces the buttons with `已采用 · 由 <person> 决定`. The decision is stored in the room and survives a reload.
- `check-decline` turns a check into `未采用 · 由 <person> 决定` when someone chooses `不采用`. A declined check never runs.
- `check-allow` covers a check that was adopted without permission to run, such as an older page or an HTTP call that sent only `{ agreed: true }`. It shows `这条还不会自动运行。` and the button `允许运行` (accessible name `允许在服务器上运行：<title>`), and the agent's next turns run nothing for it. Choosing `允许运行` removes the note, and the next turn runs the command.
- `check-result` runs every adopted and allowed check after each agent turn. It shows `上次运行通过 · <duration>` (for example `不到 1 秒`), or `上次运行没通过，退出码 <code> · <duration>` (`退出码 无` when the command was killed) followed by `· 不影响交付`. When the command printed something, a `命令输出` disclosure holds an excerpt of it.
- `check-repair` queues one repair run for the same agent when a check fails, shown as its own run group under the agent's reply. While the repair is queued or running, the red line ends with `· 不影响交付，Agent 正在再修一次`. The repair run is checked again. If it fixes the work the row turns to `上次运行通过` without anyone deciding again. If not, the row ends with `· 不影响交付，这次没修好`. A repair never buys another repair.

## How to get to it (user POV)

- Mention an agent. A live agent is asked to propose checks before it starts the work, so its reply can carry a proposal. In scripted mode, the triggers below make the scripted agent propose one.
- Scroll the room's timeline (`讨论`) to the `验收标准` row under the agent's reply, then choose `采用`, `不采用`, or `允许运行`.
- Mention the agent again. The adopted checks run when that turn ends, and the row updates in place.

## Driving it with pupa-verify

Preconditions:

- Scripted mode. A room is open with a server agent named `Claude` whose handle is `claude`. `createRoomWithAgent(request, title)` from `e2e/room.ts` creates both.
- Each scenario uses a room of its own, so the proposal row and the repair-reply counts belong to that scenario only.

In every step `card` is `page.getByRole("region", { name: "验收标准" })`, `timeline` is `page.getByRole("log", { name: "交付动态" })`, and send means fill `page.getByRole("textbox", { name: "消息" })` and press Enter. The scripted triggers send work only to `claude-code` agents.

- **Propose.** Send `@claude #提验收`. The run group reaches `data-state="succeeded"`. The agent's reply reads `先把验收写下来，再动手。`, and no article contains `pupa-check`. `timeline` contains `Claude 提出 1 条验收标准`, and `card` shows the title `每小时一行，error_rate 保留三位小数`, the command `node scripts/accept.mjs build/hourly.json`, both notes, and the two buttons.
- **Decline.** Click `card.getByRole("button", { name: "不采用验收标准：每小时一行，error_rate 保留三位小数", exact: true })`. `card` contains `未采用` and `Operator`, and `card.getByRole("button", { name: /^采用验收标准/ })` has count 0. After `page.reload()`, `card` still shows `未采用`.
- **Adopt without running, then allow.** Read the check id from the `data-check-id` attribute of the `采用验收标准：…` button before deciding, or from the `check.proposed` line in the saved timeline file (`.verify/<run>/artifacts/timelines/<delivery id>.jsonl`). `request.post("/api/deliveries/<delivery id>/checks/<check id>", { data: { agreed: true } })` answers 204. `card` shows `已采用` and `这条还不会自动运行。`. Click `card.getByRole("button", { name: "允许在服务器上运行：<title>", exact: true })`. `这条还不会自动运行。` has count 0.
- **Run red, repair, turn green.** In a new room, send `@claude #跑验收` and click `采用验收标准：构建产出 built.txt`. `card` shows `已采用`, the command `test -f built.txt`, and no `上次运行` line yet. Send `@claude #做一版`. The reply `这一版我先交给你看。` appears. The check fails, a repair run starts under that reply, and its reply `我补上了 built.txt。` appears (allow 30 seconds). `card` then shows `上次运行通过` and still `已采用`. `timeline.getByText("我补上了 built.txt。")` has count 1. After a reload, `card` still shows `上次运行通过`.
- **Stay red.** In a new room, send `@claude #一直红`, adopt `有 never.txt`, and send `@claude #还是红`. `card` shows `上次运行没通过，退出码 1` and `不影响交付，这次没修好`. `timeline.getByText("我交了，但这条我修不好。")` settles at count 2: the turn and its one repair, and nothing after. `page.getByRole("textbox", { name: "消息" })` is enabled.
- **Proof.** Call `evidence()` on the undecided row, after the decision, and on the green or red result. `pupa-verify timeline <delivery id>` shows `check.proposed 1 check(s) proposed by <member id>`, `check.decided <check id> agreed by <member id>` (or `dropped`), and `check.ran <check id> failed (exit 1) on <run id>` followed by `check.ran <check id> passed (exit 0) on <run id>` after the repair.

## Gotchas

- Adopting from the page allows the command to run in the same click. An HTTP call must send `{ agreed: true, authorizesRun: true }` to do the same; `{ agreed: true }` alone leaves `这条还不会自动运行。` showing.
- Once a check is decided, the row offers no way to change the decision except `允许运行`. A person can still change it with `POST /api/deliveries/<id>/checks/<check id>`, and the row follows. An unknown check id answers 404.
- The repair run is its own run group under the agent's reply, so a room that ran a check has more than one `/^\d+ 个 Agent/` region. Wait on the reply text or the row's result, not on a single run group.
- A check declined while a turn is still running does not run when that turn ends. `e2e/check-runs.spec.ts` covers this with `#撤回验收` and `#慢一版`, which write a marker file outside the workspace, so keep that scenario out of a shared instance.
- `#产物验收` then `#发产物` proposes and passes a check that reads `outbox/report.csv`, proving the check runs before publishing moves the file out of the workspace.
- A live agent is asked to propose checks while the room holds fewer than 20, so a live reply often ends in a `验收标准` row. Account for it when another journey counts timeline rows.
