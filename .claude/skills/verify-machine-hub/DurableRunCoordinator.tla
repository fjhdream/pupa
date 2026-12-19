---- MODULE DurableRunCoordinator ----
EXTENDS Integers

CONSTANTS MaxConn, MaxEpoch, MaxInflight

VARIABLES
  \* Protocol mode for this machine ("pull" >= 1.10.0 vs "legacy" SSE < 1.10.0)
  mMode,
  \* Durable `machines` row (src/server/store.ts)
  nextConn,
  mRevoked,
  mConn,
  mProg,
  mFresh,
  mGraceActive,
  \* A sandbox machine this server can wake (sandboxWakeMs > 0 in
  \* durable-runs.ts graceDeadlineMsOf): its grace never lapses until revoked.
  mWakeable,
  openPullConn,
  staleHbUsed,
  \* Durable `outbox` and `durable_runs` row (src/server/modules/runs/store.ts)
  outboxState,
  rStatus,
  rHolder,
  rEpoch,
  rLeaseSet,
  rLeaseExpired,
  rGraceSet,
  rGraceExpired,
  rStaleGrace,
  rCancelReq,
  rStarted,
  rDispatched,
  rReranPending,
  rFullRestarts,
  \* Room timeline projection (src/server/modules/rooms/room.ts, packages/contract/src/room.ts)
  roomStatus,
  roomOutcome,
  roomHasReranNote,
  \* Multi-gateway in-flight RPC continuation slots (await gaps in src/server/modules/runs/durable-runs.ts)
  pullPhase,
  pullConn,
  pullEpoch,
  pullWasStarted,
  notePhase,
  noteConn,
  noteEpoch,
  hbPhase,
  hbConn,
  hbEpoch,
  hbRepEpoch,
  hbWasWaiting,
  hbSnapCancel,
  hbSnapStatus,
  hbGraceFallback,
  discPhase,
  discConn,
  discEpoch,
  finPhase,
  finConn,
  finEpoch,
  finOrigEpoch,
  cancelPhase,
  sweepPhase,
  sweepEpoch,
  sweepHolder,
  sweepOrigHolder,
  \* Machine-side execution state & invariant trackers
  connHasJob,
  connJobEpoch,
  connClaimed,
  dispatchCredit,
  fullRestarts,
  \* Single-step pulse recording an action-level safety violation on the transition that caused it
  violation

vars == <<
  mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
  openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
  rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted,
  rDispatched, rReranPending, rFullRestarts, roomStatus, roomOutcome, roomHasReranNote,
  pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch,
  hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
  hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
  finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
  connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts, violation
>>

Conns == 1..MaxConn

ActiveInflight ==
  (IF outboxState \in {"processing_revoked", "processing_waiting", "processing_offline"} THEN 1 ELSE 0)
  + (IF pullPhase /= "none" THEN 1 ELSE 0)
  + (IF notePhase /= "none" THEN 1 ELSE 0)
  + (IF hbPhase /= "none" THEN 1 ELSE 0)
  + (IF discPhase /= "none" THEN 1 ELSE 0)
  + (IF finPhase /= "none" THEN 1 ELSE 0)
  + (IF cancelPhase /= "none" THEN 1 ELSE 0)
  + (IF sweepPhase /= "none" THEN 1 ELSE 0)

IsOnline ==
  /\ ~mRevoked
  /\ mConn /= 0
  /\ (mFresh \/ (mMode = "pull" /\ openPullConn = mConn))

\* graceDeadlineMsOf (durable-runs.ts): the machine's grace, or for a wakeable
\* sandbox machine now + sandboxWakeMs, which is always ahead.
GraceOpen == mGraceActive \/ (mWakeable /\ ~mRevoked)

\* Exact SQL WHERE predicate of store.settleDurableRun (src/server/modules/runs/store.ts:782-837)
\* epochArg = -1 represents undefined (no epoch filter).
SettleEligible(epochArg, ifExpiredArg, reqUncancelled, reqNotReran) ==
  /\ rStatus \in {"queued", "leased", "waiting", "settling"}
  /\ (~reqUncancelled \/ ~rCancelReq)
  /\ (~reqNotReran \/ ~rReranPending)
  /\ (epochArg = -1 \/ rEpoch = epochArg \/ rEpoch = 0)
  /\ (
       ifExpiredArg = "none"
       \/ (ifExpiredArg = "omitted" /\ rStatus \in {"leased", "waiting"} /\ rDispatched
           /\ ~mRevoked /\ mConn = hbConn)
       \/ (ifExpiredArg = "lease" /\ rStatus = "leased" /\ rLeaseSet /\ rLeaseExpired)
       \/ (ifExpiredArg = "grace" /\ rStatus \in {"waiting", "queued"} /\ rGraceSet /\ rGraceExpired)
       \/ (ifExpiredArg = "settling" /\ rStatus = "settling"
           /\ ((rGraceSet /\ rGraceExpired) \/ (~rGraceSet /\ rLeaseSet /\ rLeaseExpired)))
     )

ApplySettle(targetOutcome, epochArg, ifExpiredArg, reqUncancelled, reqNotReran, extraViol) ==
  IF SettleEligible(epochArg, ifExpiredArg, reqUncancelled, reqNotReran) THEN
    /\ rStatus' = "finished"
    /\ rLeaseSet' = FALSE
    /\ rLeaseExpired' = FALSE
    /\ IF roomStatus /= "finished" THEN
         /\ roomStatus' = "finished"
         /\ roomOutcome' = targetOutcome
         /\ violation' =
              IF extraViol /= "none" THEN extraViol
              ELSE IF rCancelReq /\ targetOutcome /= "cancelled" THEN "cancel_overridden"
              ELSE "none"
       ELSE
         /\ violation' = extraViol
         /\ UNCHANGED <<roomStatus, roomOutcome>>
  ELSE
    /\ violation' = extraViol
    /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>

\* settleFailureOrAbort (src/server/modules/runs/durable-runs.ts:539-560):
\* requires cancel_requested = false; if fenced by a concurrent cancel, settles as aborted.
ApplyFailureOrAbortWithViol(targetOutcome, epochArg, ifExpiredArg, extraViol) ==
  IF SettleEligible(epochArg, ifExpiredArg, TRUE, FALSE) THEN
    ApplySettle(targetOutcome, epochArg, ifExpiredArg, TRUE, FALSE, extraViol)
  ELSE IF rStatus \in {"queued", "leased", "waiting", "settling"} /\ rCancelReq THEN
    ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
  ELSE
    /\ violation' = "none"
    /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>

ApplyFailureOrAbort(targetOutcome, epochArg, ifExpiredArg) ==
  ApplyFailureOrAbortWithViol(targetOutcome, epochArg, ifExpiredArg, "none")

ClearHb ==
  /\ hbPhase' = "none"
  /\ hbConn' = 0
  /\ hbEpoch' = 0
  /\ hbRepEpoch' = 0
  /\ hbWasWaiting' = FALSE
  /\ hbSnapCancel' = FALSE
  /\ hbSnapStatus' = "none"
  /\ hbGraceFallback' = FALSE

Init ==
  /\ mMode \in {"pull", "legacy"}
  /\ nextConn = 0
  /\ mRevoked = FALSE
  /\ mConn = 0
  /\ mProg = "none"
  /\ mFresh = FALSE
  /\ mGraceActive = FALSE
  /\ mWakeable \in (IF mMode = "pull" THEN BOOLEAN ELSE {FALSE})
  /\ openPullConn = 0
  /\ staleHbUsed = FALSE
  /\ outboxState = "none"
  /\ rStatus = "none"
  /\ rHolder = 0
  /\ rEpoch = 0
  /\ rLeaseSet = FALSE
  /\ rLeaseExpired = FALSE
  /\ rGraceSet = FALSE
  /\ rGraceExpired = FALSE
  /\ rStaleGrace = FALSE
  /\ rCancelReq = FALSE
  /\ rStarted = FALSE
  /\ rDispatched = FALSE
  /\ rReranPending = FALSE
  /\ rFullRestarts = 0
  /\ roomStatus = "none"
  /\ roomOutcome = "none"
  /\ roomHasReranNote = FALSE
  /\ pullPhase = "none"
  /\ pullConn = 0
  /\ pullEpoch = 0
  /\ pullWasStarted = FALSE
  /\ notePhase = "none"
  /\ noteConn = 0
  /\ noteEpoch = 0
  /\ hbPhase = "none"
  /\ hbConn = 0
  /\ hbEpoch = 0
  /\ hbRepEpoch = 0
  /\ hbWasWaiting = FALSE
  /\ hbSnapCancel = FALSE
  /\ hbSnapStatus = "none"
  /\ hbGraceFallback = FALSE
  /\ discPhase = "none"
  /\ discConn = 0
  /\ discEpoch = 0
  /\ finPhase = "none"
  /\ finConn = 0
  /\ finEpoch = 0
  /\ finOrigEpoch = 0
  /\ cancelPhase = "none"
  /\ sweepPhase = "none"
  /\ sweepEpoch = 0
  /\ sweepHolder = 0
  /\ sweepOrigHolder = 0
  /\ connHasJob = [c \in Conns |-> "none"]
  /\ connJobEpoch = [c \in Conns |-> 0]
  /\ connClaimed = [c \in Conns |-> FALSE]
  /\ dispatchCredit = 1
  /\ fullRestarts = 0
  /\ violation = "none"

\* ---------------------------------------------------------------------------
\* 1. Enqueue & Outbox materialization (deliveries.ts:825-929, durable-runs.ts:621-770)
\* ---------------------------------------------------------------------------

