---

name: verify-machine-hub
description: Formally verify Pupa's distributed remote-machine run lifecycle, SQL lease/epoch fencing, full-restart budget, and reconnect state machine (createDurableRunCoordinator and its parts in src/server/modules/runs, and SQL CAS in src/server/modules/runs/store.ts) with TLA+/TLC and live-code trace replay. Use whenever editing the run coordinator in src/server/modules/runs (durable-runs.ts, run-transitions.ts, outbox-drain.ts, run-sweep.ts, boot-adoption.ts or a machine-*.ts file), machine/run CAS methods in src/server/modules/runs/store.ts, boot adoption in src/server/modules/rooms/rooms.ts, room run projection in src/server/modules/rooms/room.ts, coordinator startup wiring in src/server/app.ts, machine routes in src/server/modules/runs/routes/machines.ts, or mention/presence routing in src/server/modules/rooms/routes/deliveries.ts.
---

# Verify DurableRunCoordinator (Machine Run Lifecycle)

`createDurableRunCoordinator` in `src/server/modules/runs/durable-runs.ts` puts together the parts beside it, backed by the SQL CAS/lease tables in `src/server/modules/runs/store.ts` (`durable_runs`, `machines`, `outbox`) coordinates every agent run that executes on a member's computer across stateless gateway replicas, long polls, monotonic `lease_epoch` fencing, disconnect grace windows, surviving-process reattachment, one restart for interrupted dispatch preparation (PR #84), user stops, and token revocation.
This skill checks reachable multi-gateway interleavings of those steps with **TLA+ / TLC 1.7.4** and replays every counterexample (plus curated concurrency scenarios) directly against the live `createDurableRunCoordinator` + `openPostgresStore` + `openRooms` implementation.

## Coverage and sync commit

- **Sync commit:** `9b0445ee6be3aa238f79de068570236583b34970`
- **Covered files and functions:**
  - `src/server/modules/runs/`:
    - `durable-runs.ts`: `createDurableRunCoordinator` (wiring, `cancelRun`, `revokeMachine`, `shutdown`)
    - `run-transitions.ts`: `settle`, `settleIfCancelled`, `park`, `placeQueued`, `resume`
    - `outbox-drain.ts`: `createOutboxDrain`
    - `machine-presence.ts`: `graceDeadlineMs`, `isOnline`, `sessionLoss`, open pulls (`holds.ts`)
    - `machine-pull.ts`: `pull`, `disconnect`, `answerWith`
    - `machine-dispatch.ts`: `pullJobs`, `prepare`, `dispatch`, `send`, `release`, `noteDispatchedRestart`
    - `machine-jobs.ts`: `buildMachineJobForRun`
    - `machine-heartbeat.ts`: `heartbeat`, `answerReport`, `endOmitted`, `placeAbsent`
    - `machine-reports.ts`: `recordSteps`, `finish`
    - `run-sweep.ts`: `sweep`, `endLease`, `endGrace`, `endSettling`
    - `boot-adoption.ts`: `adoptRecoveredRuns`
    - `run-input.ts`: `hasRestarted`
  - `src/server/modules/runs/rows.ts`: `DurableRunExpiryGuard` and `RenewDurableRunLeaseInput`
  - `src/server/modules/runs/store.ts`, which `storeOver` in `src/server/store.ts` spreads into the one `Store`: `insertDurableRun`, `tombstoneDurableRunCancel`, `claimMachineRuns`, `updateDurableRunStart`, `markMachineRunsDispatched`, `renewDurableRunLease`, `releaseDroppedMachineRun`, `recordDurableRunSteps`, `settleDurableRun`, `requestDurableRunCancel`, `disconnectMachineSession`, `heartbeatMachine`, `revokeMachine`
  - `src/server/modules/rooms/rooms.ts`: boot adoption loop calling `planRecovery` (`recovery.ts`), whose runs `adoptRecoveredRuns` takes over
  - `src/server/modules/rooms/room.ts`: room event projection (`run.started`, `run.waiting`, `run.recovering`, `run.resumed`, `run.finished`, `recovery.failed`)
  - `src/server/machine-auth.ts` checks machine bearer tokens.
  - `src/server/app.ts`: coordinator startup wiring
  - `src/server/modules/runs/routes/machines.ts`: `/api/machine/heartbeat`, `/api/machine/pull`, `/api/machine/jobs/:runId/steps`, `/api/machine/jobs/:runId/result`, `DELETE /api/machines/:id`
  - `src/server/modules/rooms/agent-admissions.ts`, `routes/messages.ts` and `routes/deliveries.ts`: `admissionsAndContractsOf` and outbox enqueue gating on machine admission/grace/revocation, including a resting sandbox machine that admits mentions

