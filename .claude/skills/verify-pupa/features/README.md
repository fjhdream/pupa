# Pupa verification map

This directory is the maintained source for verifying what a user can do in Pupa. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- `pupa-verify launch` printed a run id, and `pupa-verify doctor` passes.
- Drive only the instance your run launched. The operator's own server, by default on port 8787, holds real deliveries.
- A new instance has no deliveries. Its owner is `Operator`, with the handle `@operator`.
- Use scripted mode unless the feature file says live.

## Driving conventions

- Each journey creates its own delivery with a title no other journey uses, so journeys can share an instance.
- Locate by role and accessible name. These handles recur in every recipe:
  - Sidebar: `page.getByRole("complementary")`. Main area: `page.getByRole("main")`.
  - Timeline: `page.getByRole("log", { name: "交付动态" })`.
  - Message: an `article` in the timeline. Its `data-author` is `human` or `agent`.
  - Composer: `page.getByRole("textbox", { name: "消息" })`.
  - Run card: `page.getByRole("region", { name: /^Claude 的运行/ })`. Its `data-state` is `queued`, `running`, `succeeded`, `failed`, or `cancelled`.
- Wait on a state, such as `toHaveAttribute("data-state", "running")`. Fixed sleeps race the scripted agent.
- Set up a precondition that is not under test over HTTP with Playwright's `request` fixture. `createRoomWithAgent` in `e2e/room.ts` shows the two calls.
- The scripted agent is defined in `e2e/serve.ts`, with its texts and timings in `e2e/contract.ts`. It pauses 700 ms before each step, so a run stays `running` for about 4 seconds.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- Browser proof is an `evidence()` pair: a full-page screenshot and an ARIA snapshot.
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

- [Create a delivery](./create-delivery.md) covers the dialog, the brief, the working directory, the sidebar list, and room links.
- [Add an agent](./add-agent.md) covers the dialog's defaults, the derived handle, a taken handle, and the member list.
- [Assign work](./assign-work.md) covers the composer, the @ menu, sending, and which mentions start a run.
- [Follow a run](./follow-a-run.md) covers a run card from queued to finished, stopping, failure, and the agent's reply.
- [Room sync](./room-sync.md) covers reload, separate rooms, a second page, and reconnecting after the stream drops.