EnqueueRun ==
  /\ outboxState = "none"
  /\ rStatus = "none"
  /\ ~mRevoked
  /\ (
       (IsOnline /\ mProg = "ready")
       \/ (~IsOnline /\ GraceOpen)
     )
  /\ outboxState' = "pending"
  /\ roomStatus' = "queued"
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired,
       rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted,
       notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch, finPhase,
       finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* First step of drainOutboxOnce: insertDurableRun (ON CONFLICT DO NOTHING) + read mState
OutboxDrainBegin ==
  /\ outboxState = "pending"
  /\ violation' = "none"
  /\ IF rStatus = "none" THEN
       /\ rStatus' = "queued"
       /\ IF mRevoked THEN
            /\ ActiveInflight < MaxInflight
            /\ outboxState' = "processing_revoked"
          ELSE IF ~IsOnline THEN
            /\ ActiveInflight < MaxInflight
            /\ outboxState' = IF GraceOpen THEN "processing_waiting" ELSE "processing_offline"
          ELSE
            outboxState' = "done"
     ELSE
       \* Tombstoned already by cancelRun
       /\ outboxState' = "done"
       /\ UNCHANGED rStatus
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, rHolder, rEpoch, rLeaseSet, rLeaseExpired,
       rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted,
       notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch, finPhase,
       finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* Second step of drainOutboxOnce (durable-runs.ts:679-744): fenced on leaseEpoch = 0
OutboxDrainFinish ==
  /\ outboxState \in {"processing_revoked", "processing_waiting", "processing_offline"}
  /\ outboxState' = "done"
  /\ IF outboxState = "processing_revoked" THEN
       /\ ApplyFailureOrAbort("failed_revoked", 0, "none")
       /\ UNCHANGED <<rGraceSet, rGraceExpired>>
     ELSE IF outboxState = "processing_offline" THEN
       /\ ApplyFailureOrAbort("failed_offline", 0, "none")
       /\ UNCHANGED <<rGraceSet, rGraceExpired>>
     ELSE
       \* renewDurableRunLease(epoch=0, expectedStatus="queued", leaseExpiresAt=null, status="waiting", graceDeadline=...)
       /\ violation' = "none"
       /\ IF rStatus = "queued" /\ rEpoch = 0 THEN
            /\ rStatus' = "waiting"
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rGraceSet' = TRUE
            /\ rGraceExpired' = FALSE
            /\ roomStatus' = IF roomStatus = "queued" THEN "waiting" ELSE roomStatus
            /\ UNCHANGED roomOutcome
          ELSE
            UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                        roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, rHolder, rEpoch, rStaleGrace, rCancelReq, rStarted, rDispatched,
       rReranPending, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted,
       notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch, finPhase,
       finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* Boot adoption of an already-started machine run during grace
\* (rooms.ts:170-216, durable-runs.ts:2629-2704)
AdoptStarted ==
  /\ outboxState = "none"
  /\ rStatus = "none"
  /\ nextConn = 0
  /\ mConn = 0
  /\ ~mRevoked
  /\ mGraceActive' = TRUE
  /\ outboxState' = "done"
  /\ rStatus' = "waiting"
  /\ rHolder' = -1
  /\ rEpoch' = 0
  /\ rLeaseSet' = FALSE
  /\ rLeaseExpired' = FALSE
  /\ rGraceSet' = TRUE
  /\ rGraceExpired' = FALSE
  /\ rStarted' = TRUE
  /\ rDispatched' = FALSE
  /\ rReranPending' = FALSE
  /\ rFullRestarts' = 0
  /\ roomStatus' = "waiting"
  /\ UNCHANGED dispatchCredit  \* Epoch-zero adoption has no durable dispatch record.
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, openPullConn,
       staleHbUsed, rStaleGrace, rCancelReq, roomOutcome, roomHasReranNote, pullPhase,
       pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase,
       hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase,
       sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch,
       connClaimed, fullRestarts
     >>

\* ---------------------------------------------------------------------------
\* 2. Pull-consumer heartbeats & registrations (durable-runs.ts:heartbeatMachine, store.ts:heartbeatMachine)
\* ---------------------------------------------------------------------------

CanCarryOver(prevState) ==
  \/ (rHolder = -1 /\ rStarted /\ prevState \in {"alive", "exited"})
  \/ (\E old \in Conns : old <= nextConn /\ connHasJob[old] = prevState)

CarryOverEpoch(prevState) ==
  IF \E old \in Conns : old <= nextConn /\ connHasJob[old] = prevState
  THEN connJobEpoch[CHOOSE old \in Conns : old <= nextConn /\ connHasJob[old] = prevState]
  ELSE 0

\* Register a new pull-consumer connection c = nextConn + 1 (register = true)
PullRegisterBegin ==
  /\ mMode = "pull"
  /\ rStatus /= "finished"
  /\ ~mRevoked
  /\ nextConn < MaxConn
  /\ (nextConn = 0 \/ rStatus /= "none" \/ outboxState /= "none")
  /\ hbPhase = "none"
  /\ LET c == nextConn + 1
         hadPriorGrace == mGraceActive
     IN
       \E progArg \in {"none", "ready"},
          rep \in {"omit", "alive", "exited"} :
         /\ (rep = "omit" \/ CanCarryOver(rep))
         /\ LET repEp == IF rep = "omit" THEN 0 ELSE CarryOverEpoch(rep)
                nextHbPhase ==
                  IF rStatus \in {"none", "finished"} THEN "none"
                  ELSE IF rep = "alive" THEN "alive"
                  ELSE IF rep = "exited" THEN "exited"
                  ELSE IF rCancelReq THEN "omit_cancel"
                  ELSE IF rGraceSet /\ rGraceExpired THEN "omit_expire"
                  ELSE IF rStarted /\ rHolder /= c /\ rStatus /= "settling" THEN
                    IF rDispatched THEN "omit_drop"
                    ELSE IF ~rGraceSet /\ ~hadPriorGrace THEN "omit_expire_unbounded"
                    ELSE "omit_rerun"
                  ELSE "none"
            IN
              /\ (nextHbPhase = "none" \/ ActiveInflight < MaxInflight)
              /\ nextConn' = c
              /\ mConn' = c
              /\ mProg' = IF progArg = "none" THEN "none" ELSE progArg
              /\ mFresh' = TRUE
              /\ mGraceActive' = TRUE
              /\ openPullConn' = c  \* pullLoop starts immediately once registered
              /\ connHasJob' =
                   IF rep = "omit" THEN connHasJob
                   ELSE [k \in Conns |-> IF k = c THEN rep ELSE "none"]
              /\ connJobEpoch' =
                   IF rep = "omit" THEN connJobEpoch
                   ELSE [connJobEpoch EXCEPT ![c] = repEp]
              /\ hbPhase' = nextHbPhase
              /\ hbConn' = IF nextHbPhase = "none" THEN 0 ELSE c
              /\ hbEpoch' = IF nextHbPhase = "none" THEN 0 ELSE rEpoch
              /\ hbRepEpoch' = IF nextHbPhase \in {"alive", "exited"} THEN repEp ELSE 0
              /\ hbWasWaiting' = (nextHbPhase = "alive" /\ rStatus = "waiting")
              /\ hbSnapCancel' = (nextHbPhase \in {"alive", "exited"} /\ rCancelReq)
              /\ hbSnapStatus' = IF nextHbPhase = "omit_expire" THEN rStatus ELSE "none"
              /\ hbGraceFallback' = (nextHbPhase = "exited")
              /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, mRevoked, staleHbUsed, outboxState, rStatus, rHolder, rEpoch,
       rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted,
       rDispatched, rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase,
       pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase,
       sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connClaimed, dispatchCredit,
       fullRestarts
     >>

\* Non-register heartbeat or program report from an existing pull-consumer connection c
\* (heartbeatMachine with register = false)
\* Rejects any !register heartbeat when connection_id /= c.
PullHeartbeatBegin(c) ==
  /\ mMode = "pull"
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ hbPhase = "none"
  /\ mConn = c
  /\ LET hadPriorGrace == mGraceActive
     IN
       \* The client can omit a dispatched job after the reporting deadline.
       \E progArg \in (IF mProg = "none" THEN {"none", "ready", "not_ready"} ELSE {"none"}),
          rep \in (IF rDispatched THEN {connHasJob[c], "none"} ELSE {connHasJob[c]}) :
         LET repEp == IF rep = "none" THEN 0 ELSE connJobEpoch[c]
             nextHbPhase ==
               IF rStatus \in {"none", "finished"} THEN "none"
               ELSE IF rep = "alive" THEN "alive"
               ELSE IF rep = "exited" THEN "exited"
               ELSE IF rStatus = "leased" /\ rHolder = c /\ rStarted /\ rDispatched THEN
                 "omit_drop"
               ELSE IF progArg /= "none" THEN
                 IF rCancelReq THEN "omit_cancel"
                 ELSE IF rGraceSet /\ rGraceExpired THEN "omit_expire"
                 ELSE IF rStarted /\ rHolder /= c /\ rStatus /= "settling" THEN
                   IF rDispatched THEN "omit_drop"
                   ELSE IF ~rGraceSet /\ ~hadPriorGrace THEN "omit_expire_unbounded"
                   ELSE "omit_rerun"
                 ELSE "none"
               ELSE "none"
         IN
           /\ ( \/ ~mFresh
                \/ progArg /= "none"
                \/ nextHbPhase \in {"omit_drop", "omit_cancel", "omit_expire", "omit_expire_unbounded", "omit_rerun"}
                \/ (nextHbPhase = "alive" /\ (rStatus /= "leased" \/ rHolder /= c \/ rLeaseExpired \/ rCancelReq \/ nextConn < MaxConn))
                \/ (nextHbPhase = "exited" /\ (rStatus /= "settling" \/ rHolder /= c \/ rLeaseExpired \/ rCancelReq \/ nextConn < MaxConn))
              )
           /\ (nextHbPhase = "none" \/ ActiveInflight < MaxInflight)
           /\ mConn' = c
           /\ mProg' = IF progArg /= "none" THEN progArg ELSE mProg
           /\ mFresh' = TRUE
           /\ mGraceActive' = TRUE
           /\ hbPhase' = nextHbPhase
           /\ hbConn' = IF nextHbPhase = "none" THEN 0 ELSE c
           /\ hbEpoch' = IF nextHbPhase = "none" THEN 0 ELSE rEpoch
           /\ hbRepEpoch' = IF nextHbPhase \in {"alive", "exited"} THEN repEp ELSE 0
           /\ hbWasWaiting' = (nextHbPhase = "alive" /\ rStatus = "waiting")
           /\ hbSnapCancel' = (nextHbPhase \in {"alive", "exited"} /\ rCancelReq)
           /\ hbSnapStatus' = IF nextHbPhase = "omit_expire" THEN rStatus ELSE "none"
           /\ hbGraceFallback' =
                (nextHbPhase = "exited" /\ ~(rHolder = c /\ rStatus \in {"leased", "settling"}) /\ hadPriorGrace)
           /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, openPullConn, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote,
       pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* Second half of heartbeatMachine / claimLegacyHeld / reportLegacyPrograms
