---

name: verify-machine-hub
description: Formally verify Pupa's distributed remote-machine run lifecycle, SQL lease/epoch fencing, full-restart budget, and reconnect state machine (createDurableRunCoordinator in src/server/modules/runs/durable-runs.ts, full-restart tracking in src/server/full-restart.ts, and SQL CAS in src/server/modules/runs/store.ts) with TLA+/TLC and live-code trace replay. Use whenever editing src/server/modules/runs/durable-runs.ts, src/server/full-restart.ts, machine/run CAS methods in src/server/modules/runs/store.ts, boot adoption in src/server/modules/rooms/rooms.ts, room run projection in src/server/modules/rooms/room.ts, coordinator startup wiring in src/server/app.ts, machine routes in src/server/modules/runs/routes/machines.ts, or mention/presence routing in src/server/modules/rooms/routes/deliveries.ts.
---

# Verify DurableRunCoordinator (Machine Run Lifecycle)

`createDurableRunCoordinator` in `src/server/modules/runs/durable-runs.ts` backed by `src/server/full-restart.ts` and the SQL CAS/lease tables in `src/server/modules/runs/store.ts` (`durable_runs`, `machines`, `outbox`) coordinates every agent run that executes on a member's computer across stateless gateway replicas, pull-consumer long polls (`>= 1.10.0`), legacy SSE streams (`< 1.10.0`), monotonic `lease_epoch` fencing, disconnect grace windows, surviving-process reattachment, one restart for interrupted dispatch preparation (PR #84), user stops, and token revocation. (It replaced the legacy in-memory `createMachineHub` in `src/server/modules/runs/machines.ts` in PR #67.)

This skill checks reachable multi-gateway interleavings of those steps with **TLA+ / TLC 1.7.4** and replays every counterexample (plus curated concurrency scenarios) directly against the live `createDurableRunCoordinator` + `openPostgresStore` + `openRooms` implementation.

## Coverage and sync commit

- **Sync commit:** `3ca61094dd5246294143a9743e8038169b6545ec`
- **Covered files and functions:**
  - `src/server/modules/runs/durable-runs.ts`: `createDurableRunCoordinator` (`drainOutboxOnce`, `buildMachineJobForRun`, `handleClaimedMachineRun`, `claimReadyMachineJobsOnce`, `reconcileOnce`, `adoptRecoveredOnBoot`, `cancelRun`, `heartbeatMachine`, `disconnectOnClientAbort`, `pullMachineJobs`, `recordMachineSteps`, `finishMachineRun`, `revokeMachine`, `connectLegacyStream`, `touchLegacyStream`, `claimLegacyHeld`, `reportLegacyPrograms`)
  - `src/server/full-restart.ts`: `repeatedFullRestart`, `stopRepeatedRestart`, `restartNotes`, `releaseUndeliveredMachineJob`, `dispatchMachineJobs`
  - `src/server/modules/runs/rows.ts`: `DurableRunExpiryGuard` and `RenewDurableRunLeaseInput`
  - `src/server/modules/runs/store.ts`, which `storeOver` in `src/server/store.ts` spreads into the one `Store`: `insertDurableRun`, `tombstoneDurableRunCancel`, `claimMachineRuns`, `updateDurableRunStart`, `markMachineRunsDispatched`, `renewDurableRunLease`, `releaseDroppedMachineRun`, `recordDurableRunSteps`, `settleDurableRun`, `requestDurableRunCancel`, `disconnectMachineSession`, `heartbeatMachine`, `revokeMachine`
  - `src/server/modules/rooms/rooms.ts`: boot adoption loop calling `planRecovery` / `adoptRecoveredOnBoot`
  - `src/server/modules/rooms/room.ts`: room event projection (`run.started`, `run.waiting`, `run.recovering`, `run.resumed`, `run.finished`, `recovery.failed`)
  - `src/server/machine-auth.ts` checks machine bearer tokens.
  - `src/server/app.ts`: coordinator startup wiring
  - `src/server/modules/runs/routes/machines.ts`: `/api/machine/heartbeat`, `/api/machine/jobs/pull`, `/api/machine/jobs`, `/api/machine/held`, `/api/machine/programs`, `/api/machine/jobs/:runId/steps`, `/api/machine/jobs/:runId/result`, `DELETE /api/machines/:id`
  - `src/server/modules/rooms/routes/deliveries.ts`: `admissionsAndContractsOf` and outbox enqueue gating on machine admission/grace/revocation, including a resting sandbox machine that admits mentions

