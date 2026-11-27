# Pupa verification map

This directory is the maintained source for verifying what a user can do in Pupa. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- `pupa-verify launch` printed a run id, and `pupa-verify doctor` passes.
- Drive only the instance your run launched. The operator's own server, by default on port 8787, holds real deliveries.
- `launch` creates the instance's administrator, `Operator`, with the handle `@operator`, the email `operator@example.com`, and the password `operator-password`. A new instance has no other account and no deliveries.
- The instance listens on `127.0.0.1` only, so it never asks for a setup code.
- Every journey starts signed in as Operator. `page` and the `request` fixture carry Operator's session cookie, saved in `.verify/<run>/admin.json`.
- Use scripted mode unless the feature file says live.

## Driving conventions

- Each journey creates its own delivery with a title no other journey uses, so journeys can share an instance.
- Locate by role and accessible name. These handles recur in every recipe:
  - Sidebar: `page.getByRole("complementary")`. Main area: `page.getByRole("main")`.
  - Account: `page.getByRole("region", { name: "当前账号" })`. Its closed row is the only button, and it shows the display name. Click that button to open the menu `账号菜单`, which holds `我的机器`, `修改密码`, and `退出登录`, and, for an administrator, `用户` between `我的机器` and the divider. The closed row shows neither the email nor those actions. The open menu shows the name and the email.
  - Timeline: `page.getByRole("log", { name: "交付动态" })`.
  - Message: an `article` in the timeline. Its `data-author` is `human` or `agent`.
  - Composer: `page.getByRole("textbox", { name: "消息" })`.
  - Run group: `page.getByRole("region", { name: /^\d+ 个 Agent/ })`. It stays expanded while any run it holds is queued or running, and collapses its rows when every run has finished, failed, or been stopped. A finished run's reply and a failed run's error stay visible above that summary. Open a collapsed group with its button before reading a row.
  - Run card: `page.getByRole("region", { name: /^Claude 的运行/ })`, one row inside the group. Its `data-state` is `queued`, `running`, `succeeded`, `failed`, or `cancelled`.
  - Members: the room header's button `成员（N）`, where N counts people and agents.
- Wait on a state, such as `toHaveAttribute("data-state", "running")`. Fixed sleeps race the scripted agent.
- Set up a precondition that is not under test over HTTP with Playwright's `request` fixture. `createRoomWithAgent` in `e2e/room.ts` shows the two calls.
- Set up a second person in their own context. Invite them with `request.post("/api/deliveries/<delivery id>/invites", { data: { email } })`, which answers 201 with a `token`. Then sign them up on their own page:

  ```ts
  const ben = await (await browser.newContext({ storageState: { cookies: [], origins: [] } })).newPage();
  await ben.request.post(`/api/invites/${token}/signup`, { data: { displayName: "Ben", password: "ben-password" } });
  await ben.goto("/d/<delivery id>");
  ```

  The sign-up answers 201, and from then on `ben` and `ben.request` act as Ben, with the handle `@ben`. Call `ben.context().close()` at the end. `together.template.spec.ts` shows the same person joining through the invite page.
- Start a machine from a journey by running `pupa-verify machine --run=${process.env.PUPA_VERIFY_RUN}` through `execFileSync` with the token as its standard input, ``{ input: `${token}\n` }``, as `together.template.spec.ts` does. Never put a token in arguments. It returns once the machine is connected, and its output names the machine's pid. `pupa-verify timeline <delivery id>` runs from a journey the same way, so a journey can assert the stored events.
- The scripted agent is defined in `e2e/serve.ts`, with its texts and timings in `e2e/contract.ts`. It pauses 700 ms before each of its six step events, which the run card counts as `4 步`, and once more before the reply, so a run stays `running` for about 5 seconds.

Keep Operator's saved session alive. Every spec in one `drive` shares it.

- Sign out, and open invite links for other emails, only on a page of its own context. A sign-out on `page`, including the one on the wrong-account invite page, or `request.post("/api/logout")`, ends the saved session. The specs after it in the same `drive` then start signed out. The next `drive`, `snapshot`, `rooms`, `timeline`, or `machine` writes `signed in again as operator@example.com` to standard error. `rooms --json` keeps a single JSON object on standard output.
- Sign up and sign in only through another person's page. A sign-up or sign-in through the `request` fixture replaces its cookie, and later `request` calls act as that person.
- After 5 failed password checks for one email within 10 minutes, each later check for it waits 1, 2, 4, then 8 seconds, until one succeeds. Nothing locks, so Operator's sign-in still works, only slower.
- Change or reset Operator's password only on an instance you then stop. The tool signs Operator in again with `operator-password`, and a changed password makes it fail.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- Browser proof is an `evidence()` pair: a full-page screenshot and an ARIA snapshot. For a second person, take it on their page.
- Stored-state proof is the output of `pupa-verify timeline <delivery id>`.
- Name each `evidence()` call after the sub-feature it proves, such as `evidence("02-run-stop")`.
- Report a path you could not reach with the step you tried and the precondition that was missing.
- A sub-feature verified through one entry point stays unverified for its other entry points.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph that describes what the user can do. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with pupa-verify` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact call and an observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, calls, and observable proof.

## Features

- [Sign in and out](./sign-in.md) covers the sign-in form, wrong credentials, the slowed check, signing out, a session that ends elsewhere, and the first-run screen with its setup code.
- [Change and reset a password](./passwords.md) covers `修改密码` and the administrator's `用户` dialog with its temporary password.
- [Create a delivery](./create-delivery.md) covers the dialog, the brief, the administrator's working directory, the sidebar list, and room links.
- [Invite a member](./invite-a-member.md) covers who may invite, the invite dialog, the link, and every state of the invite page.
- [What a member may see and do](./member-access.md) covers a member's deliveries, `找不到这个交付`, who sees `邀请成员`, and the `成员（N）` panel.
- [Add an agent](./add-agent.md) covers the dialog's defaults, Claude Code / Codex / Cursor, the derived handle, a taken handle, and the member panel.
- [Run an agent on a machine](./run-on-a-machine.md) covers `我的机器`, the token, starting a machine, the consent box, placing an agent on it, and runs while it is online and offline.
- [Assign work](./assign-work.md) covers the composer, the @ menu, sending, and which mentions start a run.
- [Follow a run](./follow-a-run.md) covers a run card from queued to finished, stopping, failure, and the agent's reply.
- [Room sync](./room-sync.md) covers reload, separate rooms, a second page, a second person, and reconnecting after the stream drops.
- [Shared agreement](./shared-context.md) covers the room's agreement card, editing a field, saying the next step, and a patch reaching the room's agents.
