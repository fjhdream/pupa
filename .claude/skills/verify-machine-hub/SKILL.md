---

name: verify-machine-hub
description: Formally verify Pupa's distributed remote-machine run lifecycle, SQL lease/epoch fencing, and reconnect state machine (createDurableRunCoordinator in src/server/modules/runs/durable-runs.ts and SQL CAS in src/server/modules/runs/store.ts) with TLA+/TLC and live-code trace replay. Use whenever editing src/server/modules/runs/durable-runs.ts, machine/run CAS methods in src/server/modules/runs/store.ts, boot adoption in src/server/modules/rooms/rooms.ts, room run projection in src/server/modules/rooms/room.ts, local-machine stop wiring in src/server/app.ts, machine routes in src/server/modules/runs/routes/machines.ts, or mention/presence routing in src/server/modules/rooms/routes/deliveries.ts.
---

# Verify DurableRunCoordinator (Machine Run Lifecycle)

`createDurableRunCoordinator` in `src/server/modules/runs/durable-runs.ts` backed by the SQL CAS/lease tables in `src/server/modules/runs/store.ts` (`durable_runs`, `machines`, `outbox`) coordinates every agent run that executes on a member's computer across stateless gateway replicas, pull-consumer long polls (`>= 1.10.0`), legacy SSE streams (`< 1.10.0`), monotonic `lease_epoch` fencing, disconnect grace windows, surviving-process reattachment, rerun recovery, user stops, local sign-out, and token revocation. (It replaced the legacy in-memory `createMachineHub` in `src/server/modules/runs/machines.ts` in PR #67.)

This skill checks reachable multi-gateway interleavings of those steps with **TLA+ / TLC 1.7.4** and replays every counterexample (plus curated concurrency scenarios) directly against the live `createDurableRunCoordinator` + `openSqliteStore` + `openRooms` implementation.

## Coverage and sync commit

- **Sync commit:** `7b611b652a5fc54da9bad8b917e7027455ba7015`
- **Covered files and functions:**
  - `src/server/modules/runs/durable-runs.ts`: `createDurableRunCoordinator` (`drainOutboxOnce`, `handleClaimedMachineRun`, `claimReadyMachineJobsOnce`, `reconcileOnce`, `adoptRunningMachineRun`, `cancelRun`, `heartbeatMachine`, `disconnectOnClientAbort`, `pullMachineJobs`, `recordMachineSteps`, `finishMachineRun`, `revokeMachine`, `markMachineStopped`, `connectLegacyStream`, `claimLegacyHeld`, `reportLegacyPrograms`)
  - `src/server/modules/runs/store.ts`, which `storeOver` in `src/server/store.ts` spreads into the one `Store`: `insertDurableRun`, `claimMachineRuns`, `updateDurableRunStart`, `markMachineRunsDispatched`, `renewDurableRunLease`, `releaseDroppedMachineRun`, `recordDurableRunSteps`, `settleDurableRun`, `requestDurableRunCancel`, `disconnectMachineSession`, `heartbeatMachine`, `markMachineStopped`, `revokeMachine`
  - `src/server/modules/rooms/rooms.ts`: boot adoption loop calling `adoptRunningMachineRun`
  - `src/server/modules/rooms/room.ts`: room event projection (`run.started`, `run.recovering`, `run.resumed`, `run.finished`, `recovery.failed`)
  - `src/server/app.ts`: coordinator startup and `bridge.cancel` wiring to `markMachineStopped`
  - `src/server/modules/runs/routes/machines.ts`: `/api/machine/heartbeat`, `/api/machine/jobs/pull`, `/api/machine/jobs`, `/api/machine/held`, `/api/machine/programs`, `/api/machine/jobs/:runId/steps`, `/api/machine/jobs/:runId/result`, `DELETE /api/machines/:id`
  - `src/server/modules/rooms/routes/deliveries.ts`: `presenceOf` and outbox enqueue gating on machine presence/grace/revocation