Run `git diff 3ca61094dd5246294143a9743e8038169b6545ec -- src/server/modules/runs/durable-runs.ts src/server/full-restart.ts src/server/store.ts src/server/modules/runs/store.ts src/server/modules/runs/rows.ts src/server/modules/rooms/room.ts src/server/modules/rooms/rooms.ts src/server/app.ts src/server/machine-auth.ts src/server/modules/runs/routes/machines.ts src/server/modules/rooms/routes/deliveries.ts` first if you did not author the current tree. Move the sync commit forward (in both this file and `scripts/check-machine-hub.ts`) **only after** you confirm `DurableRunCoordinator.tla` describes the code at the new commit.

## Run the check

From the repository root, run:

```sh
node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts
```

Pass `--only <InvariantName>` to check one invariant or `--json` for structured output. On the first run, the script resolves pinned `tla2tools@1.7.4` and Temurin Java 25 through `mise` (or uses `JAVA` and `TLA2TOOLS` if set).

Also inspect every TLA+ result with the `/statechart` skill on `.claude/skills/verify-machine-hub/DurableRunCoordinator.tla`, `.claude/skills/verify-machine-hub/DurableRunCoordinator.cfg`, and `.claude/skills/verify-machine-hub/DurableRunCoordinator.view.ts`. When an invariant fails, `/statechart` renders the shortest counterexample path in plain words; when all invariants pass within its state budget, `/statechart` draws how `DurableRunCoordinator` moves between states.

## Handling missing reports

The server records delivery in `durable_runs.dispatched_at`. A replacement connection can report the same live job and epoch to resume it. If a registration or program report omits a previously dispatched job, or the holder omits it after two thirds of the lease TTL, the server closes the job as disconnected. A pending cancellation still wins. The settlement checks the epoch, dispatch record, run status and current unrevoked machine connection together. A late omission from a replaced connection cannot close its successor’s job.

Each durable run has one dispatch credit. A missing report never restores it. A pull interrupted before dispatch can still recover, including a single restart if preparation recorded `started_at`. Boot adoption of a legacy epoch-zero run has no recorded dispatch. A user retry creates a separate run.

`src/server/modules/runs/rerun-stop.test.ts` and `src/server/distributed-regressions.test.ts` cover these transitions. The live replay also pauses an omission while a new connection reattaches the job.

## Properties checked

| Invariant                           | Promise (plain words)                                                                                                                                                                                                                                                                                                | Harm when broken                                                                                                                                                                  | Status for `1,718,593` states |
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

Each TLA+ action maps to one atomic SQL CAS turn or synchronous continuation between `await` points in `src/server/modules/runs/durable-runs.ts`, `src/server/full-restart.ts`, and `src/server/modules/runs/store.ts`:

- `EnqueueRun` -> `modules/rooms/routes/deliveries.ts:197-255, 825-931` (`admissionsAndContractsOf` + outbox insert)
- `OutboxDrainBegin` / `OutboxDrainFinish` -> `durable-runs.ts:565-712` (`drainOutboxOnce`, split at `insertDurableRun` -> `settleFailureOrAbort` / `renewDurableRunLease`)
- `AdoptStarted` -> `modules/rooms/rooms.ts:171-217` + `durable-runs.ts:2563-2637` (`adoptRecoveredOnBoot`)
- `PullRegisterBegin` / `PullHeartbeatBegin` / `HeartbeatApply` / `HeartbeatAppendResumed` -> `durable-runs.ts:2761-3158` (`heartbeatMachine`) + `modules/runs/store.ts:1047-1130` (`heartbeatMachine`), split at `store.heartbeatMachine` -> `renewDurableRunLease` / `failMissingDispatch` / `settleRunOutcome` -> `room.append([run.recovering, run.resumed])`
- `LegacyConnect` / `LegacyClaimBegin` / `LegacyReportProgramsBegin` / `LegacyTouch` -> `durable-runs.ts:3645-4017` (`connectLegacyStream`, `touchLegacyStream`, `claimLegacyHeld`, `reportLegacyPrograms`)
- `ClosePull` / `PullClaim` / `PullBuildStart` / `PullStopRepeatedRestart` / `PullDispatch` / `PullAbortBeforeDispatch` / `PullAbortAfterDispatch` / `PullNoteRestart` -> `durable-runs.ts:1576-2105, 2415-2455, 3120-3435` (`pullMachineJobs`, `claimReadyMachineJobsOnce`, `handleClaimedMachineRun`, `buildMachineJobForRun`, `pumpLegacyStream`) + `full-restart.ts:4-322` (`repeatedFullRestart`, `stopRepeatedRestart`, `releaseUndeliveredMachineJob`, `dispatchMachineJobs`) + `modules/runs/store.ts:406-660` (`claimMachineRuns`, `updateDurableRunStart`, `markMachineRunsDispatched`, `renewDurableRunLease`)
- `DisconnectBegin` / `DisconnectApply` -> `durable-runs.ts:3221-3294, 3673-3750` (`disconnectOnClientAbort`, legacy SSE detach) + `modules/runs/store.ts:998-1039` (`disconnectMachineSession`)
- `JobExitsOnMachine` / `RecordSteps` / `FinishBegin` / `FinishApply` -> `durable-runs.ts:3475-3589` (`recordMachineSteps`, `finishMachineRun`) + `modules/runs/store.ts:746-876` (`recordDurableRunSteps`, `settleDurableRun`)
- `TickLeaseTtl` / `TickRunGrace` / `TickGrace` / `ReconcileBegin` / `ReconcileApply` -> `durable-runs.ts:2141-2457` (`reconcileOnce`, split between snapshot/decision and SQL renew/settle)
- `CancelRunBegin` / `CancelRunSettle` -> `durable-runs.ts:2656-2726` (`cancelRun`) + `modules/runs/store.ts:169-215, 737-745` (`requestDurableRunCancel`, `tombstoneDurableRunCancel`)
- `RevokeMachine` -> `modules/runs/routes/machines.ts:153-162` + `durable-runs.ts:3646` (`revokeMachine`)

