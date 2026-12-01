---

name: verify-machine-hub
description: Formally verify Pupa's remote-machine run lifecycle and reconnect state machine (createMachineHub in src/server/machines.ts) with TLA+/TLC and live-code trace replay. Use whenever editing src/server/machines.ts, machine recovery hooks in src/server/runs.ts, local-machine stop wiring in src/server/app.ts, or machine routes in src/server/routes/machines.ts.
---

# Verify MachineHub

`createMachineHub` in `src/server/machines.ts` coordinates every agent run that executes on a member's computer across SSE stream drops, two-minute disconnect grace windows, surviving-process reattachment (`claim`), rerun recovery (`redispatch`), user stops (`AbortSignal`), local sign-out (`markStopped`), and token revocation (`drop`).

This skill checks all reachable interleavings of those steps with **TLA+ / TLC 1.7.4** and replays counterexamples directly against the live `createMachineHub` implementation.

## Coverage and sync commit

- **Sync commit:** `4510f28e98e2d7d22a4a1bb8c2f061f52e9e700b`
- **Covered files and functions:**
  - `src/server/machines.ts`: `createMachineHub` (`connect`, `disconnect`, `suspendConnection`, `arm`, `schedule`, `expire`, `claim`, `reportPrograms`, `redispatch`, `drop`, `releaseRevoked`, `markStopped`, `noteGrace`, `dispatch`, `steps`, `finish`, `readyConnection`)
  - `src/server/runs.ts`: `adoptedOf`, `recovery.suspended`, `recovery.resuming`, `createRunScheduler` (`adopt`, `cancel`, `cancelMachine`)
  - `src/server/app.ts`: startup recovery loop (`noteGrace` + `scheduler.adopt`) and `bridge.cancel` (`machines.markStopped` + `scheduler.cancelMachine`)
  - `src/server/routes/machines.ts`: `/api/machine/jobs`, `/api/machine/held`, `/api/machine/programs`, `/api/machine/jobs/:runId/steps`, `/api/machine/jobs/:runId/result`, `DELETE /api/machines/:id`
  - `src/server/routes/deliveries.ts`: `presenceOf` (blocks new mentions once a machine is revoked and offline)

Run `git diff 4510f28e98e2d7d22a4a1bb8c2f061f52e9e700b -- src/server/machines.ts src/server/runs.ts src/server/app.ts src/server/routes/machines.ts src/server/routes/deliveries.ts` first if you did not author the current tree. Move the sync commit forward (in both this file and `scripts/check-machine-hub.ts`) **only after** you confirm `MachineHub.tla` describes the code at the new commit.

## Run the check

From the repository root, run:

```sh
node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts
```

Pass `--only <InvariantName>` to check one invariant or `--json` for structured output. On the first run, the script resolves pinned `tla2tools@1.7.4` and Temurin Java 25 through `mise` (or uses `JAVA` and `TLA2TOOLS` if set).

Also read every TLA+ result with the pstack `/statechart` skill on `.claude/skills/verify-machine-hub/MachineHub.tla`, `.claude/skills/verify-machine-hub/MachineHub.cfg`, and `.claude/skills/verify-machine-hub/MachineHub.view.ts`. When an invariant fails, `/statechart` renders the shortest counterexample path in plain words; when all invariants pass within its state budget, `/statechart` draws how `MachineHub` moves between states.

## Properties checked

| Invariant                  | Promise (plain words)                                                                                                           | Harm when broken                                                                                              | Status at `4510f28` |
| :------------------------- | :------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------ | :------------------ |
| `ExclusiveTracking`        | A run is never in both `inFlight` and `held` at the same time.                                                                  | Duplicate tracking makes `cancel`, `claim`, and `redispatch` act twice on one run.                            | **PASS**            |
| `NoDuplicateOrClaimedSend` | A run is sent to a machine at most once unless `redispatch` recorded a rerun, and never resent on a connection that claimed it. | Sending the same job twice runs two agents concurrently in one workspace and spends credits twice.            | **PASS**            |
| `InFlightOnLiveSocket`     | Every run in `inFlight` sits on the machine's currently open connection.                                                        | A run left in `inFlight` after its stream closes never enters grace or fails, deadlocking that agent's queue. | **PASS**            |
| `NoDroppedResult`          | While an already-sent run has neither settled nor been cancelled, `hub.finish()` never rejects its result POST with `404`.      | Replying `404` discards a completed agent reply and reruns the prompt from scratch.                           | **PASS**            |
| `NoGhostAfterSettle`       | Once a run's `dispatch()` Promise has settled or been cancelled, no entry for it remains in `inFlight` or `held`.               | A cancelled run put back into `held` triggers extra `resuming` writes on reconnect and skews grace timers.    | **PASS**            |
| `NoStrandedHeldRun`        | Every unsettled run sitting in `held` has an armed expiry timer and is never left idle in `held` while the machine is ready.    | The run card stays stuck forever and blocks every later `@mention` of that agent until server restart.        | **PASS**            |