Run `git diff -M 7b611b652a5fc54da9bad8b917e7027455ba7015 -- src/server/durable-runs.ts src/server/room.ts src/server/rooms.ts src/server/routes/machines.ts src/server/routes/deliveries.ts src/server/modules/runs/durable-runs.ts src/server/store.ts src/server/modules/runs/store.ts src/server/modules/rooms/room.ts src/server/modules/rooms/rooms.ts src/server/app.ts src/server/modules/runs/routes/machines.ts src/server/modules/rooms/routes/deliveries.ts` first if you did not author the current tree. The sync commit predates the move into `src/server/modules/`, so the command names both the old and the new paths and `-M` pairs them up. Move the sync commit forward (in both this file and `scripts/check-machine-hub.ts`) **only after** you confirm `DurableRunCoordinator.tla` describes the code at the new commit.

## Run the check

From the repository root, run:

```sh
node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts
```

Pass `--only <InvariantName>` to check one invariant or `--json` for structured output. On the first run, the script resolves pinned `tla2tools@1.7.4` and Temurin Java 25 through `mise` (or uses `JAVA` and `TLA2TOOLS` if set).

Also inspect every TLA+ result with the `/statechart` skill on `.claude/skills/verify-machine-hub/DurableRunCoordinator.tla`, `.claude/skills/verify-machine-hub/DurableRunCoordinator.cfg`, and `.claude/skills/verify-machine-hub/DurableRunCoordinator.view.ts`. When an invariant fails, `/statechart` renders the shortest counterexample path in plain words; when all invariants pass within its state budget, `/statechart` draws how `DurableRunCoordinator` moves between states.

## Properties checked

| Invariant                           | Promise (plain words)                                                                                                                                                                                                                                                                                                | Harm when broken                                                                                                                                                      | Status (`800,875` TLC states) |
| :---------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------- |
| `ValidLeaseOwnership`               | Every `leased` run has a live holder and bounded `lease_expires_at`; a stale disconnect never overwrites a newer connection's active run; an intentionally stopped local machine is never resurrected without `register=true`.                                                                                       | A dead disconnect strands or kills the replacement connection's healthy run on grace expiry, or an in-flight heartbeat brings a signed-out local machine back online. | **PASS**                      |
| `NoDuplicateOrUnauthorizedDispatch` | A run is dispatched at most once unless an explicit rerun or dropped-pull release authorized another copy, is never resent to a claiming connection, and is never dispatched after cancel, revoke, or intentional stop.                                                                                              | Two agent copies run concurrently in one workspace (spending credits twice and corrupting files), or a stopped/cancelled run executes anyway.                         | **PASS**                      |
| `FencedZombieWrite`                 | Once a newer `lease_epoch` is claimed or a rerun is requested, a stale epoch or pre-rerun result settlement never succeeds in renewing leases, recording steps, or settling the run.                                                                                                                                 | A zombie machine process overwrites or terminates a newer rerun with stale steps or a stale answer.                                                                   | **PASS**                      |
| `NoDroppedLiveResult`               | While a dispatched run on the current `lease_epoch` has neither finished, been cancelled, been marked for rerun, nor had its machine revoked, `finishMachineRun` never rejects its result POST with `404`.                                                                                                           | Replying `404` makes the machine discard a completed agent reply and forces a rerun from scratch.                                                                     | **PASS**                      |
| `TerminalAndCancelHonored`          | Once finished, a run never appends post-finish room recovery events; once `cancel_requested` is committed before settlement, the run never settles as replied or failed (only `cancelled`).                                                                                                                          | A cancelled run shows a failure/recovery banner instead of cancelled, or post-finish `run.recovering`/`run.resumed` events pollute the room timeline.                 | **PASS**                      |
| `NoStrandedRun`                     | Every unfinished run has a bounded exit path: `leased` runs have `lease_expires_at` and are not pinned undelivered by an open pull (`dispatched_at = NULL`); `waiting` runs have `grace_deadline` and are not left un-rerunnable on a ready connection; `settling` runs have `grace_deadline` or `lease_expires_at`. | The run stays stuck forever and blocks every later `@mention` of that agent via per-agent FIFO ordering.                                                              | **PASS**                      |