Run `git diff 9b0445ee6be3aa238f79de068570236583b34970 -- src/server/modules/runs src/server/full-restart.ts src/server/store.ts src/server/app.ts src/server/machine-auth.ts src/server/modules/rooms` first if you did not author the current tree. Move the sync commit forward (in both this file and `scripts/check-machine-hub.ts`) **only after** you confirm `DurableRunCoordinator.tla` describes the code at the new commit.

## Run the check

From the repository root, run:

```sh
node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts
```

Pass `--only <InvariantName>` to check one invariant or `--json` for structured output. On the first run, the script resolves pinned `tla2tools@1.7.4` and Temurin Java 25 through `mise` (or uses `JAVA` and `TLA2TOOLS` if set). The script stops with exit code 2 when `git diff` cannot find the sync commit, as in a shallow clone or after the branch that held it is deleted. Record a commit on `main` as the sync commit, never one from a branch that is squash-merged.

Also inspect every TLA+ result with the `/statechart` skill on `.claude/skills/verify-machine-hub/DurableRunCoordinator.tla`, `.claude/skills/verify-machine-hub/DurableRunCoordinator.cfg`, and `.claude/skills/verify-machine-hub/DurableRunCoordinator.view.ts`. When an invariant fails, `/statechart` renders the shortest counterexample path in plain words; when all invariants pass within its state budget, `/statechart` draws how `DurableRunCoordinator` moves between states.

## Handling missing reports

The server records delivery in `durable_runs.dispatched_at`. A replacement connection can report the same live job and epoch to resume it. If a registration or program report omits a previously dispatched job, or the holder omits it after two thirds of the lease TTL, the server closes the job as disconnected. A pending cancellation still wins. The settlement checks the epoch, dispatch record, run status and current unrevoked machine connection together. A late omission from a replaced connection cannot close its successor’s job.

Each durable run has one dispatch credit. A missing report never restores it. A pull interrupted before dispatch can still recover, including a single restart if preparation recorded `started_at`. Boot adoption of a legacy epoch-zero run has no recorded dispatch. A user retry creates a separate run.

`src/server/modules/runs/rerun-stop.test.ts` and `src/server/distributed-regressions.test.ts` cover these transitions. The live replay also pauses an omission while a new connection reattaches the job.

## Properties checked