\* (durable-runs.ts:failMissingDispatch, store.ts:settleDurableRun and renewDurableRunLease)
HeartbeatApply ==
  /\ hbPhase \notin {"none", "alive_append_resumed"}
  /\ LET connOwned == (~mRevoked /\ mConn = hbConn)
         epochMatch == (rEpoch = hbEpoch /\ rStatus /= "finished")
         staleReport == (hbEpoch > 0 /\ hbEpoch /= hbRepEpoch)
     IN
       IF hbPhase \in {"alive", "legacy_alive"} THEN
         IF hbSnapCancel \/ (hbPhase = "alive" /\ staleReport) THEN
           /\ ClearHb
           /\ IF hbSnapCancel THEN
                ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              ELSE
                /\ violation' = "none"
                /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
         ELSE IF connOwned /\ epochMatch THEN
           /\ rStatus' = "leased"
           /\ rHolder' = hbConn
           /\ rLeaseSet' = TRUE
           /\ rLeaseExpired' = FALSE
           /\ rReranPending' = FALSE
           /\ rGraceSet' = FALSE
           /\ rGraceExpired' = FALSE
           /\ rStaleGrace' = FALSE
           /\ connClaimed' = [connClaimed EXCEPT ![hbConn] = TRUE]
           /\ violation' =
                IF hbPhase = "alive" /\ hbRepEpoch > 0 /\ hbRepEpoch < rEpoch
                THEN "zombie_write" ELSE "none"
           /\ IF hbWasWaiting THEN
                /\ hbPhase' = "alive_append_resumed"
                /\ hbConn' = 0 /\ hbEpoch' = 0 /\ hbRepEpoch' = 0 /\ hbWasWaiting' = FALSE
                /\ hbSnapCancel' = FALSE /\ hbSnapStatus' = "none" /\ hbGraceFallback' = FALSE
              ELSE
                ClearHb
           /\ UNCHANGED <<rStarted, rDispatched, roomStatus, roomOutcome, dispatchCredit>>
         ELSE
           /\ ClearHb
           /\ IF hbPhase = "alive" /\ rCancelReq /\ rStatus /= "finished" THEN
                ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              ELSE
                /\ violation' = "none"
                /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase \in {"exited", "legacy_exited"} THEN
         IF hbSnapCancel \/ (hbPhase = "exited" /\ staleReport) THEN
           /\ ClearHb
           /\ IF hbSnapCancel THEN
                ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              ELSE
                /\ violation' = "none"
                /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
         ELSE IF connOwned /\ epochMatch THEN
           /\ ClearHb
           /\ rStatus' = "settling"
           /\ rHolder' = hbConn
           /\ rLeaseSet' = (hbPhase = "exited")
           /\ rLeaseExpired' = FALSE
           /\ rReranPending' = FALSE
           /\ rGraceSet' = (rGraceSet \/ hbGraceFallback \/ hbPhase = "legacy_exited")
           /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
           /\ connClaimed' = [connClaimed EXCEPT ![hbConn] = TRUE]
           /\ violation' =
                IF hbPhase = "exited" /\ hbRepEpoch > 0 /\ hbRepEpoch < rEpoch
                THEN "zombie_write" ELSE "none"
           /\ UNCHANGED <<rStaleGrace, rStarted, rDispatched, roomStatus, roomOutcome, dispatchCredit>>
         ELSE
           /\ ClearHb
           /\ IF hbPhase = "exited" /\ rCancelReq /\ rStatus /= "finished" THEN
                ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              ELSE
                /\ violation' = "none"
                /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase = "omit_drop" THEN
         /\ ClearHb
         /\ ApplyFailureOrAbortWithViol("failed_disconnected", hbEpoch, "omitted",
                                      IF connOwned THEN "none" ELSE "zombie_write")
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                        rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase = "omit_cancel" THEN
         /\ ClearHb
         /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                        rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase = "omit_expire" THEN
         /\ ClearHb
         /\ IF hbSnapStatus = "settling" THEN
              ApplyFailureOrAbort("failed_disconnected", hbEpoch, "settling")
            ELSE IF hbSnapStatus \in {"waiting", "queued"} THEN
              ApplyFailureOrAbort(IF rStarted THEN "failed_disconnected" ELSE "failed_offline", hbEpoch, "grace")
            ELSE
              /\ violation' = "none"
              /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                        rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase = "omit_expire_unbounded" THEN
         /\ ClearHb
         /\ ApplyFailureOrAbort("failed_disconnected", hbEpoch, "none")
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rReranPending, rStarted,
                        rDispatched, connClaimed, dispatchCredit>>
       ELSE
         \* Only an undispatched run can be made available on the replacement connection.
         /\ ClearHb
         /\ violation' = "none"
         /\ IF connOwned /\ epochMatch /\ ~rDispatched THEN
              /\ rStatus' = "waiting"
              /\ rHolder' = hbConn
              /\ rLeaseSet' = FALSE
              /\ rLeaseExpired' = FALSE
              /\ rReranPending' = TRUE
              /\ rGraceSet' = TRUE
              /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
              /\ UNCHANGED dispatchCredit
            ELSE
              UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rReranPending,
                          rGraceSet, rGraceExpired, dispatchCredit>>
         /\ UNCHANGED <<rStaleGrace, rStarted, rDispatched, roomStatus, roomOutcome, connClaimed>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq, rFullRestarts, roomHasReranNote,
       pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, fullRestarts
     >>

\* Guarded room.append((state) => ...) after renewDurableRunLease
\* (durable-runs.ts:3013-3035, 3888-3910): skips append if run already finished
HeartbeatAppendResumed ==
  /\ hbPhase = "alive_append_resumed"
  /\ ClearHb
  /\ IF roomStatus = "finished" THEN
       /\ violation' = "none"
       /\ UNCHANGED roomStatus
     ELSE
       /\ roomStatus' = "running"
       /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted,
       rDispatched, rReranPending, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn,
       pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, discPhase, discConn,
       discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

\* ---------------------------------------------------------------------------
\* 3. Legacy SSE protocol actions (durable-runs.ts:3686-4059)
\* ---------------------------------------------------------------------------

LegacyConnect ==
  /\ mMode = "legacy"
  /\ rStatus /= "finished"
  /\ ~mRevoked
  /\ nextConn < MaxConn
  /\ (nextConn = 0 \/ rStatus /= "none" \/ outboxState /= "none")
  /\ LET c == nextConn + 1
     IN /\ nextConn' = c
        /\ mConn' = c
        /\ mProg' = "none"
        /\ mFresh' = TRUE
        /\ mGraceActive' = TRUE
        /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, mRevoked, openPullConn, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote,
       pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

LegacyClaimBegin(c) ==
  /\ mMode = "legacy"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ mProg = "none"
  /\ hbPhase = "none"
  /\ rStatus \in {"queued", "leased", "waiting", "settling"}
  /\ ~rCancelReq
  /\ ActiveInflight < MaxInflight
  /\ \E rep \in {"alive", "exited"} :
       /\ (connHasJob[c] = rep \/ CanCarryOver(rep))
       /\ LET repEp == IF connHasJob[c] = rep THEN connJobEpoch[c] ELSE CarryOverEpoch(rep)
          IN /\ mFresh' = TRUE
             /\ mGraceActive' = TRUE
             /\ connHasJob' = [k \in Conns |-> IF k = c THEN rep ELSE "none"]
             /\ connJobEpoch' = [connJobEpoch EXCEPT ![c] = repEp]
             /\ hbPhase' = IF rep = "alive" THEN "legacy_alive" ELSE "legacy_exited"
             /\ hbConn' = c
             /\ hbEpoch' = rEpoch
             /\ hbRepEpoch' = 0
             /\ hbWasWaiting' = (rep = "alive" /\ rStatus = "waiting")
             /\ hbSnapCancel' = FALSE
             /\ hbSnapStatus' = "none"
             /\ hbGraceFallback' = FALSE
             /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, openPullConn, staleHbUsed,
       outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired, rGraceSet,
       rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch,
       pullWasStarted, notePhase, noteConn, noteEpoch, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connClaimed, dispatchCredit, fullRestarts
     >>

