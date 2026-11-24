---

name: verify-pupa
description: Prove a change to Pupa by driving the real web app in headless Chrome. Use after changing what a user sees or does in a delivery room, and when asked to verify or screenshot Pupa.
---

# Verify Pupa

Pupa is a Node server on `127.0.0.1` that serves a React client. The user works in the browser, so proof is a **journey**: a Playwright spec that performs the user's actions on a running **instance** and leaves **evidence** on disk.

Run every command from the repo root. `pupa-verify` below stands for `.claude/skills/verify-pupa/scripts/pupa-verify.ts`. It needs `pnpm install` to have run and Google Chrome to be installed.

Before you drive, read [`features/README.md`](features/README.md). It maps each user-facing feature to its entry points, its stable handles, and the end state that proves it.

## Launch

```sh
pupa-verify launch          # scripted agent
pupa-verify launch --live   # real Claude Code
```

`launch` builds the client, starts a server on a free port with an empty data directory under `.verify/<run>/`, and returns when the API answers and the built client is served. It prints the run id, the URL, and the artifacts directory.

Pick the mode by the claim you need to prove:

- **scripted** answers every mention with the same four steps and the same reply. It spends no credits. Use it for the client, the timeline, and run states.
- **live** runs real Claude Code in the delivery's workspace and spends the operator's credits. Use it when the change touches `src/server/runners/claude-code.ts` or `src/server/prompt.ts`, or when the claim is about what a real agent does. Choose `Haiku 5.5` in the add-agent dialog.

Each launch is a separate instance with its own port and data. When several run, pass `--run <id>` to every other command.

## Doctor

```sh
pupa-verify doctor
```

Read-only. It passes when the process is the one this run started, the URL serves the API and the client, and both the source and the built client are the ones the instance was launched from. `drive`, `snapshot`, `rooms`, and `timeline` run it first and refuse a failing instance.

A `build` failure means the source or `dist/web` changed after launch. Run `stop`, then `launch`.

## Drive

1. **Look.** `pupa-verify snapshot /` prints the ARIA tree of a route and saves a screenshot. `pupa-verify rooms` lists each delivery's route. To explore step by step before you write a journey, use the `control-pupa` skill.
2. **Write the journey.** Copy [`journey.template.spec.ts`](journey.template.spec.ts) to `.verify/journeys/<name>.spec.ts`, a directory `launch` creates, and replace its steps with the recipe from the feature file. Locate elements by role and accessible name. Call `evidence("<nn>-<state>")` before the action under test and after its result.
3. **Run it.** `pupa-verify drive .verify/journeys/<name>.spec.ts`. The specs in `e2e/` run the same way.
4. **Read the evidence.** Open each screenshot the journey saved. The journey is done when it passes and every screenshot shows the state you claim.

A journey worth keeping moves to `e2e/` as a regression spec.

## Evidence

Everything lands in `.verify/<run>/artifacts/`:

- `<nn>-<journey>/` holds each `evidence()` screenshot and ARIA snapshot, a final screenshot, and `trace.zip`.
- `<nn>-snapshot-<route>/` holds `page.png` and `page.aria.yml`.
- `timelines/<delivery id>.jsonl` holds a delivery's stored events. `timeline` writes the events so far, and `stop` replaces the file with the final ones.

Proof standards for Pupa:

- Perform the behavior under test through the browser. An HTTP call may set up a precondition, such as a delivery that already has an agent.
- Prove stored state with `pupa-verify timeline <delivery id>`, run after the run card has left `running`. The timeline is what the server stored. The page is a fold of it, so a correct page with a wrong timeline is a bug.
- In live mode, assert the files the agent wrote inside the journey. The workspace path is the `title` of the `.path` element in the room header.
- State the mode beside each claim. Scripted evidence proves the client and the run lifecycle. Only live evidence proves that Claude Code did the work.

## Cleanup

```sh
pupa-verify stop
```

`stop` stops the server this run started, reads every delivery's timeline from its database into the artifacts, and deletes its data directory. It identifies the server by the recorded pid and by the run id on its command line. A run still in flight ends as `cancelled`, because the server cancels it on shutdown. Run `stop` after a failed journey too.

The artifacts and `server.log` stay in `.verify/<run>/`. `.verify/` is ignored by git.

## Helpers

`pupa-verify` with no arguments prints its commands. `playwright.config.ts` in this folder is the config `drive` uses: it reads the instance URL from the environment, records a trace, and takes a screenshot at the end of every journey.