| Invariant                           | Promise (plain words)                                                                                                                                                                                                                                                                                                | Harm when broken                                                                                                                                                                  | Status for `1,604,191` states |
| :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------- |
| `ValidLeaseOwnership`               | Every `leased` run has a live holder and bounded `lease_expires_at`; a stale disconnect never overwrites or kills a newer connection's active run.                                                                                                                                                                   | A dead disconnect strands or kills the replacement connection's healthy run on grace expiry.                                                                                      | **PASS**                      |
| `NoDuplicateOrUnauthorizedDispatch` | A durable run is dispatched at most once. Only an undispatched job may be restarted. A claiming connection never receives a second copy. Cancellation and revocation prevent dispatch.                                                                                                                               | Two agent copies run concurrently in one workspace (spending credits twice and corrupting files), a lost run loops full restarts forever, or a cancelled/revoked run runs anyway. | **PASS**                      |
| `FencedZombieWrite`                 | A stale connection cannot settle an omitted job after replacement. An old epoch cannot renew leases, record steps or settle a new attempt.                                                                                                                                                                           | A zombie machine process overwrites or terminates a newer rerun with stale steps or a stale answer.                                                                               | **PASS**                      |
| `NoDroppedLiveResult`               | While a dispatched run on the current `lease_epoch` has neither finished, been cancelled, been marked for rerun, nor had its machine revoked, `finishMachineRun` never rejects its result POST with `404`.                                                                                                           | Replying `404` makes the machine discard a completed agent reply and forces a rerun from scratch.                                                                                 | **PASS**                      |
| `TerminalAndCancelHonored`          | Once finished, a run never appends post-finish room recovery events; once `cancel_requested` is committed before settlement, the run never settles as replied or failed (only `cancelled`).                                                                                                                          | A cancelled run shows a failure/recovery banner instead of cancelled, or post-finish `run.recovering`/`run.resumed` events pollute the room timeline.                             | **PASS**                      |
| `NoStrandedRun`                     | Every unfinished run has a bounded exit path: `leased` runs have `lease_expires_at` and are not pinned undelivered by an open pull (`dispatched_at = NULL`); `waiting` runs have `grace_deadline` and are not left un-rerunnable on a ready connection; `settling` runs have `grace_deadline` or `lease_expires_at`. | The run stays stuck forever and blocks every later `@mention` of that agent via per-agent FIFO ordering.                                                                          | **PASS**                      |

## Tell a real bug from a modeling error

`check-machine-hub.ts` automatically replays every TLC counterexample plus curated concurrency interleavings against the real `createDurableRunCoordinator` + `openPostgresStore` + `openRooms` using `AsyncLocalStorage`-scoped `Proxy` pause gates and deterministic mocked timers, printing one of three labels:

- **`FAIL [REAL BUG]`** — Both `DurableRunCoordinator.tla` and `src/server/modules/runs/durable-runs.ts` + `src/server/modules/runs/store.ts` violate the invariant on the printed action trace. Do not weaken the invariant or `DurableRunCoordinator.tla` to hide it.
- **`FAIL [MODEL DRIFT]`** — TLC violated the invariant on `DurableRunCoordinator.tla`, but replaying the same steps on the live code passed. Update `DurableRunCoordinator.tla` from the code.
- **`FAIL [CODE REGRESSION]`** — The live-code sweep caught a failure in `src/server/modules/runs/durable-runs.ts` + `src/server/modules/runs/store.ts` that `DurableRunCoordinator.tla` did not fail on. Update `DurableRunCoordinator.tla` if an action changed, and treat the live failure as a real bug.

The line numbers below and in `DurableRunCoordinator.tla` are those of the sync commit. The code was split since then. Find the functions of that commit here:

| At the sync commit                                                                               | Now, in `src/server/modules/runs/`                                       |
| :----------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| `settleRunOutcome`, `settleFailureOrAbort`                                                       | `run-transitions.ts`: `settle`, `settleIfCancelled`                      |
| `drainOutboxOnce`                                                                                | `outbox-drain.ts`, one run at a time through `src/server/coalesce.ts`    |
| `adoptRecoveredOnBoot`                                                                           | `boot-adoption.ts`: `adoptRecoveredRuns`                                 |
| `heartbeatMachine`, `failMissingDispatch`                                                        | `machine-heartbeat.ts`: `heartbeat`, `endOmitted`                        |
| `pullMachineJobs`, `disconnectOnClientAbort`                                                     | `machine-pull.ts`: `pull`, `disconnect`                                  |
| `claimReadyMachineJobsOnce`, `handleClaimedMachineRun`                                           | `machine-dispatch.ts`: `pullJobs`, `prepare`, `start`                    |
| `dispatchMachineJobs`, `releaseUndeliveredMachineJob`, `stopRepeatedRestart` (`full-restart.ts`) | `machine-dispatch.ts`: `dispatch`, `release`, `stopRestarting`           |
| `repeatedFullRestart` (`full-restart.ts`)                                                        | `run-input.ts`: `hasRestarted`                                           |
| `reconcileOnce`                                                                                  | `run-sweep.ts`: `sweep`                                                  |
| `recordMachineSteps`, `finishMachineRun`                                                         | `machine-reports.ts`                                                     |
| `admissionsAndContractsOf`, posting a message (`routes/deliveries.ts`)                           | `src/server/modules/rooms/`: `agent-admissions.ts`, `routes/messages.ts` |