LegacyReportProgramsBegin(c) ==
  /\ mMode = "legacy"
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ mProg = "none"
  /\ hbPhase = "none"
  /\ \E progArg \in {"ready", "not_ready"} :
       LET nextHbPhase ==
             IF rStatus \in {"none", "finished"} THEN "none"
             ELSE IF rCancelReq THEN "omit_cancel"
             ELSE IF rHolder /= c /\ rGraceSet /\ rGraceExpired THEN "omit_expire"
             ELSE IF rStarted /\ rHolder /= c /\ rStatus /= "settling" THEN
               IF rDispatched THEN "omit_drop"
               ELSE "omit_rerun"
             ELSE "none"
       IN /\ (nextHbPhase = "none" \/ ActiveInflight < MaxInflight)
          /\ mProg' = progArg
          /\ mFresh' = TRUE
          /\ mGraceActive' = TRUE
          /\ hbPhase' = nextHbPhase
          /\ hbConn' = IF nextHbPhase = "none" THEN 0 ELSE c
          /\ hbEpoch' = IF nextHbPhase = "none" THEN 0 ELSE rEpoch
          /\ hbRepEpoch' = 0
          /\ hbWasWaiting' = FALSE
          /\ hbSnapCancel' = FALSE
          /\ hbSnapStatus' = IF nextHbPhase = "omit_expire" THEN rStatus ELSE "none"
          /\ hbGraceFallback' = FALSE
          /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, openPullConn, staleHbUsed,
       outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired, rGraceSet,
       rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch,
       pullWasStarted, notePhase, noteConn, noteEpoch, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

LegacyTouch(c) ==
  /\ mMode = "legacy"
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ (~mFresh \/ (rStatus = "leased" /\ rHolder = c /\ rLeaseExpired))
  /\ mFresh' = TRUE
  /\ mGraceActive' = TRUE
  /\ violation' = "none"
  /\ IF rStatus = "leased" /\ rHolder = c THEN
       /\ rLeaseSet' = TRUE
       /\ rLeaseExpired' = FALSE
     ELSE
       UNCHANGED <<rLeaseSet, rLeaseExpired>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, openPullConn,
       staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rGraceSet, rGraceExpired,
       rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending, roomStatus,
       roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted,
       notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn,
       discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

\* ---------------------------------------------------------------------------
\* 4. Pull & dispatch pipeline (durable-runs.ts:1697-2206, 2510-2546, 3221-3536)
\* ---------------------------------------------------------------------------

\* Pull consumer stops keeping an open long-poll (e.g. between polls while TTL elapses)
ClosePull(c) ==
  /\ mMode = "pull"
  /\ rStatus = "leased"
  /\ rLeaseExpired
  /\ openPullConn = c
  /\ openPullConn' = 0
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired,
       rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched,
       rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn,
       pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* claimReadyMachineJobsOnce -> store.claimMachineRuns (durable-runs.ts:1906-2206, store.ts:407-521)
PullClaim(c) ==
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ mProg \in {"ready", "not_ready"}
  /\ pullPhase = "none"
  /\ rStatus \in {"queued", "leased", "waiting", "settling"}
  /\ IF rCancelReq THEN
       /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
       /\ UNCHANGED <<mFresh, mGraceActive, rHolder, rEpoch, rDispatched, pullPhase,
                      pullConn, pullEpoch, pullWasStarted>>
     ELSE IF mProg = "not_ready" /\ (rStatus = "queued" \/ (rStatus = "waiting" /\ (rReranPending \/ ~rStarted))) THEN
       /\ ApplyFailureOrAbort("failed_not_ready", rEpoch, "none")
       /\ UNCHANGED <<mFresh, mGraceActive, rHolder, rEpoch, rDispatched, pullPhase,
                      pullConn, pullEpoch, pullWasStarted>>
     ELSE
       /\ mProg = "ready"
       /\ ~rCancelReq
       /\ ~rDispatched
       /\ (rStatus = "queued" \/ (rStatus = "waiting" /\ (rReranPending \/ ~rStarted)))
       /\ (~rGraceSet \/ ~rGraceExpired)
       /\ rEpoch < MaxEpoch
       /\ ActiveInflight < MaxInflight
       /\ mFresh' = TRUE
       /\ mGraceActive' = TRUE
       /\ rStatus' = "leased"
       /\ rHolder' = c
       /\ rEpoch' = rEpoch + 1
       /\ rLeaseSet' = TRUE
       /\ rLeaseExpired' = FALSE
       /\ rDispatched' = FALSE
       /\ pullPhase' = "claimed"
       /\ pullConn' = c
       /\ pullEpoch' = rEpoch + 1
       /\ pullWasStarted' = rStarted
       /\ violation' = "none"
       /\ UNCHANGED <<roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, openPullConn,
       staleHbUsed, outboxState, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq,
       rStarted, rReranPending, rFullRestarts, roomHasReranNote, notePhase, noteConn, noteEpoch,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* handleClaimedMachineRun -> buildMachineJobForRun -> updateDurableRunStart
\* (durable-runs.ts:1697-1905, store.ts:522-578, full-restart.ts:13-36)
PullBuildStart ==
  /\ pullPhase = "claimed"
  /\ LET startOk ==
           /\ rStatus = "leased"
           /\ rEpoch = pullEpoch
           /\ rHolder = pullConn
           /\ ~rCancelReq
           /\ ~mRevoked
           /\ mConn = pullConn
     IN
       IF roomStatus = "finished" THEN
         /\ ApplySettle(roomOutcome, pullEpoch, "none", FALSE, FALSE, "none")
         /\ pullPhase' = "none"
         /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStaleGrace, rStarted,
                        rDispatched, rReranPending>>
       ELSE IF startOk THEN
         /\ rStarted' = TRUE
         /\ rReranPending' = FALSE
         /\ IF ~pullWasStarted THEN
              \* preserveGrace = false (store.ts:522-578)
              /\ rGraceSet' = FALSE
              /\ rGraceExpired' = FALSE
              /\ rStaleGrace' = FALSE
              /\ roomStatus' = "running"
              /\ pullPhase' = "started"
              /\ violation' = "none"
            ELSE
              \* rerunning = TRUE -> preserveGrace = TRUE until dispatch (durable-runs.ts:1778)
              /\ UNCHANGED <<rGraceSet, rGraceExpired, rStaleGrace, roomStatus>>
              /\ IF rFullRestarts > 0 \/ roomHasReranNote THEN
                   \* repeated full restart -> return "restarted" (durable-runs.ts:1801-1807)
                   /\ pullPhase' = "restarted_stop"
                   /\ violation' = "none"
                 ELSE
                   /\ pullPhase' = "started"
                   /\ violation' = "none"
         /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rDispatched, roomOutcome,
                        pullConn, pullEpoch, pullWasStarted>>
       ELSE
         \* Fenced fallback (durable-runs.ts:1857-1896)
         /\ pullPhase' = "none"
         /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
         /\ IF rCancelReq THEN
              /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending>>
            ELSE IF rStatus = "leased" /\ rHolder = pullConn /\ rEpoch = pullEpoch /\ ~rDispatched THEN
              /\ violation' = "none"
              /\ IF ~pullWasStarted THEN
                   /\ rStatus' = "queued"
                   /\ rHolder' = 0
                   /\ rLeaseSet' = FALSE
                   /\ rLeaseExpired' = FALSE
                   /\ rStarted' = FALSE
                   /\ rDispatched' = FALSE
                   /\ UNCHANGED <<rGraceSet, rGraceExpired, rReranPending, roomStatus, roomOutcome>>
                 ELSE
                   /\ rStatus' = "waiting"
                   /\ rLeaseSet' = FALSE
                   /\ rLeaseExpired' = FALSE
                   /\ rReranPending' = TRUE
                   /\ rGraceSet' = TRUE
                   /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
                   /\ UNCHANGED <<rHolder, rStarted, rDispatched, roomStatus, roomOutcome>>
            ELSE
              /\ violation' = "none"
              /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet,
                             rGraceExpired, rStarted, rDispatched, rReranPending,
                             roomStatus, roomOutcome>>
         /\ UNCHANGED rStaleGrace
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq, rFullRestarts,
       roomHasReranNote, notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* Second step of handleClaimedMachineRun when buildMachineJobForRun returns "restarted"
\* (durable-runs.ts:1828-1830, full-restart.ts:24-36)
PullStopRepeatedRestart ==
  /\ pullPhase = "restarted_stop"
  /\ pullPhase' = "none"
  /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
  /\ ApplyFailureOrAbort("failed_disconnected", pullEpoch, "none")
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet, rGraceExpired,
       rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending, rFullRestarts,
       roomHasReranNote, notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase,
       sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch,
       connClaimed, dispatchCredit, fullRestarts
     >>