## Updating the verification when code changes

1. Read the diff in `src/server/modules/runs/durable-runs.ts`, `src/server/full-restart.ts`, `src/server/modules/runs/store.ts`, and the callers listed above, then update the matching action in `DurableRunCoordinator.tla` and `replayTraceOnRealCode` in `scripts/check-machine-hub.ts` so every `await` boundary that crosses an external SQL/room commit stays explicitly modeled.
2. Change an invariant in `DurableRunCoordinator.tla` only when the product promise itself intentionally changed, citing the commit or test that changed it.
3. Run `node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts` and inspect the model with `/statechart`.
4. Confirm each passing invariant (or passing mode) can still fail by making a temporary break in `src/server/modules/runs/durable-runs.ts` or `src/server/modules/runs/store.ts` (and its matching line in `DurableRunCoordinator.tla`), observing the `FAIL`, and reverting the temporary break.
5. Only then update `syncCommit` in both `SKILL.md` and `scripts/check-machine-hub.ts`.

## Scope, bounds, and exclusions

- **Bounds:** `1` machine, `1` machine run, `MaxConn = 2` sequential connections, `MaxEpoch = 2`, `MaxInflight = 2` concurrent cross-gateway RPCs, both `"pull"` (`>= 1.10.0`) and `"legacy"` (`< 1.10.0`) protocol modes, and in pull mode either a member's machine or a cloud sandbox machine the server can wake (`mWakeable`) (`1,718,593` distinct reachable states explored exhaustively in TLC).
- **Assumptions:** A sandbox machine on a server with a wake budget (`machines.sandbox` and `sandboxWakeMs > 0`, so `graceDeadlineMsOf` returns `now + sandboxWakeMs`) is `mWakeable`: its machine grace never lapses until it is revoked, while each run's own `grace_deadline` still does. PostgreSQL single-statement CAS operations in `src/server/modules/runs/store.ts` execute atomically; revoked machine tokens fail `store.machineByToken` in `src/server/machine-auth.ts`; legacy `< 1.10.0` clients do not transmit `connectionId` or `epoch` on `/steps` or `/result`, so fresh requests arriving after replacement cannot be distinguished on the wire (protocol limitation).
- **Not covered:** Multi-run per-agent FIFO chaining across `outbox` + `durable_runs` (2+ concurrent queued runs), server-hosted worker execution (`claimServerRun` / `runOneServerJob`), machine and server workspace sync task claim/release/requeue lifecycle (`claimPendingWorkspaceSyncs` / `releaseWorkspaceSyncs` / `requeueRunningWorkspaceSyncs` / `claimPendingServerWorkspaceSyncs` in `src/server/modules/workspaces/` and `pullMachineJobs`), agent-emitted step notes spoofing the `"已从头重新运行"` substring checked by `repeatedFullRestart`, virtual room actor lease acquisition/handoff/rollback (`src/server/modules/rooms/room.ts` / `src/server/modules/rooms/rooms.ts`), S3 Claim-Check & content-addressed `RoomAsset` upload/bind/promotion/GC races (`src/server/modules/images/` & `src/server/modules/rooms/routes/deliveries.ts`), PostgreSQL `LISTEN/NOTIFY` event-stream catch-up (`src/server/event-stream.ts`), PostgreSQL lock and isolation effects under concurrent transactions (the one read-then-write race in `recordDurableRunSteps`, a reclaim committing between its read and its update, is pinned by `src/server/modules/runs/store.test.ts` instead), the SQL epoch predicates on their own (`src/server/store.test.ts` and `durable-runs-formal-fixes.test.ts` catch those), and client-side `runMachine` retry/quick-pull loops (`src/machine/run-machine.ts`).