## Tell a real bug from a modeling error

`check-machine-hub.ts` automatically replays every TLC counterexample plus curated concurrency interleavings against the real `createDurableRunCoordinator` + `openSqliteStore` + `openRooms` using `AsyncLocalStorage`-scoped `Proxy` pause gates and deterministic mocked timers, printing one of three labels:

- **`FAIL [REAL BUG]`** — Both `DurableRunCoordinator.tla` and `src/server/modules/runs/durable-runs.ts` + `src/server/modules/runs/store.ts` violate the invariant on the printed action trace. Do not weaken the invariant or `DurableRunCoordinator.tla` to hide it.
- **`FAIL [MODEL DRIFT]`** — TLC violated the invariant on `DurableRunCoordinator.tla`, but replaying the same steps on the live code passed. Update `DurableRunCoordinator.tla` from the code.
- **`FAIL [CODE REGRESSION]`** — The live-code sweep caught a failure in `src/server/modules/runs/durable-runs.ts` + `src/server/modules/runs/store.ts` that `DurableRunCoordinator.tla` did not fail on. Update `DurableRunCoordinator.tla` if an action changed, and treat the live failure as a real bug.

Each TLA+ action maps to one atomic SQL CAS turn or synchronous continuation between `await` points in `src/server/modules/runs/durable-runs.ts` and `src/server/modules/runs/store.ts`:

- `EnqueueRun` -> `deliveries.ts:825-918` (`presenceOf` + outbox insert)
- `OutboxDrainBegin` / `OutboxDrainFinish` -> `durable-runs.ts:524-612` (`drainOutboxOnce`, split at `insertDurableRun` -> `settleRunOutcome` / `renewDurableRunLease`)
- `AdoptStarted` -> `modules/rooms/rooms.ts:167-210` + `durable-runs.ts:1994-2068` (`adoptRunningMachineRun`)
- `PullRegisterBegin` / `PullHeartbeatBegin` / `HeartbeatApply` / `HeartbeatAppendResumed` -> `durable-runs.ts:2201-2506` (`heartbeatMachine`) + `modules/runs/store.ts:1062-1145` (`heartbeatMachine`), split at `store.heartbeatMachine` -> `renewDurableRunLease` / `releaseDroppedMachineRun` / `settleRunOutcome` -> `room.append([run.recovering, run.resumed])`
- `LegacyConnect` / `LegacyClaimBegin` / `LegacyReportProgramsBegin` / `LegacyTouch` -> `durable-runs.ts:2845-3168` (`connectLegacyStream`, `claimLegacyHeld`, `reportLegacyPrograms`)
- `ClosePull` / `PullClaim` / `PullBuildStart` / `PullDispatch` / `PullAbortBeforeDispatch` -> `durable-runs.ts:1053-1557, 2588-2703` (`pullMachineJobs`, `claimReadyMachineJobsOnce`, `handleClaimedMachineRun`) + `modules/runs/store.ts:413-663` (`claimMachineRuns`, `updateDurableRunStart`, `markMachineRunsDispatched`)
- `DisconnectBegin` / `DisconnectApply` -> `durable-runs.ts:2518-2587, 2873-2941` (`disconnectOnClientAbort`, legacy SSE detach) + `modules/runs/store.ts:1013-1054` (`disconnectMachineSession`)
- `JobExitsOnMachine` / `RecordSteps` / `FinishBegin` / `FinishApply` -> `durable-runs.ts:2704-2805` (`recordMachineSteps`, `finishMachineRun`) + `modules/runs/store.ts:761-891` (`recordDurableRunSteps`, `settleDurableRun`)
- `TickLeaseTtl` / `TickGrace` / `ReconcileBegin` / `ReconcileApply` -> `durable-runs.ts:1561-1848` (`reconcileOnce`, split between snapshot/decision and SQL renew/settle)
- `CancelRunBegin` / `CancelRunSettle` -> `durable-runs.ts:2087-2166` (`cancelRun`) + `modules/runs/store.ts:752-760` (`requestDurableRunCancel`)
- `StopLocalMachine` -> `app.ts:446-450` + `durable-runs.ts:2824-2844` (`markMachineStopped`) + `modules/runs/store.ts:1157-1187`
- `RevokeMachine` -> `modules/runs/routes/machines.ts:180-184` + `durable-runs.ts:2806-2823` (`revokeMachine`)

