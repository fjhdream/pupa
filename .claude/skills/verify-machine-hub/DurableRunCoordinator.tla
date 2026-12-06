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
  mIntentional,
  mFresh,
  mGraceActive,
  openPullConn,
  staleHbUsed,
  \* Durable `outbox` and `durable_runs` row (src/server/store.ts)
  outboxState,
  rStatus,
  rHolder,
  rEpoch,
  rLeaseSet,
  rLeaseExpired,
  rGraceSet,
  rGraceExpired,
  rCancelReq,
  rStarted,
  rDispatched,
  rReranPending,
  \* Room timeline projection (src/server/modules/rooms/room.ts, packages/contract/src/room.ts)
  roomStatus,
  roomOutcome,
  \* Multi-gateway in-flight RPC continuation slots (await gaps in src/server/modules/runs/durable-runs.ts)
  pullPhase,
  pullConn,
  pullEpoch,
  pullWasStarted,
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
  cancelPendingSettle,
  sweepPhase,
  sweepEpoch,
  sweepHolder,
  sweepOrigHolder,
  \* Machine-side execution state & invariant trackers
  connHasJob,
  connJobEpoch,
  connClaimed,
  dispatchCredit,
  \* Single-step pulse recording an action-level safety violation on the transition that caused it
  violation

vars == <<
  mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
  openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
  rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched,
  rReranPending, roomStatus, roomOutcome, pullPhase, pullConn, pullEpoch,
  pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
  hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
  finPhase, finConn, finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase,
  sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
  dispatchCredit, violation
>>

Conns == 1..MaxConn

ActiveInflight ==
  (IF outboxState \in {"processing_revoked", "processing_waiting", "processing_offline"} THEN 1 ELSE 0)
  + (IF pullPhase /= "none" THEN 1 ELSE 0)
  + (IF hbPhase /= "none" THEN 1 ELSE 0)
  + (IF discPhase /= "none" THEN 1 ELSE 0)
  + (IF finPhase /= "none" THEN 1 ELSE 0)
  + (IF cancelPendingSettle THEN 1 ELSE 0)
  + (IF sweepPhase /= "none" THEN 1 ELSE 0)

IsOnline ==
  /\ ~mRevoked
  /\ ~mIntentional
  /\ mConn /= 0
  /\ (mFresh \/ (mMode = "pull" /\ openPullConn = mConn))