\* dispatchMachineJobs -> store.markMachineRunsDispatched (both pull and legacy SSE)
\* Atomically clears grace_since/grace_deadline and increments full_restarts (guarding full_restarts = 0).
\* (full-restart.ts:244-294, store.ts:579-630)
PullDispatch ==
  /\ pullPhase = "started"
  /\ LET dispatchOk ==
           /\ rStatus = "leased"
           /\ rEpoch = pullEpoch
           /\ rHolder = pullConn
           /\ ~rCancelReq
           /\ (~pullWasStarted \/ rFullRestarts = 0)
           /\ ~mRevoked
           /\ mConn = pullConn
     IN
       /\ pullPhase' = "none"
       /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
       /\ IF dispatchOk THEN
            /\ rDispatched' = IF pullWasStarted THEN FALSE ELSE TRUE
            /\ rLeaseSet' = TRUE
            /\ rLeaseExpired' = FALSE
            /\ rGraceSet' = FALSE
            /\ rGraceExpired' = FALSE
            /\ rStaleGrace' = FALSE
            /\ rFullRestarts' =
                 IF pullWasStarted THEN (IF rFullRestarts < MaxEpoch THEN rFullRestarts + 1 ELSE MaxEpoch)
                 ELSE rFullRestarts
            /\ IF pullWasStarted THEN
                 IF notePhase = "none" THEN
                   /\ notePhase' = IF mMode = "pull" THEN "pull" ELSE "legacy"
                   /\ noteConn' = pullConn
                   /\ noteEpoch' = pullEpoch
                   /\ violation' = "none"
                   /\ UNCHANGED <<roomHasReranNote, roomStatus, connHasJob, connJobEpoch, dispatchCredit, fullRestarts>>
                 ELSE
                   /\ violation' = "repeated_full_restart"
                   /\ UNCHANGED <<notePhase, noteConn, noteEpoch, roomHasReranNote, roomStatus,
                                  connHasJob, connJobEpoch, dispatchCredit, fullRestarts>>
               ELSE
                 /\ connHasJob' = [connHasJob EXCEPT ![pullConn] = "alive"]
                 /\ connJobEpoch' = [connJobEpoch EXCEPT ![pullConn] = pullEpoch]
                 /\ dispatchCredit' = IF dispatchCredit > -1 THEN dispatchCredit - 1 ELSE -1
                 /\ violation' =
                      IF connClaimed[pullConn] THEN "claimed_resent"
                      ELSE IF dispatchCredit <= 0 THEN "dup_dispatch"
                      ELSE IF rCancelReq THEN "dispatched_cancelled"
                      ELSE IF mRevoked THEN "dispatched_stopped"
                      ELSE "none"
                 /\ UNCHANGED <<roomHasReranNote, roomStatus, notePhase, noteConn, noteEpoch, fullRestarts>>
            /\ UNCHANGED <<rStatus, rHolder, rStarted, rReranPending, roomOutcome>>
          ELSE
            \* Fenced at markMachineRunsDispatched (full-restart.ts:269-293)
            /\ IF pullWasStarted /\ rStatus = "leased" /\ rHolder = pullConn /\ rEpoch = pullEpoch /\ rFullRestarts > 0 /\ ~rCancelReq THEN
                 /\ ApplyFailureOrAbort("failed_disconnected", pullEpoch, "none")
                 /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending>>
               ELSE IF rCancelReq THEN
                 /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
                 /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending>>
               ELSE IF rHolder = pullConn /\ rEpoch = pullEpoch /\
                       (rStatus = "leased" \/ (rStatus = "waiting" /\ ~rReranPending /\ ~rDispatched)) THEN
                 /\ violation' = "none"
                 /\ IF rStatus = "leased" /\ ~rStarted THEN
                      /\ rStatus' = "queued"
                      /\ rHolder' = 0
                      /\ rLeaseSet' = FALSE
                      /\ rLeaseExpired' = FALSE
                      /\ rStarted' = FALSE
                      /\ rDispatched' = FALSE
                      /\ UNCHANGED <<rGraceSet, rGraceExpired, rReranPending, roomStatus, roomOutcome>>
                    ELSE IF rStarted THEN
                      /\ rStatus' = "waiting"
                      /\ rLeaseSet' = FALSE
                      /\ rLeaseExpired' = FALSE
                      /\ rReranPending' = TRUE
                      /\ rDispatched' = FALSE
                      /\ rGraceSet' = TRUE
                      /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
                      /\ UNCHANGED <<rHolder, rStarted, roomStatus, roomOutcome>>
                    ELSE
                      UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet,
                                  rGraceExpired, rStarted, rDispatched, rReranPending,
                                  roomStatus, roomOutcome>>
               ELSE
                 /\ violation' = "none"
                 /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet,
                                rGraceExpired, rStarted, rDispatched, rReranPending,
                                roomStatus, roomOutcome>>
            /\ UNCHANGED <<rStaleGrace, rFullRestarts, roomHasReranNote, notePhase, noteConn, noteEpoch,
                           connHasJob, connJobEpoch, dispatchCredit, fullRestarts>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connClaimed
     >>

\* Pull HTTP request aborts after buildMachineJobForRun but before markMachineRunsDispatched:
\* dispatchMachineJobs releases undelivered jobs via releaseUndeliveredMachineJob
\* (full-restart.ts:68-129, 245-248)
PullAbortBeforeDispatch ==
  /\ mMode = "pull"
  /\ pullPhase = "started"
  /\ pullPhase' = "none"
  /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
  /\ IF rStatus = "finished" THEN
       /\ violation' = "none"
       /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                      rStarted, rDispatched, rReranPending, roomStatus, roomOutcome>>
     ELSE IF rCancelReq THEN
       /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
       /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending>>
     ELSE IF rHolder = pullConn /\ rEpoch = pullEpoch /\
             (rStatus = "leased" \/ (rStatus = "waiting" /\ ~rReranPending /\ ~rDispatched)) THEN
       /\ violation' = "none"
       /\ IF rStatus = "leased" /\ ~rStarted THEN
            /\ rStatus' = "queued"
            /\ rHolder' = 0
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rStarted' = FALSE
            /\ rDispatched' = FALSE
            /\ UNCHANGED <<rGraceSet, rGraceExpired, rReranPending, roomStatus, roomOutcome>>
          ELSE IF rStarted THEN
            /\ rStatus' = "waiting"
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rReranPending' = TRUE
            /\ rDispatched' = FALSE
            /\ rGraceSet' = TRUE
            /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
            /\ UNCHANGED <<rHolder, rStarted, roomStatus, roomOutcome>>
          ELSE
            UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                        rStarted, rDispatched, rReranPending, roomStatus, roomOutcome>>
     ELSE
       /\ violation' = "none"
       /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                      rStarted, rDispatched, rReranPending, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rStaleGrace, rCancelReq, rFullRestarts,
       roomHasReranNote, notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* Pull HTTP request aborts after markMachineRunsDispatched and before noteDispatchedRestart commits:
\* dispatchMachineJobs releases the run with undoRestart=true (restoring full_restarts=0 and grace)
\* without appending run.resumed(reran: true) (full-restart.ts:295-305, 317-335).
PullAbortAfterDispatch ==
  /\ mMode = "pull"
  /\ notePhase = "pull"
  /\ notePhase' = "none"
  /\ noteConn' = 0 /\ noteEpoch' = 0
  /\ IF rStatus = "finished" THEN
       /\ violation' = "none"
       /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                      rDispatched, rReranPending, rFullRestarts, roomStatus, roomOutcome>>
     ELSE IF rCancelReq THEN
       /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
       /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rDispatched, rReranPending, rFullRestarts>>
     ELSE IF rHolder = noteConn /\ rEpoch = noteEpoch /\
             (rStatus = "leased" \/ (rStatus = "waiting" /\ ~rReranPending)) THEN
       /\ violation' = "none"
       /\ rStatus' = "waiting"
       /\ rLeaseSet' = FALSE
       /\ rLeaseExpired' = FALSE
       /\ rReranPending' = TRUE
       /\ rDispatched' = FALSE
       /\ rFullRestarts' = 0
       /\ rGraceSet' = TRUE
       /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
       /\ UNCHANGED <<rHolder, roomStatus, roomOutcome>>
     ELSE
       /\ violation' = "none"
       /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                      rDispatched, rReranPending, rFullRestarts, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rStaleGrace, rCancelReq, rStarted,
       roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* noteDispatchedRestart runs inside room.transaction, verifying room not finished,
\* durable run still leased/uncancelled on (noteConn, noteEpoch), and machine still live/unstopped
\* on noteConn before appending [run.recovering, run.resumed(reran: true)] and delivering the job
\* (full-restart.ts:190-242, 306-336).
PullNoteRestart ==
  /\ notePhase \in {"pull", "legacy"}
  /\ LET noteOk ==
           /\ roomStatus /= "finished"
           /\ rStatus = "leased"
           /\ rEpoch = noteEpoch
           /\ rHolder = noteConn
           /\ ~rCancelReq
           /\ ~mRevoked
           /\ mConn = noteConn
     IN
       /\ notePhase' = "none"
       /\ noteConn' = 0 /\ noteEpoch' = 0
       /\ IF noteOk THEN
            /\ rDispatched' = TRUE
            /\ rLeaseSet' = TRUE
            /\ rLeaseExpired' = FALSE
            /\ roomHasReranNote' = TRUE
            /\ roomStatus' = "running"
            /\ connHasJob' = [connHasJob EXCEPT ![noteConn] = "alive"]
            /\ connJobEpoch' = [connJobEpoch EXCEPT ![noteConn] = noteEpoch]
            /\ dispatchCredit' = IF dispatchCredit > -1 THEN dispatchCredit - 1 ELSE -1
            /\ fullRestarts' = IF fullRestarts < MaxEpoch THEN fullRestarts + 1 ELSE MaxEpoch
            /\ violation' =
                 IF roomStatus = "finished" THEN "post_finish_event"
                 ELSE IF connClaimed[noteConn] THEN "claimed_resent"
                 ELSE IF dispatchCredit <= 0 THEN "dup_dispatch"
                 ELSE IF fullRestarts >= 1 THEN "repeated_full_restart"
                 ELSE IF rCancelReq THEN "dispatched_cancelled"
                 ELSE IF mRevoked THEN "dispatched_stopped"
                 ELSE "none"
            /\ UNCHANGED <<rStatus, rHolder, rGraceSet, rGraceExpired,
                           rReranPending, rFullRestarts, roomOutcome>>
          ELSE IF roomStatus = "finished" \/ rStatus = "finished" THEN
            /\ violation' = "none"
            /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                           rDispatched, rReranPending, rFullRestarts, roomStatus, roomOutcome,
                           roomHasReranNote, connHasJob, connJobEpoch, dispatchCredit, fullRestarts>>
          ELSE
            \* Fenced or cancelled before note committed -> releaseUndeliveredMachineJob(undoRestart=true)
            /\ UNCHANGED <<roomHasReranNote, connHasJob, connJobEpoch, dispatchCredit, fullRestarts>>
            /\ IF rCancelReq THEN
                 /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
                 /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rDispatched, rReranPending, rFullRestarts>>
               ELSE IF rHolder = noteConn /\ rEpoch = noteEpoch /\
                       (rStatus = "leased" \/ (rStatus = "waiting" /\ ~rReranPending)) THEN
                 /\ violation' = "none"
                 /\ rStatus' = "waiting"
                 /\ rLeaseSet' = FALSE
                 /\ rLeaseExpired' = FALSE
                 /\ rReranPending' = TRUE
                 /\ rDispatched' = FALSE
                 /\ rFullRestarts' = 0
                 /\ rGraceSet' = TRUE
                 /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
                 /\ UNCHANGED <<rHolder, roomStatus, roomOutcome>>
               ELSE
                 /\ violation' = "none"
                 /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                                rDispatched, rReranPending, rFullRestarts, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rStaleGrace, rCancelReq, rStarted,
       pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn,
       discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connClaimed
     >>