The live replay finds two of its pause points by the function names `buildMachineJobForRun` and `noteDispatchedRestart` on the call stack. Renaming either stops the replay with an error.

Each TLA+ action maps to one atomic SQL CAS turn or synchronous continuation between `await` points in `src/server/modules/runs/`:

- `EnqueueRun` -> `modules/rooms/routes/deliveries.ts:201-249, 825-929` (`admissionsAndContractsOf` + outbox insert)
- `OutboxDrainBegin` / `OutboxDrainFinish` -> `durable-runs.ts:621-770` (`drainOutboxOnce`, split at `insertDurableRun` -> `settleFailureOrAbort` / `renewDurableRunLease`)
- `AdoptStarted` -> `modules/rooms/rooms.ts:170-216` + `durable-runs.ts:2629-2704` (`adoptRecoveredOnBoot`)
- `PullRegisterBegin` / `PullHeartbeatBegin` / `HeartbeatApply` / `HeartbeatAppendResumed` -> `durable-runs.ts:2829-3220` (`heartbeatMachine`) + `modules/runs/store.ts:984-1045` (`heartbeatMachine`), split at `store.heartbeatMachine` -> `renewDurableRunLease` / `failMissingDispatch` / `settleRunOutcome` -> `room.append([run.recovering, run.resumed])`
- `ClosePull` / `PullClaim` / `PullBuildStart` / `PullStopRepeatedRestart` / `PullDispatch` / `PullAbortBeforeDispatch` / `PullAbortAfterDispatch` / `PullNoteRestart` -> `durable-runs.ts:1697-2206, 2510-2546, 3221-3536` (`pullMachineJobs`, `claimReadyMachineJobsOnce`, `handleClaimedMachineRun`, `buildMachineJobForRun`) + `full-restart.ts:13-337` (`repeatedFullRestart`, `stopRepeatedRestart`, `releaseUndeliveredMachineJob`, `dispatchMachineJobs`) + `modules/runs/store.ts:407-712` (`claimMachineRuns`, `updateDurableRunStart`, `markMachineRunsDispatched`, `renewDurableRunLease`)
- `DisconnectBegin` / `DisconnectApply` -> `durable-runs.ts:3287-3356, 3715-3786` (`disconnectOnClientAbort`) + `modules/runs/store.ts:944-976` (`disconnectMachineSession`)
- `JobExitsOnMachine` / `RecordSteps` / `FinishBegin` / `FinishApply` -> `durable-runs.ts:3537-3651` (`recordMachineSteps`, `finishMachineRun`) + `modules/runs/store.ts:735-837` (`recordDurableRunSteps`, `settleDurableRun`)
- `TickLeaseTtl` / `TickRunGrace` / `TickGrace` / `ReconcileBegin` / `ReconcileApply` -> `durable-runs.ts:2209-2508` (`reconcileOnce`, split between snapshot/decision and SQL renew/settle)
- `CancelRunBegin` / `CancelRunSettle` -> `durable-runs.ts:2724-2794` (`cancelRun`) + `modules/runs/store.ts:170-216, 726-734` (`requestDurableRunCancel`, `tombstoneDurableRunCancel`)
- `RevokeMachine` -> `modules/runs/routes/machines.ts:153-162` + `durable-runs.ts:3652-3685` (`revokeMachine`)

## Updating the verification when code changes