## Tell a real bug from a modeling error

`check-machine-hub.ts` automatically replays every TLC counterexample against the real `createMachineHub` using deterministic mocked timers and prints one of three labels:

- **`FAIL [REAL BUG]`** — Both `MachineHub.tla` and `src/server/machines.ts` violate the invariant on the printed action trace. Do not weaken the invariant or `MachineHub.tla` to hide it.
- **`FAIL [MODEL DRIFT]`** — TLC violated the invariant on `MachineHub.tla`, but replaying the same steps on `src/server/machines.ts` passed. `src/server/machines.ts` changed shape without `MachineHub.tla` being updated; update `MachineHub.tla` from the code.
- **`FAIL [CODE REGRESSION]`** — The live-code sweep caught a failure in `src/server/machines.ts` that `MachineHub.tla` did not fail on. Update `MachineHub.tla` if an action changed, and treat the live failure as a real bug in `src/server/machines.ts`.

Each TLA+ action maps to one indivisible synchronous JavaScript turn (between `await` points) in `src/server/machines.ts`:

- `DispatchFresh` / `DispatchStep` / `DispatchResumeOk` / `DispatchResumeFail` -> `dispatch()` `for (;;)` loop (`lines 742-805`)
- `AdoptStarted` -> `noteGrace()` + `dispatch(..., { kind: "started" })` (`lines 636-646, 720-741`)
- `Connect` / `Disconnect` -> `connect()` and its returned `disconnect` callback (`lines 424-447, 500-519`)
- `ClaimAlive` / `ClaimResumeOk` / `ClaimResumeFail` / `ClaimExited` -> `claim()` (`lines 547-590`)
- `ReportReady` / `ReportNotReady` -> `reportPrograms()` plus the synchronous prefix of `redispatch()` up to `await job.observer?.resuming(...)` (`lines 591-602, 334-368`)
- `RedispatchResumeOk` / `RedispatchResumeFail` -> continuation of `redispatch()` after `await job.observer?.resuming(...)` (`lines 368-422`)
- `FinishRun` -> `finish()` (`lines 817-827`)
- `ExpireGrace` -> `expire()` timer callback (`lines 250-267`)
- `CancelRun` -> `AbortController.abort()` listener in `track()` and `dispatch()` (`lines 668-680, 750`)
- `StopLocalMachine` -> `bridge.cancel` (`machines.markStopped` + `scheduler.cancelMachine` in `src/server/app.ts:311-314`, `src/server/machines.ts:618-630`)
- `RevokeMachine` -> `drop()` and `releaseRevoked()` (`lines 315-331, 604-615`)

## Updating the verification when code changes

1. Read the diff in `src/server/machines.ts` (and callers) and update the matching action in `MachineHub.tla` and `replayTraceOnRealCode` in `scripts/check-machine-hub.ts` so every synchronous turn between `await` points stays one step in `MachineHub.tla`.
2. Change an invariant in `MachineHub.tla` only when the product promise itself intentionally changed, citing the commit or test that changed it.
3. Run `node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts` and inspect the model with `/statechart`.
4. Confirm each passing invariant can still fail by making a temporary break in `src/server/machines.ts` (and its matching line in `MachineHub.tla`), observing the `FAIL`, and reverting the temporary break.
5. Only then update `syncCommit` in both `SKILL.md` and `scripts/check-machine-hub.ts`.

## Scope, bounds, and exclusions

- **Bounds:** `1` machine, `1` agent run, and `MaxConn = 3` sequential connections (`3,229` distinct reachable states in TLC).
- **Assumptions:** Node's single-threaded event loop executes each synchronous block up to `await` atomically; revoked machine tokens cannot pass `authenticated` in `src/server/routes/machines.ts` or `presenceOf` in `src/server/routes/deliveries.ts`.
- **Not covered:** Multi-run per-agent FIFO chaining in `src/server/runs.ts` (`queues`), client-side HTTP backoff and SSE framing in `src/machine/run-machine.ts`, and SQLite/PostgreSQL transaction locking in `src/server/store-*.ts`.