\* ---------------------------------------------------------------------------
\* 5. Disconnect & detach (durable-runs.ts:3287-3356, 3715-3786, store.ts:944-976)
\* ---------------------------------------------------------------------------

DisconnectBegin(c) ==
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ discPhase = "none"
  /\ LET nextDiscPhase ==
           IF rHolder = c /\ rStatus = "leased" THEN "move_waiting"
           ELSE IF rHolder = c /\ rStatus = "settling" /\ ~rGraceSet THEN "set_settling_grace"
           ELSE "none"
     IN
       /\ (nextDiscPhase = "none" \/ ActiveInflight < MaxInflight)
       /\ mConn' = 0
       /\ mProg' = "none"
       /\ openPullConn' = IF openPullConn = c THEN 0 ELSE openPullConn
       /\ mGraceActive' = TRUE
       /\ discPhase' = nextDiscPhase
       /\ discConn' = IF nextDiscPhase = "none" THEN 0 ELSE c
       /\ discEpoch' = IF nextDiscPhase = "none" THEN 0 ELSE rEpoch
       /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mFresh, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote,
       pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

\* Second step of disconnectOnClientAbort / connectLegacyStream detach
\* (durable-runs.ts:3287-3356, 3715-3786)
\* Both renewDurableRunLease calls pass expectedLeaseHolder = discConn, and room.append runs only if moved.
DisconnectApply ==
  /\ discPhase /= "none"
  /\ discPhase' = "none"
  /\ discConn' = 0 /\ discEpoch' = 0
  /\ IF discPhase = "move_waiting" THEN
       IF rStatus /= "finished" /\ rEpoch = discEpoch /\ rHolder = discConn THEN
         /\ violation' = "none"
         /\ rStatus' = "waiting"
         /\ rLeaseSet' = FALSE
         /\ rLeaseExpired' = FALSE
         /\ rGraceSet' = TRUE
         /\ rGraceExpired' = (IF mMode = "pull" /\ rGraceSet THEN rGraceExpired ELSE FALSE)
         /\ rStaleGrace' = (IF mMode = "pull" THEN rStaleGrace ELSE FALSE)
         /\ roomStatus' = IF roomStatus \notin {"waiting", "finished"} THEN "waiting" ELSE roomStatus
         /\ UNCHANGED roomOutcome
       ELSE
         /\ violation' = "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                        rStaleGrace, roomStatus, roomOutcome>>
     ELSE
       IF rStatus /= "finished" /\ rEpoch = discEpoch /\ rHolder = discConn THEN
         /\ violation' = "none"
         /\ rStatus' = "settling"
         /\ rLeaseSet' = FALSE
         /\ rLeaseExpired' = FALSE
         /\ rGraceSet' = TRUE
         /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
         /\ UNCHANGED <<rStaleGrace, roomStatus, roomOutcome>>
       ELSE
         /\ violation' = "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                        rStaleGrace, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rCancelReq, rStarted,
       rDispatched, rReranPending, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch,
       pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, finPhase,
       finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* ---------------------------------------------------------------------------
\* 6. Machine execution, steps, and result settlement (durable-runs.ts:3537-3651)
\* ---------------------------------------------------------------------------

JobExitsOnMachine(c) ==
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ connHasJob[c] = "alive"
  /\ connHasJob' = [connHasJob EXCEPT ![c] = "exited"]
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted,
       rDispatched, rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase,
       pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase,
       hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* recordMachineSteps (durable-runs.ts:3537-3589, store.ts:735-781)
RecordSteps(c) ==
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ connHasJob[c] = "alive"
  /\ LET ep == connJobEpoch[c]
         legacyBlocked ==
           (mMode = "legacy") /\
           (mConn /= 0 /\ mConn /= rHolder /\ mProg /= "none")
         accepted ==
           /\ rStatus \in {"queued", "leased", "waiting", "settling"}
           /\ ~rCancelReq
           /\ ~rReranPending
           /\ ~legacyBlocked
           /\ (mMode = "legacy" \/ rEpoch = 0 \/ rEpoch = ep)
     IN
       /\ accepted
       /\ ( (rStatus = "leased" /\ rLeaseExpired)
            \/ (mMode = "pull" /\ ep > 0 /\ ep < rEpoch)
            \/ (mMode = "legacy" /\ rReranPending) )
       /\ violation' =
            IF (mMode = "pull" /\ ep > 0 /\ ep < rEpoch)
               \/ (mMode = "legacy" /\ rReranPending)
            THEN "zombie_write" ELSE "none"
       /\ IF rStatus = "leased" THEN
            /\ rLeaseSet' = TRUE
            /\ rLeaseExpired' = FALSE
          ELSE
            UNCHANGED <<rLeaseSet, rLeaseExpired>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch,
       pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase,
       sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch,
       connClaimed, dispatchCredit, fullRestarts
     >>

\* First half of finishMachineRun (durable-runs.ts:3590-3631)
FinishBegin(c) ==
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ connHasJob[c] = "exited"
  /\ finPhase = "none"
  /\ LET ep == connJobEpoch[c]
         legacyBlocked ==
           (mMode = "legacy") /\
           (mConn /= 0 /\ mConn /= rHolder /\ mProg /= "none")
         liveEligible ==
           /\ rStatus \in {"leased", "waiting", "settling"}
           /\ ~rCancelReq
           /\ ~rReranPending
           /\ (mMode = "legacy" \/ rEpoch = 0 \/ rEpoch = ep)
           /\ (mMode = "pull" \/ mConn = 0 \/ mConn = c)
     IN
       IF rStatus \in {"none", "finished"} \/ rReranPending THEN
         /\ violation' = IF liveEligible THEN "result_dropped" ELSE "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome,
                        finPhase, finConn, finEpoch, finOrigEpoch>>
       ELSE IF rCancelReq THEN
         /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
         /\ UNCHANGED <<finPhase, finConn, finEpoch, finOrigEpoch>>
       ELSE IF legacyBlocked THEN
         /\ violation' = IF liveEligible THEN "result_dropped" ELSE "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome,
                        finPhase, finConn, finEpoch, finOrigEpoch>>
       ELSE
         /\ ActiveInflight < MaxInflight
         /\ finPhase' = "settling"
         /\ finConn' = c
         /\ finEpoch' = IF mMode = "pull" THEN ep ELSE rEpoch
         /\ finOrigEpoch' = rEpoch
         /\ violation' = "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase,
       noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* Second half of finishMachineRun (durable-runs.ts:3632-3651)
FinishApply ==
  /\ finPhase = "settling"
  /\ LET accepted == SettleEligible(finEpoch, "none", TRUE, TRUE)
         liveEligible ==
           /\ rStatus \in {"leased", "waiting", "settling"}
           /\ ~rCancelReq
           /\ ~rReranPending
           /\ ~mRevoked
           /\ (finEpoch = -1 \/ rEpoch = 0 \/ rEpoch = finEpoch)
           /\ (mMode = "pull" \/ mConn = 0 \/ mConn = finConn)
         isZombie ==
           (mMode = "pull" /\ finEpoch > 0 /\ finEpoch < rEpoch)
           \/ (mMode = "legacy" /\ (rEpoch > finOrigEpoch \/ rReranPending))
     IN
       /\ finPhase' = "none"
       /\ finConn' = 0 /\ finEpoch' = 0 /\ finOrigEpoch' = 0
       /\ IF accepted THEN
            /\ ApplySettle("replied", finEpoch, "none", TRUE, TRUE,
                           IF isZombie THEN "zombie_write" ELSE "none")
            /\ connHasJob' = [connHasJob EXCEPT ![finConn] = "none"]
          ELSE
            /\ IF rCancelReq THEN
                 ApplySettle("cancelled", -1, "none", FALSE, FALSE,
                             IF liveEligible THEN "result_dropped" ELSE "none")
               ELSE
                 /\ violation' = IF liveEligible THEN "result_dropped" ELSE "none"
                 /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
            /\ UNCHANGED connHasJob
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase,
       noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connJobEpoch,
       connClaimed, dispatchCredit, fullRestarts
     >>

\* ---------------------------------------------------------------------------
\* 7. Time ticks & control sweeper reconcileOnce (durable-runs.ts:2209-2508)
\* ---------------------------------------------------------------------------