1. Read the diff in `src/server/modules/runs/` and the callers listed above, then update the matching action in `DurableRunCoordinator.tla` and `replayTraceOnRealCode` in `scripts/check-machine-hub.ts` so every `await` boundary that crosses an external SQL/room commit stays explicitly modeled.
2. Change an invariant in `DurableRunCoordinator.tla` only when the product promise itself intentionally changed, citing the commit or test that changed it.
3. Run `node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts` and inspect the model with `/statechart`.
4. Confirm each passing invariant can still fail by making a temporary break in `src/server/modules/runs/` (and its matching line in `DurableRunCoordinator.tla`), observing the `FAIL`, and reverting the temporary break. `FencedZombieWrite` needs two breaks in the model, because a run is dispatched at most once and so no older copy can report: remove both the one-dispatch rule (`~rDispatched`) and the epoch check in `FinishApply`. On the live code one break is enough, such as dropping `m.connection_id` from the `omitted` condition of `settleDurableRun`. When a scenario in `curatedRealCodeScenarios` covers the broken path, also break the code alone and confirm it reports `FAIL [CODE REGRESSION]`. A curated scenario must wait with `await Promise.race([gate.reached, pending])` and throw when `gate.hit` is false. `flushAsync()` returns before a Postgres round trip ends, so the scenario then never builds its interleaving and passes on broken code.
5. Only then update `syncCommit` in both `SKILL.md` and `scripts/check-machine-hub.ts`.

## Scope, bounds, and exclusions

- **Bounds:** `1` machine, `1` machine run, `MaxConn = 2` sequential connections, `MaxEpoch = 2`, `MaxInflight = 2` concurrent cross-gateway RPCs, and either a member's machine or a cloud sandbox machine the server can wake (`mWakeable`) (`1,604,191` distinct reachable states explored exhaustively in TLC).
- **Assumptions:** A sandbox machine on a server with a wake budget (`machines.sandbox` and `sandboxWakeMs > 0`, so `graceDeadlineMsOf` returns `now + sandboxWakeMs`) is `mWakeable`: its machine grace never lapses until it is revoked, while each run's own `grace_deadline` still does. PostgreSQL single-statement CAS operations in `src/server/modules/runs/store.ts` execute atomically; revoked machine tokens fail `store.machineByToken` in `src/server/machine-auth.ts`; the sandbox keeper replaces a sandbox machine's token (`bindSandbox` in `src/server/modules/sandboxes/store.ts`) only after `isMachineOnline` returned false, and a connection whose token stopped working sends nothing more, which the model allows for every connection.
- **Not covered:** Multi-run per-agent FIFO chaining across `outbox` + `durable_runs` (2+ concurrent queued runs), server-hosted worker execution (`claimServerRun` / `server-run.ts`), machine and server workspace sync task claim/release/requeue lifecycle (`claimPendingWorkspaceSyncs` / `releaseWorkspaceSyncs` / `requeueRunningWorkspaceSyncs` / `claimPendingServerWorkspaceSyncs` in `src/server/modules/workspaces/` and `pullMachineJobs`), virtual room actor lease acquisition/handoff/rollback (`src/server/modules/rooms/room.ts` / `src/server/modules/rooms/rooms.ts`), S3 Claim-Check & content-addressed `RoomAsset` upload/bind/promotion/GC races (`src/server/modules/images/` & `src/server/modules/rooms/routes/deliveries.ts`), PostgreSQL `LISTEN/NOTIFY` event-stream catch-up (`src/server/event-stream.ts`), PostgreSQL lock and isolation effects under concurrent transactions (the one read-then-write race in `recordDurableRunSteps`, a reclaim committing between its read and its update, is pinned by `src/server/modules/runs/store.test.ts` instead), the SQL epoch predicates on their own (`src/server/store.test.ts` and `durable-runs-formal-fixes.test.ts` catch those), client-side retry/quick-pull loops (`src/machine/session.ts`, `src/machine/server-posts.ts`), and the sandbox keeper itself (`claimDueSandboxes`, `bindSandbox` and the program launch in `src/server/modules/sandboxes/`): the model assumes a sandbox machine can be woken but never checks that a wake happens.