## Updating the verification when code changes

1. Read the diff in `src/server/modules/runs/durable-runs.ts`, `src/server/modules/runs/store.ts`, and the callers listed above, then update the matching action in `DurableRunCoordinator.tla` and `replayTraceOnRealCode` in `scripts/check-machine-hub.ts` so every `await` boundary that crosses an external SQL/room commit stays explicitly modeled.
2. Change an invariant in `DurableRunCoordinator.tla` only when the product promise itself intentionally changed, citing the commit or test that changed it.
3. Run `node .claude/skills/verify-machine-hub/scripts/check-machine-hub.ts` and inspect the model with `/statechart`.
4. Confirm each passing invariant (or passing mode) can still fail by making a temporary break in `src/server/modules/runs/durable-runs.ts` or `src/server/modules/runs/store.ts` (and its matching line in `DurableRunCoordinator.tla`), observing the `FAIL`, and reverting the temporary break.
5. Only then update `syncCommit` in both `SKILL.md` and `scripts/check-machine-hub.ts`.

## Scope, bounds, and exclusions

- **Bounds:** `1` machine, `1` machine run, `MaxConn = 2` sequential connections, `MaxEpoch = 2`, `MaxInflight = 2` concurrent cross-gateway RPCs, and both `"pull"` (`>= 1.10.0`) and `"legacy"` (`< 1.10.0`) protocol modes (`800,875` distinct reachable states explored exhaustively in TLC).
- **Assumptions:** SQLite/PostgreSQL single-statement CAS operations in `src/server/modules/runs/store.ts` execute atomically; revoked machine tokens fail `store.machineByToken` in `src/server/modules/runs/routes/machines.ts`; legacy `< 1.10.0` clients do not transmit `connectionId` or `epoch` on `/steps` or `/result`, so fresh requests arriving after replacement cannot be distinguished on the wire (protocol limitation).
- **Not covered:** Multi-run per-agent FIFO chaining across `outbox` + `durable_runs` (2+ concurrent queued runs), server-hosted worker execution (`claimServerRun` / `runOneServerJob`), virtual room actor lease acquisition/handoff/rollback (`src/server/modules/rooms/room.ts` / `src/server/modules/rooms/rooms.ts`), S3 Claim-Check image upload/bind/GC races (`src/server/modules/rooms/routes/deliveries.ts` / `src/server/modules/images/object-store.ts`), PostgreSQL `LISTEN/NOTIFY` event-stream catch-up (`src/server/event-stream.ts`), PostgreSQL vs SQLite lock/isolation differences under concurrent transactions (the one read-then-write race in `recordDurableRunSteps`, a reclaim committing between its read and its update, is pinned by `src/server/modules/runs/store.test.ts` instead), the SQL epoch predicates on their own (the curated scenarios pass with the `settleDurableRun` epoch fence removed; `src/server/store.test.ts` and `durable-runs-formal-fixes.test.ts` catch that), and client-side `runMachine` retry/quick-pull loops (`src/machine/run-machine.ts`).