TickLeaseTtl ==
  /\ rStatus /= "finished"
  /\ (mFresh \/ (rStatus \in {"leased", "settling"} /\ rLeaseSet /\ ~rLeaseExpired))
  /\ mFresh' = FALSE
  /\ rLeaseExpired' =
       IF rStatus \in {"leased", "settling"} /\ rLeaseSet THEN TRUE ELSE rLeaseExpired
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rGraceSet, rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched,
       rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn,
       pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

\* A preserved or inherited run grace_deadline (from an earlier disconnect T0)
\* can elapse before the replacement connection's newer lease TTL / heartbeat (T1 > T0).
TickRunGrace ==
  /\ rStatus \in {"leased", "settling"}
  /\ rGraceSet
  /\ ~rGraceExpired
  /\ rGraceExpired' = TRUE
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rStaleGrace, rCancelReq, rStarted, rDispatched,
       rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn,
       pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPhase, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit, fullRestarts
     >>

TickGrace ==
  /\ rStatus /= "finished"
  /\ (mFresh \/ mGraceActive \/ (rGraceSet /\ ~rGraceExpired)
      \/ (rStatus \in {"leased", "settling"} /\ rLeaseSet /\ ~rLeaseExpired))
  /\ mFresh' = FALSE
  /\ mGraceActive' = FALSE
  /\ rLeaseExpired' =
       IF rStatus \in {"leased", "settling"} /\ rLeaseSet THEN TRUE ELSE rLeaseExpired
  /\ rGraceExpired' = IF rGraceSet THEN TRUE ELSE rGraceExpired
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, openPullConn,
       staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rGraceSet,
       rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending, roomStatus,
       roomOutcome, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted,
       notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn,
       discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

\* Snapshot & decision phase of reconcileOnce (durable-runs.ts:2217-2492)
ReconcileBegin ==
  /\ sweepPhase = "none"
  /\ ActiveInflight < MaxInflight
  /\ rStatus \in {"queued", "leased", "waiting", "settling"}
  /\ violation' = "none"
  /\ \/ /\ rStatus = "leased"
        /\ rLeaseSet /\ rLeaseExpired
        /\ sweepOrigHolder' = rHolder
        /\ IF rCancelReq THEN
             /\ sweepPhase' = "abort_cancel"
             /\ sweepEpoch' = rEpoch
             /\ sweepHolder' = 0
             /\ UNCHANGED <<mConn, mProg, mGraceActive, openPullConn>>
           ELSE IF mRevoked THEN
             /\ sweepPhase' = "lease_revoked"
             /\ sweepEpoch' = rEpoch
             /\ sweepHolder' = 0
             /\ UNCHANGED <<mConn, mProg, mGraceActive, openPullConn>>
           ELSE IF mConn /= 0 /\ mConn = rHolder /\
                   ((mMode = "pull" /\ openPullConn = mConn) \/ (mMode = "legacy" /\ mFresh)) THEN
             /\ sweepPhase' = "lease_renew"
             /\ sweepEpoch' = rEpoch
             /\ sweepHolder' = 0
             /\ UNCHANGED <<mConn, mProg, mGraceActive, openPullConn>>
           ELSE
             LET staleDisconnect == (mConn /= 0 /\ ~mFresh)
                 nextMConn == IF staleDisconnect THEN 0 ELSE mConn
                 nextMProg == IF staleDisconnect THEN "none" ELSE mProg
                 undeliveredPull == (mMode = "pull" /\ rEpoch > 0 /\ ~rDispatched)
             IN
               /\ mConn' = nextMConn
               /\ mProg' = nextMProg
               /\ mGraceActive' = mGraceActive
               /\ openPullConn' = IF staleDisconnect THEN 0 ELSE openPullConn
               /\ IF ~mGraceActive THEN
                    /\ sweepPhase' = "lease_fail"
                    /\ sweepEpoch' = rEpoch
                    /\ sweepHolder' = 0
                  ELSE IF undeliveredPull THEN
                    /\ sweepPhase' = "lease_wait_undelivered"
                    /\ sweepEpoch' = rEpoch
                    /\ sweepHolder' = 0
                  ELSE
                    /\ sweepPhase' = "lease_wait"
                    /\ sweepEpoch' = rEpoch
                    /\ sweepHolder' = 0
     \/ /\ rStatus \in {"waiting", "queued"}
        /\ rGraceSet /\ rGraceExpired
        /\ sweepPhase' = IF rCancelReq THEN "abort_cancel" ELSE "grace_fail"
        /\ sweepEpoch' = rEpoch
        /\ sweepHolder' = 0
        /\ sweepOrigHolder' = 0
        /\ UNCHANGED <<mConn, mProg, mGraceActive, openPullConn>>
     \/ /\ rStatus = "queued"
        /\ ~rGraceSet
        /\ (rCancelReq \/ mRevoked \/ ~IsOnline)
        /\ sweepPhase' =
             IF rCancelReq THEN "abort_cancel"
             ELSE IF mRevoked THEN "queued_revoked"
             ELSE IF GraceOpen THEN "queued_wait"
             ELSE "queued_fail"
        /\ sweepEpoch' = rEpoch
        /\ sweepHolder' = 0
        /\ sweepOrigHolder' = 0
        /\ UNCHANGED <<mConn, mProg, mGraceActive, openPullConn>>
     \/ /\ rStatus = "settling"
        /\ (rCancelReq \/ (rGraceSet /\ rGraceExpired) \/ (~rGraceSet /\ rLeaseSet /\ rLeaseExpired))
        /\ sweepPhase' =
             IF rCancelReq THEN "abort_cancel"
             ELSE IF rGraceSet /\ rGraceExpired THEN "settling_fail"
             ELSE IF GraceOpen THEN "settling_arm_grace"
             ELSE "settling_fail"
        /\ sweepEpoch' = rEpoch
        /\ sweepHolder' = 0
        /\ sweepOrigHolder' = 0
        /\ UNCHANGED <<mConn, mProg, mGraceActive, openPullConn>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mFresh, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, rFullRestarts, roomHasReranNote,
       pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase, noteConn, noteEpoch,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPhase, connHasJob, connJobEpoch, connClaimed, dispatchCredit,
       fullRestarts
     >>

\* Commit phase of reconcileOnce (durable-runs.ts:2220-2492)
ReconcileApply ==
  /\ sweepPhase /= "none"
  /\ sweepPhase' = "none"
  /\ sweepEpoch' = 0 /\ sweepHolder' = 0 /\ sweepOrigHolder' = 0
  /\ IF sweepPhase = "abort_cancel" THEN
       /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
     ELSE IF sweepPhase = "lease_revoked" THEN
       /\ ApplyFailureOrAbort("failed_revoked", sweepEpoch, "lease")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
     ELSE IF sweepPhase = "lease_renew" THEN
       /\ violation' = "none"
       /\ IF rStatus = "leased" /\ rEpoch = sweepEpoch /\ rHolder = sweepOrigHolder /\ rLeaseSet /\ rLeaseExpired THEN
            /\ rLeaseSet' = TRUE
            /\ rLeaseExpired' = FALSE
          ELSE
            UNCHANGED <<rLeaseSet, rLeaseExpired>>
       /\ UNCHANGED <<mGraceActive, rStatus, rHolder, rGraceSet, rGraceExpired,
                      rReranPending, roomStatus, roomOutcome, dispatchCredit>>
     ELSE IF sweepPhase = "lease_fail" THEN
       /\ ApplyFailureOrAbort("failed_disconnected", sweepEpoch, "lease")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
     ELSE IF sweepPhase \in {"lease_wait", "lease_wait_undelivered"} THEN
       /\ violation' = "none"
       /\ IF rStatus = "leased" /\ rEpoch = sweepEpoch /\ rHolder = sweepOrigHolder /\ rLeaseSet /\ rLeaseExpired /\ (sweepPhase /= "lease_wait_undelivered" \/ ~rDispatched) THEN
            /\ rStatus' = "waiting"
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rGraceSet' = TRUE
            /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
            /\ mGraceActive' = IF ~mRevoked /\ mConn = 0 THEN TRUE ELSE mGraceActive
            /\ rReranPending' = IF sweepPhase = "lease_wait_undelivered" THEN TRUE ELSE rReranPending
            /\ roomStatus' = IF roomStatus \notin {"waiting", "finished"} THEN "waiting" ELSE roomStatus
            /\ UNCHANGED <<rHolder, dispatchCredit>>
          ELSE
            UNCHANGED <<mGraceActive, rStatus, rHolder, rLeaseSet, rLeaseExpired,
                        rGraceSet, rGraceExpired, rReranPending, roomStatus, dispatchCredit>>
       /\ UNCHANGED roomOutcome
     ELSE IF sweepPhase = "grace_fail" THEN
       /\ ApplyFailureOrAbort(IF rStarted THEN "failed_disconnected" ELSE "failed_offline", sweepEpoch, "grace")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
     ELSE IF sweepPhase = "queued_revoked" THEN
       /\ ApplyFailureOrAbort("failed_revoked", sweepEpoch, "none")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
     ELSE IF sweepPhase = "queued_wait" THEN
       /\ violation' = "none"
       /\ IF rStatus = "queued" /\ rEpoch = sweepEpoch THEN
            /\ rStatus' = "waiting"
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rGraceSet' = TRUE
            /\ rGraceExpired' = FALSE
            /\ roomStatus' = IF roomStatus = "queued" THEN "waiting" ELSE roomStatus
          ELSE
            UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, roomStatus>>
       /\ UNCHANGED <<mGraceActive, rHolder, rReranPending, roomOutcome, dispatchCredit>>
     ELSE IF sweepPhase = "queued_fail" THEN
       /\ ApplyFailureOrAbort("failed_offline", sweepEpoch, "none")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
     ELSE IF sweepPhase = "settling_arm_grace" THEN
       /\ violation' = "none"
       /\ IF rStatus = "settling" /\ rEpoch = sweepEpoch THEN
            /\ rStatus' = "settling"
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rGraceSet' = TRUE
            /\ rGraceExpired' = FALSE
          ELSE
            UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired>>
       /\ UNCHANGED <<mGraceActive, rHolder, rReranPending, roomStatus, roomOutcome, dispatchCredit>>
     ELSE
       \* sweepPhase = "settling_fail" (durable-runs.ts:2456-2491)
       LET staleGraceKill ==
             /\ rStaleGrace
             /\ rStatus = "settling"
             /\ rGraceSet /\ rGraceExpired
             /\ rLeaseSet /\ ~rLeaseExpired
             /\ mConn /= 0 /\ mConn = rHolder
             /\ mFresh /\ ~mRevoked
       IN
         /\ ApplyFailureOrAbortWithViol("failed_disconnected", sweepEpoch, "settling",
                                        IF staleGraceKill THEN "stale_disconnect" ELSE "none")
         /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, openPullConn,
       staleHbUsed, outboxState, rEpoch, rStaleGrace, rCancelReq, rStarted, rDispatched,
       rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase,
       noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, connHasJob, connJobEpoch,
       connClaimed, fullRestarts
     >>