\* Exact SQL WHERE predicate of store.settleDurableRun (src/server/store.ts:2520-2567)
\* epochArg = -1 represents undefined (no epoch filter).
SettleEligible(epochArg, ifExpiredArg, reqUncancelled, reqNotReran) ==
  /\ rStatus \in {"queued", "leased", "waiting", "settling"}
  /\ (~reqUncancelled \/ ~rCancelReq)
  /\ (~reqNotReran \/ ~rReranPending)
  /\ (epochArg = -1 \/ rEpoch = epochArg \/ rEpoch = 0)
  /\ (
       ifExpiredArg = "none"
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

\* settleFailureOrAbort (src/server/modules/runs/durable-runs.ts:448-467):
\* requires cancel_requested = false; if fenced by a concurrent cancel, settles as aborted.
ApplyFailureOrAbort(targetOutcome, epochArg, ifExpiredArg) ==
  IF SettleEligible(epochArg, ifExpiredArg, TRUE, FALSE) THEN
    ApplySettle(targetOutcome, epochArg, ifExpiredArg, TRUE, FALSE, "none")
  ELSE IF rStatus \in {"queued", "leased", "waiting", "settling"} /\ rCancelReq THEN
    ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
  ELSE
    /\ violation' = "none"
    /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>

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
  /\ mIntentional = FALSE
  /\ mFresh = FALSE
  /\ mGraceActive = FALSE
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
  /\ rCancelReq = FALSE
  /\ rStarted = FALSE
  /\ rDispatched = FALSE
  /\ rReranPending = FALSE
  /\ roomStatus = "none"
  /\ roomOutcome = "none"
  /\ pullPhase = "none"
  /\ pullConn = 0
  /\ pullEpoch = 0
  /\ pullWasStarted = FALSE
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
  /\ cancelPendingSettle = FALSE
  /\ sweepPhase = "none"
  /\ sweepEpoch = 0
  /\ sweepHolder = 0
  /\ sweepOrigHolder = 0
  /\ connHasJob = [c \in Conns |-> "none"]
  /\ connJobEpoch = [c \in Conns |-> 0]
  /\ connClaimed = [c \in Conns |-> FALSE]
  /\ dispatchCredit = 1
  /\ violation = "none"

\* ---------------------------------------------------------------------------
\* 1. Enqueue & Outbox materialization (deliveries.ts:825-918, durable-runs.ts:524-612)
\* ---------------------------------------------------------------------------

EnqueueRun ==
  /\ outboxState = "none"
  /\ rStatus = "none"
  /\ ~mRevoked
  /\ (
       (IsOnline /\ mProg = "ready")
       \/ (~IsOnline /\ ~mIntentional /\ mGraceActive)
     )
  /\ outboxState' = "pending"
  /\ roomStatus' = "queued"
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired,
       rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending,
       roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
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
            /\ outboxState' = IF mGraceActive THEN "processing_waiting" ELSE "processing_offline"
          ELSE
            outboxState' = "done"
     ELSE
       \* Tombstoned already by cancelRun
       /\ outboxState' = "done"
       /\ UNCHANGED rStatus
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, rHolder, rEpoch, rLeaseSet, rLeaseExpired,
       rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* Second step of drainOutboxOnce (durable-runs.ts:557-612): fenced on leaseEpoch = 0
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
       \* renewDurableRunLease(epoch=0, leaseExpiresAt=null, status="waiting", graceDeadline=...)
       /\ violation' = "none"
       /\ IF rStatus /= "finished" /\ rEpoch = 0 THEN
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, rHolder, rEpoch, rCancelReq, rStarted, rDispatched,
       rReranPending, pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

\* Boot adoption of an already-started machine run during grace
\* (rooms.ts:171-219, durable-runs.ts:1994-2068)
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
  /\ roomStatus' = "waiting"
  /\ dispatchCredit' = 0  \* 1 copy already dispatched before restart
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, openPullConn,
       staleHbUsed, rCancelReq, roomOutcome, pullPhase, pullConn, pullEpoch,
       pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed
     >>

\* ---------------------------------------------------------------------------
\* 2. Pull-consumer heartbeats & registrations (durable-runs.ts:2201-2506, store.ts:2780-2855)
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
                    IF ~rGraceSet /\ ~hadPriorGrace THEN "omit_expire_unbounded"
                    ELSE "omit_rerun"
                  ELSE "none"
            IN
              /\ (nextHbPhase = "none" \/ ActiveInflight < MaxInflight)
              /\ nextConn' = c
              /\ mConn' = c
              /\ mProg' = IF progArg = "none" THEN "none" ELSE progArg
              /\ mFresh' = TRUE
              /\ mGraceActive' = TRUE
              /\ mIntentional' = FALSE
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
       mMode, mRevoked, staleHbUsed, outboxState, rStatus, rHolder, rEpoch,
       rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq, rStarted,
       rDispatched, rReranPending, roomStatus, roomOutcome, pullPhase, pullConn,
       pullEpoch, pullWasStarted, discPhase, discConn, discEpoch, finPhase, finConn,
       finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connClaimed, dispatchCredit
     >>

\* Non-register heartbeat or program report from an existing pull-consumer connection c
\* (heartbeatMachine with register = false, durable-runs.ts:2201-2506, store.ts:2800-2860)
\* Rejects any !register heartbeat when connection_id /= c or intentional_stop = true.
PullHeartbeatBegin(c) ==
  /\ mMode = "pull"
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ ~mIntentional
  /\ hbPhase = "none"
  /\ mConn = c
  /\ LET hadPriorGrace == mGraceActive
     IN
       \E progArg \in (IF mProg = "none" THEN {"none", "ready", "not_ready"} ELSE {"none"}) :
         LET rep == connHasJob[c]
             repEp == connJobEpoch[c]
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
                   IF ~rGraceSet /\ ~hadPriorGrace THEN "omit_expire_unbounded"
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
           /\ mIntentional' = FALSE
           /\ hbPhase' = nextHbPhase
           /\ hbConn' = IF nextHbPhase = "none" THEN 0 ELSE c
           /\ hbEpoch' = IF nextHbPhase = "none" THEN 0 ELSE rEpoch
           /\ hbRepEpoch' = IF nextHbPhase \in {"alive", "exited"} THEN repEp ELSE 0
           /\ hbWasWaiting' = (nextHbPhase = "alive" /\ rStatus = "waiting")
           /\ hbSnapCancel' = (nextHbPhase \in {"alive", "exited"} /\ rCancelReq)
           /\ hbSnapStatus' = IF nextHbPhase = "omit_expire" THEN rStatus ELSE "none"
           /\ hbGraceFallback' = (nextHbPhase = "exited" /\ hadPriorGrace)
           /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, openPullConn, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, pullPhase,
       pullConn, pullEpoch, pullWasStarted, discPhase, discConn, discEpoch, finPhase,
       finConn, finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* Second half of heartbeatMachine / claimLegacyHeld / reportLegacyPrograms
\* (durable-runs.ts:2245-2489, 2977-3056, 3073-3160)
HeartbeatApply ==
  /\ hbPhase \notin {"none", "alive_append_resumed"}
  /\ LET connOwned == (~mRevoked /\ ~mIntentional /\ mConn = hbConn)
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
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
         ELSE IF connOwned /\ epochMatch THEN
           /\ rStatus' = "leased"
           /\ rHolder' = hbConn
           /\ rLeaseSet' = TRUE
           /\ rLeaseExpired' = FALSE
           /\ rReranPending' = FALSE
           /\ rGraceSet' = FALSE
           /\ rGraceExpired' = FALSE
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
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase \in {"exited", "legacy_exited"} THEN
         IF hbSnapCancel \/ (hbPhase = "exited" /\ staleReport) THEN
           /\ ClearHb
           /\ IF hbSnapCancel THEN
                ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              ELSE
                /\ violation' = "none"
                /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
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
           /\ UNCHANGED <<rStarted, rDispatched, roomStatus, roomOutcome, dispatchCredit>>
         ELSE
           /\ ClearHb
           /\ IF hbPhase = "exited" /\ rCancelReq /\ rStatus /= "finished" THEN
                ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              ELSE
                /\ violation' = "none"
                /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, roomStatus, roomOutcome>>
           /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
                          rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase = "omit_drop" THEN
         /\ ClearHb
         /\ violation' = "none"
         /\ IF rStatus = "leased" /\ rEpoch = hbEpoch /\ rHolder = hbConn THEN
              /\ rStatus' = "queued"
              /\ rHolder' = 0
              /\ rLeaseSet' = FALSE
              /\ rLeaseExpired' = FALSE
              /\ rStarted' = FALSE
              /\ rDispatched' = FALSE
              /\ dispatchCredit' = IF dispatchCredit < 1 THEN dispatchCredit + 1 ELSE 1
            ELSE
              UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rStarted, rDispatched, dispatchCredit>>
         /\ UNCHANGED <<rGraceSet, rGraceExpired, rReranPending, roomStatus, roomOutcome, connClaimed>>
       ELSE IF hbPhase = "omit_cancel" THEN
         /\ ClearHb
         /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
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
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
                        rDispatched, connClaimed, dispatchCredit>>
       ELSE IF hbPhase = "omit_expire_unbounded" THEN
         /\ ClearHb
         /\ ApplyFailureOrAbort("failed_disconnected", hbEpoch, "none")
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rReranPending, rStarted,
                        rDispatched, connClaimed, dispatchCredit>>
       ELSE
         \* hbPhase = "omit_rerun" (durable-runs.ts:2462-2473, 3138-3149)
         /\ ClearHb
         /\ violation' = "none"
         /\ IF connOwned /\ epochMatch THEN
              /\ rStatus' = "waiting"
              /\ rHolder' = hbConn
              /\ rLeaseSet' = FALSE
              /\ rLeaseExpired' = FALSE
              /\ rReranPending' = TRUE
              /\ rGraceSet' = TRUE
              /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
              /\ dispatchCredit' =
                   IF ~rReranPending /\ dispatchCredit < 1 THEN dispatchCredit + 1
                   ELSE dispatchCredit
            ELSE
              UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rReranPending,
                          rGraceSet, rGraceExpired, dispatchCredit>>
         /\ UNCHANGED <<rStarted, rDispatched, roomStatus, roomOutcome, connClaimed>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq, pullPhase,
       pullConn, pullEpoch, pullWasStarted, discPhase, discConn, discEpoch, finPhase,
       finConn, finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch
     >>

\* Guarded room.append((state) => ...) after renewDurableRunLease
\* (durable-runs.ts:2359-2376, 3220-3240): skips append if run already finished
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched,
       rReranPending, roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

\* ---------------------------------------------------------------------------
\* 3. Legacy SSE protocol actions (durable-runs.ts:2845-3168)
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
        /\ mIntentional' = FALSE
        /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, mRevoked, openPullConn, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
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
             /\ mIntentional' = FALSE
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
       mMode, nextConn, mRevoked, mConn, mProg, openPullConn, staleHbUsed,
       outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, roomStatus,
       roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connClaimed,
       dispatchCredit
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
               IF rGraceSet /\ rGraceExpired THEN "omit_expire_unbounded"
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
       mMode, nextConn, mRevoked, mConn, mIntentional, openPullConn, staleHbUsed,
       outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, roomStatus,
       roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

LegacyTouch(c) ==
  /\ mMode = "legacy"
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ ~mIntentional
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, openPullConn,
       staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rGraceSet, rGraceExpired,
       rCancelReq, rStarted, rDispatched, rReranPending, roomStatus, roomOutcome,
       pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

\* ---------------------------------------------------------------------------
\* 4. Pull & dispatch pipeline (durable-runs.ts:1053-1557, 2507-2703)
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rLeaseExpired,
       rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* claimReadyMachineJobsOnce -> store.claimMachineRuns (durable-runs.ts:1271-1470, store.ts:2095-2215)
PullClaim(c) ==
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ ~mIntentional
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, openPullConn,
       staleHbUsed, outboxState, rGraceSet, rGraceExpired, rCancelReq, rStarted,
       rReranPending, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* handleClaimedMachineRun -> buildMachineJobForRun -> updateDurableRunStart
\* (durable-runs.ts:1053-1255, store.ts:2257-2280)
PullBuildStart ==
  /\ pullPhase = "claimed"
  /\ LET startOk ==
           /\ rStatus = "leased"
           /\ rEpoch = pullEpoch
           /\ rHolder = pullConn
           /\ ~rCancelReq
           /\ ~mRevoked
           /\ ~mIntentional
           /\ mConn = pullConn
     IN
       IF roomStatus = "finished" THEN
         /\ ApplySettle(roomOutcome, pullEpoch, "none", FALSE, FALSE, "none")
         /\ pullPhase' = "none"
         /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
         /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched,
                        rReranPending, connHasJob, connJobEpoch, dispatchCredit>>
       ELSE IF startOk THEN
         /\ rStarted' = TRUE
         /\ rReranPending' = FALSE
         /\ rGraceSet' = FALSE
         /\ rGraceExpired' = FALSE
         /\ roomStatus' = "running"
         /\ IF mMode = "legacy" THEN
              /\ pullPhase' = "none"
              /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
              /\ connHasJob' = [connHasJob EXCEPT ![pullConn] = "alive"]
              /\ connJobEpoch' = [connJobEpoch EXCEPT ![pullConn] = pullEpoch]
              /\ dispatchCredit' = IF dispatchCredit > -1 THEN dispatchCredit - 1 ELSE -1
              /\ violation' =
                   IF connClaimed[pullConn] THEN "claimed_resent"
                   ELSE IF dispatchCredit <= 0 THEN "dup_dispatch"
                   ELSE IF rCancelReq THEN "dispatched_cancelled"
                   ELSE IF mRevoked \/ mIntentional THEN "dispatched_stopped"
                   ELSE "none"
            ELSE
              /\ pullPhase' = "started"
              /\ violation' = "none"
              /\ UNCHANGED <<pullConn, pullEpoch, pullWasStarted, connHasJob,
                             connJobEpoch, dispatchCredit>>
         /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rDispatched, roomOutcome>>
       ELSE
         \* Fenced fallback (durable-runs.ts:1243-1282)
         /\ pullPhase' = "none"
         /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
         /\ IF rCancelReq THEN
              /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
              /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending>>
            ELSE IF rStatus = "leased" /\ rHolder = pullConn /\ rEpoch = pullEpoch THEN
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
         /\ UNCHANGED <<connHasJob, connJobEpoch, dispatchCredit>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connClaimed
     >>

\* markMachineRunsDispatched + return response to pull consumer (durable-runs.ts:1472-1531)
PullDispatch ==
  /\ mMode = "pull"
  /\ pullPhase = "started"
  /\ LET dispatchOk ==
           /\ rStatus = "leased"
           /\ rEpoch = pullEpoch
           /\ rHolder = pullConn
           /\ ~rCancelReq
           /\ ~mRevoked
           /\ ~mIntentional
           /\ mConn = pullConn
     IN
       /\ pullPhase' = "none"
       /\ pullConn' = 0 /\ pullEpoch' = 0 /\ pullWasStarted' = FALSE
       /\ IF dispatchOk THEN
            /\ rDispatched' = TRUE
            /\ rLeaseSet' = TRUE
            /\ rLeaseExpired' = FALSE
            /\ connHasJob' = [connHasJob EXCEPT ![pullConn] = "alive"]
            /\ connJobEpoch' = [connJobEpoch EXCEPT ![pullConn] = pullEpoch]
            /\ dispatchCredit' = IF dispatchCredit > -1 THEN dispatchCredit - 1 ELSE -1
            /\ violation' =
                 IF connClaimed[pullConn] THEN "claimed_resent"
                 ELSE IF dispatchCredit <= 0 THEN "dup_dispatch"
                 ELSE IF rCancelReq THEN "dispatched_cancelled"
                 ELSE IF mRevoked \/ mIntentional THEN "dispatched_stopped"
                 ELSE "none"
            /\ UNCHANGED <<rStatus, rHolder, rGraceSet, rGraceExpired, rStarted,
                           rReranPending, roomStatus, roomOutcome>>
          ELSE
            \* Fenced at markMachineRunsDispatched (durable-runs.ts:1583-1600)
            /\ IF rCancelReq THEN
                 /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
                 /\ UNCHANGED <<rHolder, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending>>
               ELSE IF rStatus = "leased" /\ rHolder = pullConn /\ rEpoch = pullEpoch THEN
                 /\ violation' = "none"
                 /\ IF ~rStarted THEN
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
            /\ UNCHANGED <<connHasJob, connJobEpoch, dispatchCredit>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connClaimed
     >>

\* Pull HTTP request aborts after buildMachineJobForRun but before markMachineRunsDispatched:
\* claimReadyMachineJobsOnce releases undelivered jobs via releaseUndeliveredJob
\* (durable-runs.ts:1436-1473, 1565-1600).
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
     ELSE IF rStatus = "leased" /\ rHolder = pullConn /\ rEpoch = pullEpoch THEN
       /\ violation' = "none"
       /\ IF ~rStarted THEN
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
       /\ UNCHANGED <<rStatus, rHolder, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                      rStarted, rDispatched, rReranPending, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rEpoch, rCancelReq, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* ---------------------------------------------------------------------------
\* 5. Disconnect & detach (durable-runs.ts:2518-2587, 2873-2941, store.ts:2731-2772)
\* ---------------------------------------------------------------------------

DisconnectBegin(c) ==
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ ~mRevoked
  /\ mConn = c
  /\ discPhase = "none"
  /\ LET nextDiscPhase ==
           IF mIntentional THEN
             IF mMode = "legacy" /\ rHolder = c /\ rStatus \in {"queued", "leased", "waiting", "settling"}
             THEN "abort_intentional"
             ELSE "none"
           ELSE IF rHolder = c /\ rStatus = "leased" THEN "move_waiting"
           ELSE IF rHolder = c /\ rStatus = "settling" /\ ~rGraceSet THEN "set_settling_grace"
           ELSE "none"
     IN
       /\ (nextDiscPhase = "none" \/ ActiveInflight < MaxInflight)
       /\ mConn' = 0
       /\ mProg' = "none"
       /\ openPullConn' = IF openPullConn = c THEN 0 ELSE openPullConn
       /\ IF mIntentional THEN
            /\ mIntentional' = FALSE
            /\ mGraceActive' = FALSE
          ELSE
            /\ mGraceActive' = TRUE
            /\ UNCHANGED mIntentional
       /\ discPhase' = nextDiscPhase
       /\ discConn' = IF nextDiscPhase = "none" THEN 0 ELSE c
       /\ discEpoch' = IF nextDiscPhase = "none" THEN 0 ELSE rEpoch
       /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mFresh, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, finPhase, finConn,
       finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch,
       sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* Second step of disconnectOnClientAbort / connectLegacyStream detach
\* (durable-runs.ts:2654-2700, 3070-3115)
\* Both renewDurableRunLease calls pass expectedLeaseHolder = discConn, and room.append runs only if moved.
DisconnectApply ==
  /\ discPhase /= "none"
  /\ discPhase' = "none"
  /\ discConn' = 0 /\ discEpoch' = 0
  /\ IF discPhase = "abort_intentional" THEN
       /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
       /\ UNCHANGED <<rGraceSet, rGraceExpired>>
     ELSE IF discPhase = "move_waiting" THEN
       IF rStatus /= "finished" /\ rEpoch = discEpoch /\ rHolder = discConn THEN
         /\ violation' = "none"
         /\ rStatus' = "waiting"
         /\ rLeaseSet' = FALSE
         /\ rLeaseExpired' = FALSE
         /\ rGraceSet' = TRUE
         /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
         /\ roomStatus' = IF roomStatus \notin {"waiting", "finished"} THEN "waiting" ELSE roomStatus
         /\ UNCHANGED roomOutcome
       ELSE
         /\ violation' = "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                        roomStatus, roomOutcome>>
     ELSE
       IF rStatus /= "finished" /\ rEpoch = discEpoch /\ rHolder = discConn THEN
         /\ violation' = "none"
         /\ rStatus' = "settling"
         /\ rLeaseSet' = FALSE
         /\ rLeaseExpired' = FALSE
         /\ rGraceSet' = TRUE
         /\ rGraceExpired' = (IF rGraceSet THEN rGraceExpired ELSE FALSE)
         /\ UNCHANGED <<roomStatus, roomOutcome>>
       ELSE
         /\ violation' = "none"
         /\ UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired,
                        roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rCancelReq, rStarted,
       rDispatched, rReranPending, pullPhase, pullConn, pullEpoch, pullWasStarted,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, finPhase, finConn, finEpoch, finOrigEpoch, cancelPendingSettle,
       sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit
     >>

\* ---------------------------------------------------------------------------
\* 6. Machine execution, steps, and result settlement (durable-runs.ts:2704-2805)
\* ---------------------------------------------------------------------------

JobExitsOnMachine(c) ==
  /\ rStatus /= "finished"
  /\ c \in 1..nextConn
  /\ connHasJob[c] = "alive"
  /\ connHasJob' = [connHasJob EXCEPT ![c] = "exited"]
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched,
       rReranPending, roomStatus, roomOutcome, pullPhase, pullConn, pullEpoch,
       pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting,
       hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase, discConn, discEpoch,
       finPhase, finConn, finEpoch, finOrigEpoch, cancelPendingSettle, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connJobEpoch, connClaimed, dispatchCredit
     >>

\* recordMachineSteps (durable-runs.ts:2842-2894, store.ts:2440-2515)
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, roomStatus,
       roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn,
       hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

\* First half of finishMachineRun (durable-runs.ts:2895-2935)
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* Second half of finishMachineRun (durable-runs.ts:2936-2956)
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder,
       sweepOrigHolder, connJobEpoch, connClaimed, dispatchCredit
     >>

\* ---------------------------------------------------------------------------
\* 7. Time ticks & control sweeper reconcileOnce (durable-runs.ts:1561-1848)
\* ---------------------------------------------------------------------------

TickLeaseTtl ==
  /\ rStatus /= "finished"
  /\ (mFresh \/ (rStatus \in {"leased", "settling"} /\ rLeaseSet /\ ~rLeaseExpired))
  /\ mFresh' = FALSE
  /\ rLeaseExpired' =
       IF rStatus \in {"leased", "settling"} /\ rLeaseSet THEN TRUE ELSE rLeaseExpired
  /\ violation' = "none"
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet,
       rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending,
       roomStatus, roomOutcome, pullPhase, pullConn, pullEpoch, pullWasStarted,
       hbPhase, hbConn, hbEpoch, hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus,
       hbGraceFallback, discPhase, discConn, discEpoch, finPhase, finConn, finEpoch,
       finOrigEpoch, cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder,
       connHasJob, connJobEpoch, connClaimed, dispatchCredit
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
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, openPullConn,
       staleHbUsed, outboxState, rStatus, rHolder, rEpoch, rLeaseSet, rGraceSet,
       rCancelReq, rStarted, rDispatched, rReranPending, roomStatus, roomOutcome,
       pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

\* Snapshot & decision phase of reconcileOnce (durable-runs.ts:1640-1920)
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
             /\ UNCHANGED <<mConn, mProg, mIntentional, mGraceActive, openPullConn>>
           ELSE IF mRevoked THEN
             /\ sweepPhase' = "lease_revoked"
             /\ sweepEpoch' = rEpoch
             /\ sweepHolder' = 0
             /\ UNCHANGED <<mConn, mProg, mIntentional, mGraceActive, openPullConn>>
           ELSE IF mConn /= 0 /\ mConn = rHolder /\
                   ((mMode = "pull" /\ openPullConn = mConn) \/ (mMode = "legacy" /\ mFresh)) THEN
             /\ sweepPhase' = "lease_renew"
             /\ sweepEpoch' = rEpoch
             /\ sweepHolder' = 0
             /\ UNCHANGED <<mConn, mProg, mIntentional, mGraceActive, openPullConn>>
           ELSE
             LET staleDisconnect == (mConn /= 0 /\ ~mFresh)
                 nextMConn == IF staleDisconnect THEN 0 ELSE mConn
                 nextMProg == IF staleDisconnect THEN "none" ELSE mProg
                 nextMIntentional == IF staleDisconnect /\ mIntentional THEN FALSE ELSE mIntentional
                 nextMGrace == IF staleDisconnect /\ mIntentional THEN FALSE ELSE mGraceActive
                 undeliveredPull == (mMode = "pull" /\ rEpoch > 0 /\ ~rDispatched)
             IN
               /\ mConn' = nextMConn
               /\ mProg' = nextMProg
               /\ mIntentional' = nextMIntentional
               /\ mGraceActive' = nextMGrace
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
        /\ UNCHANGED <<mConn, mProg, mIntentional, mGraceActive, openPullConn>>
     \/ /\ rStatus = "queued"
        /\ ~rGraceSet
        /\ (rCancelReq \/ mRevoked \/ ~IsOnline)
        /\ sweepPhase' =
             IF rCancelReq THEN "abort_cancel"
             ELSE IF mRevoked THEN "queued_revoked"
             ELSE IF mGraceActive THEN "queued_wait"
             ELSE "queued_fail"
        /\ sweepEpoch' = rEpoch
        /\ sweepHolder' = 0
        /\ sweepOrigHolder' = 0
        /\ UNCHANGED <<mConn, mProg, mIntentional, mGraceActive, openPullConn>>
     \/ /\ rStatus = "settling"
        /\ (rCancelReq \/ (rGraceSet /\ rGraceExpired) \/ (~rGraceSet /\ rLeaseSet /\ rLeaseExpired))
        /\ sweepPhase' =
             IF rCancelReq THEN "abort_cancel"
             ELSE IF rGraceSet /\ rGraceExpired THEN "settling_fail"
             ELSE IF mGraceActive THEN "settling_arm_grace"
             ELSE "settling_fail"
        /\ sweepEpoch' = rEpoch
        /\ sweepHolder' = 0
        /\ sweepOrigHolder' = 0
        /\ UNCHANGED <<mConn, mProg, mIntentional, mGraceActive, openPullConn>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mFresh, staleHbUsed, outboxState, rStatus, rHolder,
       rEpoch, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired, rCancelReq,
       rStarted, rDispatched, rReranPending, roomStatus, roomOutcome, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* Commit phase of reconcileOnce (durable-runs.ts:1650-1920)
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
       /\ IF rStatus /= "finished" /\ rEpoch = sweepEpoch THEN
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
       /\ IF rStatus /= "finished" /\ rEpoch = sweepEpoch THEN
            /\ rStatus' = "settling"
            /\ rLeaseSet' = FALSE
            /\ rLeaseExpired' = FALSE
            /\ rGraceSet' = TRUE
            /\ rGraceExpired' = FALSE
          ELSE
            UNCHANGED <<rStatus, rLeaseSet, rLeaseExpired, rGraceSet, rGraceExpired>>
       /\ UNCHANGED <<mGraceActive, rHolder, rReranPending, roomStatus, roomOutcome, dispatchCredit>>
     ELSE
       /\ ApplyFailureOrAbort("failed_disconnected", sweepEpoch, "settling")
       /\ UNCHANGED <<mGraceActive, rHolder, rGraceSet, rGraceExpired, rReranPending, dispatchCredit>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, openPullConn,
       staleHbUsed, outboxState, rEpoch, rCancelReq, rStarted, rDispatched, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, connHasJob, connJobEpoch, connClaimed
     >>

\* ---------------------------------------------------------------------------
\* 8. User cancel, local machine stop, and revoke (durable-runs.ts:2087-2166, 2806-2844)
\* ---------------------------------------------------------------------------

CancelRunBegin ==
  /\ roomStatus \notin {"none", "finished"}
  /\ ~rCancelReq
  /\ ~cancelPendingSettle
  /\ violation' = "none"
  /\ IF rStatus = "none" THEN
       /\ rStatus' = "finished"
       /\ rCancelReq' = TRUE
       /\ roomStatus' = "finished"
       /\ roomOutcome' = "cancelled"
       /\ UNCHANGED cancelPendingSettle
     ELSE
       /\ rStatus \in {"queued", "leased", "waiting", "settling"}
       /\ (rStatus = "leased" \/ ActiveInflight < MaxInflight)
       /\ rCancelReq' = TRUE
       /\ cancelPendingSettle' = (rStatus \in {"queued", "waiting", "settling"})
       /\ UNCHANGED <<rStatus, roomStatus, roomOutcome>>
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rLeaseSet,
       rLeaseExpired, rGraceSet, rGraceExpired, rStarted, rDispatched, rReranPending,
       pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed,
       dispatchCredit
     >>

CancelRunSettle ==
  /\ cancelPendingSettle
  /\ cancelPendingSettle' = FALSE
  /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, mConn, mProg, mIntentional, mFresh, mGraceActive,
       openPullConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch, sweepPhase,
       sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob, connJobEpoch, connClaimed, dispatchCredit
     >>

\* bridge.cancel(machineId) -> coordinator.markMachineStopped(machineId)
\* (app.ts:408-412, durable-runs.ts:2978-2998, store.ts:2882-2912)
StopLocalMachine ==
  /\ rStatus /= "finished"
  /\ ~mRevoked
  /\ ~mIntentional
  /\ mConn /= 0
  /\ mConn' = 0
  /\ mProg' = "none"
  /\ mFresh' = FALSE
  /\ mGraceActive' = FALSE
  /\ mIntentional' = TRUE
  /\ openPullConn' = 0
  /\ ApplySettle("cancelled", -1, "none", FALSE, FALSE, "none")
  /\ UNCHANGED <<
       mMode, nextConn, mRevoked, staleHbUsed, outboxState, rHolder, rEpoch,
       rGraceSet, rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending,
       pullPhase, pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch,
       hbRepEpoch, hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback,
       discPhase, discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
     >>

\* DELETE /api/machines/:id -> store.revokeMachine + coordinator.revokeMachine
\* (routes/machines.ts:177-181, durable-runs.ts:2957-2977)
RevokeMachine ==
  /\ rStatus /= "finished"
  /\ ~mRevoked
  /\ mRevoked' = TRUE
  /\ mConn' = 0
  /\ mProg' = "none"
  /\ mFresh' = FALSE
  /\ mGraceActive' = FALSE
  /\ mIntentional' = FALSE
  /\ openPullConn' = 0
  /\ ApplyFailureOrAbort("failed_revoked", -1, "none")
  /\ UNCHANGED <<
       mMode, nextConn, staleHbUsed, outboxState, rHolder, rEpoch, rGraceSet,
       rGraceExpired, rCancelReq, rStarted, rDispatched, rReranPending, pullPhase,
       pullConn, pullEpoch, pullWasStarted, hbPhase, hbConn, hbEpoch, hbRepEpoch,
       hbWasWaiting, hbSnapCancel, hbSnapStatus, hbGraceFallback, discPhase,
       discConn, discEpoch, finPhase, finConn, finEpoch, finOrigEpoch,
       cancelPendingSettle, sweepPhase, sweepEpoch, sweepHolder, sweepOrigHolder, connHasJob,
       connJobEpoch, connClaimed, dispatchCredit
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
  \/ PullDispatch
  \/ PullAbortBeforeDispatch
  \/ \E c \in Conns : DisconnectBegin(c)
  \/ DisconnectApply
  \/ \E c \in Conns : JobExitsOnMachine(c)
  \/ \E c \in Conns : RecordSteps(c)
  \/ \E c \in Conns : FinishBegin(c)
  \/ FinishApply
  \/ TickLeaseTtl
  \/ TickGrace
  \/ ReconcileBegin
  \/ ReconcileApply
  \/ CancelRunBegin
  \/ CancelRunSettle
  \/ StopLocalMachine
  \/ RevokeMachine
  \/ Done

\* ---------------------------------------------------------------------------
\* Invariants (6 architectural promises of createDurableRunCoordinator + Store)
\* ---------------------------------------------------------------------------

\* 1. Every leased run has a live holder and bounded lease; a stale disconnect
\*    never corrupts a newer connection's active run; an intentionally stopped
\*    local machine is never resurrected without register=true.
ValidLeaseOwnership ==
  /\ (rStatus = "leased" => (rHolder \in Conns /\ rLeaseSet))
  /\ violation \notin {"stale_disconnect", "stop_resurrect"}

\* 2. A run is dispatched at most once unless rerun/drop-release was authorized,
\*    never resent to a claiming connection, and never dispatched after cancel,
\*    revoke, or intentional stop.
NoDuplicateOrUnauthorizedDispatch ==
  /\ dispatchCredit >= 0
  /\ violation \notin {"dup_dispatch", "claimed_resent", "dispatched_cancelled", "dispatched_stopped"}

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
  /\ ~mIntentional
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
