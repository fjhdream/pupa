# Pupa verification map

This directory is the maintained source for verifying what a user can do in Pupa. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- `pupa-verify launch` printed a run id, and `pupa-verify doctor` passes.
- Drive only the instance your run launched. The operator's own server, by default on port 8787, holds real deliveries.
- `launch` creates the instance's administrator, `Operator`, with the handle `@operator`, the email `operator@example.com`, and the password `operator-password`. A new instance has no other account and no deliveries.
- Every journey starts signed in as Operator. `page` and the `request` fixture carry Operator's session cookie, saved in `.verify/<run>/admin.json`.
- Use scripted mode unless the feature file says live.

## Driving conventions

- Each journey creates its own delivery with a title no other journey uses, so journeys can share an instance.
- Locate by role and accessible name. These handles recur in every recipe:
  - Sidebar: `page.getByRole("complementary")`. Main area: `page.getByRole("main")`.
  - Account: `page.getByRole("region", { name: "当前账号" })` holds the buttons `我的机器` and `退出登录`.
  - Timeline: `page.getByRole("log", { name: "交付动态" })`.
  - Message: an `article` in the timeline. Its `data-author` is `human` or `agent`.
  - Composer: `page.getByRole("textbox", { name: "消息" })`.
  - Run card: `page.getByRole("region", { name: /^Claude 的运行/ })`. Its `data-state` is `queued`, `running`, `succeeded`, `failed`, or `cancelled`.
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
- Start a machine from a journey by running `pupa-verify machine <token>` through `execFileSync` with `--run=${process.env.PUPA_VERIFY_RUN}`, as `together.template.spec.ts` does. It returns once the machine is connected, and its output names the machine's pid. `pupa-verify timeline <delivery id>` runs from a journey the same way, so a journey can assert the stored events.
- The scripted agent is defined in `e2e/serve.ts`, with its texts and timings in `e2e/contract.ts`. It pauses 700 ms before each step, so a run stays `running` for about 4 seconds.

Keep Operator's saved session alive. Every spec in one `drive` shares it.

- Sign out, and open invite links for other emails, only on a page of its own context. A sign-out on `page`, including the one on the wrong-account invite page, or `request.post("/api/logout")`, ends the saved session. The specs after it in the same `drive` then start signed out. The next `drive`, `snapshot`, `rooms`, `timeline`, or `machine` prints `signed in again as operator@example.com`.
- Sign up and sign in only through another person's page. A sign-up or sign-in through the `request` fixture replaces its cookie, and later `request` calls act as that person.
- Fail Operator's password fewer than 5 times in a row. Five failures refuse Operator's sign-in for 10 minutes, and the tool then cannot sign in again. It prints `/api/login answered 429`. Launch a new instance if that happens.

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

- [Sign in and out](./sign-in.md) covers the sign-in form, wrong credentials, the throttle, signing out, a session that ends elsewhere, and where the first-run screen is covered.
- [Create a delivery](./create-delivery.md) covers the dialog, the brief, the administrator's working directory, the sidebar list, and room links.
- [Invite a member](./invite-a-member.md) covers the invite dialog, the link, and every state of the invite page.
- [What a member may see and do](./member-access.md) covers a member's deliveries, `找不到这个交付`, what the owner alone can do, and the `成员（N）` panel.
- [Add an agent](./add-agent.md) covers the dialog's defaults, the derived handle, a taken handle, and the member panel.
- [Run an agent on a machine](./run-on-a-machine.md) covers `我的机器`, the token, starting a machine, placing an agent on it, and runs while it is online and offline.
- [Assign work](./assign-work.md) covers the composer, the @ menu, sending, and which mentions start a run.
- [Follow a run](./follow-a-run.md) covers a run card from queued to finished, stopping, failure, and the agent's reply.
- [Room sync](./room-sync.md) covers reload, separate rooms, a second page, a second person, and reconnecting after the stream drops.