\* ---------------------------------------------------------------------------
\* 8. User cancel and revoke (durable-runs.ts:cancelRun and revokeMachine)
\* ---------------------------------------------------------------------------

CancelRunBegin ==
  /\ roomStatus \notin {"none", "finished"}
  /\ ~rCancelReq
  /\ cancelPhase = "none"
  /\ violation' = "none"
  /\ IF rStatus = "none" THEN
       \* requestDurableRunCancel returned undefined; awaits rooms.withRoom -> tombstoneDurableRunCancel
       \* (durable-runs.ts:2726-2779, store.ts:170-216)
       /\ ActiveInflight < MaxInflight
       /\ cancelPhase' = "tombstone"
       /\ UNCHANGED <<rStatus, rCancelReq, roomStatus, roomOutcome>>
     ELSE
       /\ rStatus \in {"queued", "leased", "waiting", "settling"}
       /\ (rStatus = "leased" \/ ActiveInflight < MaxInflight)
       /\ rCancelReq' = TRUE
       /\ cancelPhase' = IF rStatus \in {"queued", "waiting", "settling"} THEN "settle" ELSE "none"
       /\ UNCHANGED <<rStatus, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rGraceExpired, rStaleGrace, rStarted, rDispatched,
       rReranPending, rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted,
       notePhase, noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn,
       discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

CancelRunSettle ==
  /\ cancelPhase \in {"settle", "tombstone"}
  /\ cancelPhase' = "none"
  /\ IF cancelPhase = "settle" THEN
       /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
       /\ UNCHANGED rCancelReq
     ELSE
       \* room.transaction -> store.tombstoneDurableRunCancel (WHERE durable_runs.status != 'finished')
       \* (durable-runs.ts:2733-2769, store.ts:179-196)
       /\ violation' = "none"
       /\ IF roomStatus = "finished" \/ rStatus = "finished" THEN
            UNCHANGED <<rStatus, rCancelReq, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
          ELSE IF rStatus = "leased" THEN
            /\ rCancelReq' = TRUE
            /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
          ELSE
            /\ rStatus' = "finished"
            /\ rCancelReq' = TRUE
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ roomStatus' = "finished"
            /\ roomOutcome' = "cancelled"
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, mRevoked, mConn, mProg, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rStaleGrace, rStarted, rDispatched, rReranPending,
       rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase,
       noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit,
       fullRestarts
     >>

\* DELETE /api/machines/:id -> store.revokeMachine + coordinator.revokeMachine
\* (routes/machines.ts:153-162, durable-runs.ts:3652-3685)
RevokeMachine ==
  /\ rStatus /= "finished"
  /\ ~mRevoked
  /\ mRevoked' = TRUE
  /\ mConn' = 0
  /\ mProg' = "none"
  /\ mFresh' = FALSE
  /\ mGraceActive' = FALSE
  /\ openPullConn' = 0
  /\ ApplyFailureOrAbort("failed_revoked", -1, "none")
  /\ UNCHANGED <<
       mMode, mWakeable, nextConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rStaleGrace, rCancelReq, rStarted, rDispatched, rReranPending,
       rFullRestarts, roomHasReranNote, pullPhase, pullConn, pullEpoch, pullWasStarted, notePhase,
       noteConn, noteEpoch, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPhase, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit, fullRestarts
     >>

Done ==
  /\ (rStatus \in {"none", "finished"} /\ ActiveInflight = 0)
  /\ UNCHANGED vars

Next ==
  \/ EnqueueRun
  \/ OutboxDrainBegin
  \/ OutboxDrainFinish
  \/ AdoptStarted
  \/ PullRegisterBegin
  \/ \E c \in Conns : PullHeartbeatBegin(c)
  \/ HeartbeatApply
  \/ HeartbeatAppendResumed
  \/ LegacyConnect
  \/ \E c \in Conns : LegacyClaimBegin(c)
  \/ \E c \in Conns : LegacyReportProgramsBegin(c)
  \/ \E c \in Conns : LegacyTouch(c)
  \/ \E c \in Conns : ClosePull(c)
  \/ \E c \in Conns : PullClaim(c)
  \/ PullBuildStart
  \/ PullStopRepeatedRestart
  \/ PullDispatch
  \/ PullAbortBeforeDispatch
  \/ PullAbortAfterDispatch
  \/ PullNoteRestart
  \/ \E c \in Conns : DisconnectBegin(c)
  \/ DisconnectApply
  \/ \E c \in Conns : JobExitsOnMachine(c)
  \/ \E c \in Conns : RecordSteps(c)
  \/ \E c \in Conns : FinishBegin(c)
  \/ FinishApply
  \/ TickLeaseTtl
  \/ TickRunGrace
  \/ TickGrace
  \/ ReconcileBegin
  \/ ReconcileApply
  \/ CancelRunBegin
  \/ CancelRunSettle
  \/ RevokeMachine
  \/ Done

\* ---------------------------------------------------------------------------
\* Invariants (6 architectural promises of createDurableRunCoordinator + Store)
\* ---------------------------------------------------------------------------

\* 1. Every leased run has a live holder and bounded lease; a stale disconnect
\*    never corrupts or kills a newer connection's active run.
ValidLeaseOwnership ==
  /\ (rStatus = "leased" => (rHolder \in Conns /\ rLeaseSet))
  /\ violation /= "stale_disconnect"

\* 2. A durable run is dispatched at most once, even if a client omits it
\*    (src/server/modules/runs/rerun-stop.test.ts and src/server/distributed-regressions.test.ts),
\*    a started run is fully restarted from scratch at most once (PR #84:
\*    d5b88a3, 9e40cd4, src/server/full-restart.ts, rerun-stop.test.ts),
\*    never resent to a claiming connection, and never dispatched after cancel
\*    or revoke.
NoDuplicateOrUnauthorizedDispatch ==
  /\ dispatchCredit >= 0
  /\ (rDispatched => (dispatchCredit = 0 /\ ~rReranPending))
  /\ fullRestarts <= 1
  /\ violation \notin {"dup_dispatch", "repeated_full_restart", "claimed_resent", "dispatched_cancelled", "dispatched_stopped"}

\* 3. A stale epoch or replaced connection never succeeds in writing steps,
\*    renewing leases, or settling a rerun.
FencedZombieWrite ==
  violation /= "zombie_write"

\* 4. A live dispatched run on the current epoch (unsettled, uncancelled, not marked
\*    for rerun, not revoked) never has its result POST rejected with 404.
NoDroppedLiveResult ==
  violation /= "result_dropped"

\* 5. Once finished, a run never appends post-finish room recovery events;
\*    once cancel_requested is committed before settlement, the run never settles
\*    as replied or failed (only cancelled).
TerminalAndCancelHonored ==
  violation \notin {"post_finish_event", "cancel_overridden"}

\* 6. Every unfinished run has a bounded progress or expiry path:
\*    - leased runs have lease_expires_at != NULL and are not pinned undelivered
\*      by an open pull (dispatched_at = NULL after aborted pull);
\*    - waiting runs have grace_deadline != NULL and are not stranded un-rerunnable
\*      on a ready connection that omitted or lost them;
\*    - settling runs have either grace_deadline or lease_expires_at.
StrandedUndeliveredLease ==
  /\ mMode = "pull"
  /\ rStatus = "leased"
  /\ pullPhase = "none"
  /\ notePhase = "none"
  /\ rStarted
  /\ ~rDispatched
  /\ rHolder \in Conns
  /\ connHasJob[rHolder] = "none"
  /\ openPullConn = rHolder

StrandedWaitingOnReady ==
  /\ rStatus = "waiting"
  /\ rStarted
  /\ ~rReranPending
  /\ mConn \in Conns
  /\ mProg = "ready"
  /\ ~mRevoked
  /\ hbPhase = "none"
  /\ discPhase = "none"
  /\ rHolder = mConn
  /\ (mMode = "legacy" \/ connHasJob[mConn] = "none")

NoStrandedRun ==
  /\ (rStatus = "leased" => (rLeaseSet /\ ~StrandedUndeliveredLease))
  /\ (rStatus = "waiting" => (rGraceSet /\ ~StrandedWaitingOnReady))
  /\ (rStatus = "settling" => (rGraceSet \/ rLeaseSet))

====
