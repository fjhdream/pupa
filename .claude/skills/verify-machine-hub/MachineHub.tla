---- MODULE MachineHub ----
EXTENDS Naturals

CONSTANT MaxConn

VARIABLES
  nextConn,
  slotConn,
  slotProg,
  graceActive,
  timerArmed,
  intentional,
  revoked,
  proc,
  inFlight,
  inHeld,
  jobConn,
  claimedConn,
  redispatchConn,
  claimResuming,
  deadlineArmed,
  resultOnly,
  announced,
  aborted,
  settled,
  outcome,
  everSent,
  sentCount,
  reranCount,
  claimedResent,
  resultDropped

vars == <<
  nextConn, slotConn, slotProg, graceActive, timerArmed, intentional, revoked,
  proc, inFlight, inHeld, jobConn, claimedConn, redispatchConn, claimResuming,
  deadlineArmed, resultOnly, announced, aborted, settled, outcome, everSent,
  sentCount, reranCount, claimedResent, resultDropped
>>

Init ==
  /\ nextConn = 0
  /\ slotConn = 0
  /\ slotProg = "none"
  /\ graceActive = FALSE
  /\ timerArmed = FALSE
  /\ intentional = FALSE
  /\ revoked = FALSE
  /\ proc = "idle"
  /\ inFlight = FALSE
  /\ inHeld = FALSE
  /\ jobConn = 0
  /\ claimedConn = 0
  /\ redispatchConn = 0
  /\ claimResuming = FALSE
  /\ deadlineArmed = FALSE
  /\ resultOnly = FALSE
  /\ announced = FALSE
  /\ aborted = FALSE
  /\ settled = FALSE
  /\ outcome = "none"
  /\ everSent = FALSE
  /\ sentCount = 0
  /\ reranCount = 0
  /\ claimedResent = FALSE
  /\ resultDropped = FALSE

WakeProc(p) ==
  IF p \in {"wait_check", "wait_grace"} THEN "dispatch_loop" ELSE p

\* Synchronous body of dispatch()'s for(;;) loop up to the next await, send, or reject
\* (src/server/machines.ts lines 465-496, 748-804).
DispatchTurn(ann) ==
  IF aborted THEN
    /\ proc' = "done"
    /\ settled' = TRUE
    /\ outcome' = "cancelled"
    /\ UNCHANGED <<inFlight, inHeld, jobConn, announced, everSent, sentCount, claimedResent>>
  ELSE IF slotConn = 0 \/ intentional THEN
    IF ~graceActive THEN
      /\ proc' = "done"
      /\ settled' = TRUE
      /\ outcome' = "failed_offline"
      /\ announced' = ann
      /\ UNCHANGED <<inFlight, inHeld, jobConn, everSent, sentCount, claimedResent>>
    ELSE
      /\ proc' = "wait_grace"
      /\ announced' = TRUE
      /\ UNCHANGED <<inFlight, inHeld, jobConn, settled, outcome, everSent, sentCount, claimedResent>>
  ELSE IF slotProg = "checking" THEN
    /\ proc' = "wait_check"
    /\ announced' = ann
    /\ UNCHANGED <<inFlight, inHeld, jobConn, settled, outcome, everSent, sentCount, claimedResent>>
  ELSE IF slotProg = "not_ready" THEN
    /\ proc' = "done"
    /\ settled' = TRUE
    /\ outcome' = "failed_not_ready"
    /\ announced' = ann
    /\ UNCHANGED <<inFlight, inHeld, jobConn, everSent, sentCount, claimedResent>>
  ELSE IF ann = TRUE THEN
    /\ proc' = "dispatch_resuming"
    /\ announced' = TRUE
    /\ UNCHANGED <<inFlight, inHeld, jobConn, settled, outcome, everSent, sentCount, claimedResent>>
  ELSE
    /\ proc' = "tracked"
    /\ inFlight' = TRUE
    /\ inHeld' = FALSE
    /\ jobConn' = slotConn
    /\ announced' = FALSE
    /\ everSent' = TRUE
    /\ sentCount' = sentCount + 1
    /\ claimedResent' = (claimedResent \/ (claimedConn /= 0 /\ claimedConn = slotConn))
    /\ UNCHANGED <<settled, outcome>>

\* hub.dispatch() for a fresh or queued run (src/server/machines.ts lines 742-805).
\* Admitted only while the machine is not revoked (src/server/routes/deliveries.ts lines 144-147).
DispatchFresh ==
  /\ proc = "idle"
  /\ ~revoked
  /\ DispatchTurn(FALSE)
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, claimedConn, redispatchConn, claimResuming, deadlineArmed,
       resultOnly, aborted, reranCount, resultDropped
     >>

\* hub.noteGrace() + hub.dispatch(..., { kind: "started" }) on server restart
\* (src/server/app.ts lines 299-310, src/server/machines.ts lines 636-646, 720-741).
AdoptStarted ==
  /\ proc = "idle"
  /\ nextConn = 0
  /\ slotConn = 0
  /\ ~revoked
  /\ graceActive' = TRUE
  /\ timerArmed' = TRUE
  /\ proc' = "tracked"
  /\ inFlight' = FALSE
  /\ inHeld' = TRUE
  /\ jobConn' = 0
  /\ deadlineArmed' = TRUE
  /\ resultOnly' = FALSE
  /\ everSent' = TRUE
  /\ sentCount' = 1
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, intentional, revoked, claimedConn,
       redispatchConn, claimResuming, announced, aborted, settled, outcome,
       reranCount, claimedResent, resultDropped
     >>

\* Woken microtask of dispatch()'s for(;;) loop.
DispatchStep ==
  /\ proc = "dispatch_loop"
  /\ DispatchTurn(announced)
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, claimedConn, redispatchConn, claimResuming, deadlineArmed,
       resultOnly, aborted, reranCount, resultDropped
     >>

\* await observer.resuming(..., false) resolves in dispatch() (lines 781-800).
DispatchResumeOk ==
  /\ proc = "dispatch_resuming"
  /\ DispatchTurn(FALSE)
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, claimedConn, redispatchConn, claimResuming, deadlineArmed,
       resultOnly, aborted, reranCount, resultDropped
     >>

\* await observer.resuming(..., false) rejects in dispatch() (lines 781, 801-803).
DispatchResumeFail ==
  /\ proc = "dispatch_resuming"
  /\ proc' = "done"
  /\ settled' = TRUE
  /\ outcome' = IF aborted THEN "cancelled" ELSE "failed_agent"
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, inFlight, inHeld, jobConn, claimedConn, redispatchConn,
       claimResuming, deadlineArmed, resultOnly, announced, aborted, everSent,
       sentCount, reranCount, claimedResent, resultDropped
     >>

\* hub.connect() (src/server/machines.ts lines 500-519).
Connect ==
  /\ ~revoked
  /\ nextConn < MaxConn
  /\ LET c == nextConn + 1
         suspended == (slotConn /= 0 /\ inFlight /\ jobConn = slotConn)
     IN /\ nextConn' = c
        /\ slotConn' = c
        /\ slotProg' = "checking"
        /\ intentional' = FALSE
        /\ claimedConn' = 0
        /\ inFlight' = IF suspended THEN FALSE ELSE inFlight
        /\ inHeld' = IF suspended THEN TRUE ELSE inHeld
        /\ deadlineArmed' = IF suspended THEN TRUE ELSE deadlineArmed
        /\ graceActive' = IF suspended THEN TRUE ELSE graceActive
        /\ timerArmed' = IF suspended THEN TRUE ELSE timerArmed
        /\ proc' = WakeProc(proc)
  /\ UNCHANGED <<
       revoked, jobConn, redispatchConn, claimResuming, resultOnly, announced,
       aborted, settled, outcome, everSent, sentCount, reranCount,
       claimedResent, resultDropped
     >>

\* disconnect() callback returned by hub.connect() (src/server/machines.ts lines 424-447).
Disconnect ==
  /\ slotConn /= 0
  /\ slotConn' = 0
  /\ slotProg' = "none"
  /\ claimedConn' = 0
  /\ IF intentional THEN
       LET hadJob == ((inFlight /\ jobConn = slotConn) \/ inHeld)
       IN /\ intentional' = FALSE
          /\ graceActive' = FALSE
          /\ timerArmed' = FALSE
          /\ inFlight' = IF inFlight /\ jobConn = slotConn THEN FALSE ELSE inFlight
          /\ inHeld' = FALSE
          /\ settled' = IF hadJob THEN TRUE ELSE settled
          /\ outcome' = IF hadJob /\ ~settled THEN "failed_disconnected" ELSE outcome
          /\ proc' =
               IF hadJob /\ proc = "tracked" THEN "done"
               ELSE WakeProc(proc)
          /\ UNCHANGED deadlineArmed
     ELSE
       LET moved == (inFlight /\ jobConn = slotConn)
       IN /\ intentional' = FALSE
          /\ inFlight' = IF moved THEN FALSE ELSE inFlight
          /\ inHeld' = IF moved THEN TRUE ELSE inHeld
          /\ deadlineArmed' = IF moved THEN TRUE ELSE deadlineArmed
          /\ graceActive' = TRUE
          /\ timerArmed' = TRUE
          /\ proc' = WakeProc(proc)
          /\ UNCHANGED <<settled, outcome>>
  /\ UNCHANGED <<
       nextConn, revoked, jobConn, redispatchConn, claimResuming, resultOnly,
       announced, aborted, everSent, sentCount, reranCount, claimedResent,
       resultDropped
     >>

\* hub.claim(..., [{ runId, phase: "alive" }]) (src/server/machines.ts lines 547-590).
ClaimAlive ==
  /\ slotConn /= 0
  /\ slotProg = "checking"
  /\ everSent
  /\ inHeld
  /\ inHeld' = FALSE
  /\ inFlight' = TRUE
  /\ jobConn' = slotConn
  /\ claimedConn' = slotConn
  /\ resultOnly' = FALSE
  /\ claimResuming' = TRUE
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, proc, redispatchConn, deadlineArmed, announced, aborted,
       settled, outcome, everSent, sentCount, reranCount, claimedResent,
       resultDropped
     >>

ClaimResumeOk ==
  /\ claimResuming
  /\ claimResuming' = FALSE
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, proc, inFlight, inHeld, jobConn, claimedConn, redispatchConn,
       deadlineArmed, resultOnly, announced, aborted, settled, outcome,
       everSent, sentCount, reranCount, claimedResent, resultDropped
     >>

\* .catch() on observer.resuming(..., false) inside claim() (lines 575-587).
ClaimResumeFail ==
  /\ claimResuming
  /\ claimResuming' = FALSE
  /\ IF ~settled THEN
       /\ inFlight' = FALSE
       /\ inHeld' = FALSE
       /\ settled' = TRUE
       /\ outcome' = "failed_agent"
       /\ proc' = IF proc = "tracked" THEN "done" ELSE proc
       /\ IF slotConn /= 0 THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
     ELSE
       UNCHANGED <<inFlight, inHeld, settled, outcome, proc, graceActive, timerArmed>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, intentional, revoked, jobConn, claimedConn,
       redispatchConn, deadlineArmed, resultOnly, announced, aborted, everSent,
       sentCount, reranCount, claimedResent, resultDropped
     >>

\* hub.claim(..., [{ runId, phase: "exited" }]) (src/server/machines.ts lines 565-568).
ClaimExited ==
  /\ slotConn /= 0
  /\ slotProg = "checking"
  /\ everSent
  /\ inHeld
  /\ jobConn' = slotConn
  /\ claimedConn' = slotConn
  /\ resultOnly' = TRUE
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, proc, inFlight, inHeld, redispatchConn, claimResuming,
       deadlineArmed, announced, aborted, settled, outcome, everSent, sentCount,
       reranCount, claimedResent, resultDropped
     >>

\* hub.reportPrograms(..., ready) + synchronous prefix of redispatch() up to line 368
\* (src/server/machines.ts lines 591-602, 334-368, 415-421).
ReportReady ==
  /\ slotConn /= 0
  /\ slotProg = "checking"
  /\ slotProg' = "ready"
  /\ IF intentional THEN
       /\ proc' = WakeProc(proc)
       /\ UNCHANGED <<inHeld, redispatchConn, graceActive, timerArmed>>
     ELSE IF inHeld /\ ~resultOnly THEN
       IF proc = "redispatch_resuming" THEN
         \* job.resuming is already true; job stays in held and redispatch(c2) skips it for now
         UNCHANGED <<proc, inHeld, redispatchConn, graceActive, timerArmed>>
       ELSE
         \* job stays in held while awaiting observer.resuming
         /\ inHeld' = TRUE
         /\ proc' = "redispatch_resuming"
         /\ redispatchConn' = slotConn
         /\ UNCHANGED <<graceActive, timerArmed>>
     ELSE
       /\ proc' = WakeProc(proc)
       /\ IF ~inHeld THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
       /\ UNCHANGED <<inHeld, redispatchConn>>
  /\ UNCHANGED <<
       nextConn, slotConn, intentional, revoked, inFlight, jobConn, claimedConn,
       claimResuming, deadlineArmed, resultOnly, announced, aborted, settled,
       outcome, everSent, sentCount, reranCount, claimedResent, resultDropped
     >>

\* hub.reportPrograms(..., unready) + synchronous body of redispatch() (lines 347-353, 415-421).
ReportNotReady ==
  /\ slotConn /= 0
  /\ slotProg = "checking"
  /\ slotProg' = "not_ready"
  /\ IF ~intentional /\ inHeld /\ ~resultOnly /\ proc /= "redispatch_resuming" THEN
       /\ inHeld' = FALSE
       /\ inFlight' = FALSE
       /\ proc' = "done"
       /\ settled' = TRUE
       /\ outcome' = "failed_not_ready"
       /\ graceActive' = FALSE
       /\ timerArmed' = FALSE
     ELSE
       /\ proc' = WakeProc(proc)
       /\ IF ~intentional /\ ~inHeld THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
       /\ UNCHANGED <<inFlight, inHeld, settled, outcome>>
  /\ UNCHANGED <<
       nextConn, slotConn, intentional, revoked, jobConn, claimedConn,
       redispatchConn, claimResuming, deadlineArmed, resultOnly, announced,
       aborted, everSent, sentCount, reranCount, claimedResent, resultDropped
     >>

\* await job.observer?.resuming(interruptedMs, true) resolves in redispatch()
\* (src/server/machines.ts lines 368, 385-421).
RedispatchResumeOk ==
  /\ proc = "redispatch_resuming"
  /\ IF ~inHeld \/ resultOnly \/ aborted THEN
       /\ redispatchConn' = 0
       /\ proc' = IF settled THEN "done" ELSE "tracked"
       /\ IF slotConn = redispatchConn /\ ~intentional /\ ~inHeld THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
       /\ UNCHANGED <<
            inFlight, inHeld, jobConn, settled, outcome, everSent, sentCount,
            reranCount, claimedResent
          >>
     ELSE IF slotConn /= redispatchConn \/ intentional THEN
       \* Connection changed or stopped while resuming; re-enter redispatch if a new slot is ready
       IF slotConn /= 0 /\ slotProg = "ready" /\ ~intentional THEN
         /\ proc' = "redispatch_resuming"
         /\ redispatchConn' = slotConn
         /\ UNCHANGED <<
              inFlight, inHeld, jobConn, graceActive, timerArmed, settled,
              outcome, everSent, sentCount, reranCount, claimedResent
            >>
       ELSE IF slotConn /= 0 /\ slotProg = "not_ready" /\ ~intentional THEN
         /\ inHeld' = FALSE
         /\ inFlight' = FALSE
         /\ proc' = "done"
         /\ redispatchConn' = 0
         /\ settled' = TRUE
         /\ outcome' = "failed_not_ready"
         /\ graceActive' = FALSE
         /\ timerArmed' = FALSE
         /\ UNCHANGED <<jobConn, everSent, sentCount, reranCount, claimedResent>>
       ELSE
         /\ proc' = "tracked"
         /\ redispatchConn' = 0
         /\ UNCHANGED <<
              inFlight, inHeld, jobConn, graceActive, timerArmed, settled,
              outcome, everSent, sentCount, reranCount, claimedResent
            >>
     ELSE
       /\ inFlight' = TRUE
       /\ inHeld' = FALSE
       /\ jobConn' = slotConn
       /\ proc' = "tracked"
       /\ redispatchConn' = 0
       /\ graceActive' = FALSE
       /\ timerArmed' = FALSE
       /\ everSent' = TRUE
       /\ sentCount' = sentCount + 1
       /\ reranCount' = reranCount + 1
       /\ claimedResent' = (claimedResent \/ (claimedConn /= 0 /\ claimedConn = slotConn))
       /\ UNCHANGED <<settled, outcome>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, intentional, revoked, claimedConn,
       claimResuming, deadlineArmed, resultOnly, announced, aborted,
       resultDropped
     >>

\* await job.observer?.resuming(interruptedMs, true) rejects in redispatch()
\* (src/server/machines.ts lines 369-384, 415-421).
RedispatchResumeFail ==
  /\ proc = "redispatch_resuming"
  /\ redispatchConn' = 0
  /\ IF inHeld /\ ~aborted THEN
       /\ inFlight' = FALSE
       /\ inHeld' = FALSE
       /\ settled' = TRUE
       /\ outcome' = "failed_agent"
       /\ proc' = "done"
       /\ IF slotConn /= 0 THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
     ELSE
       /\ proc' = IF settled THEN "done" ELSE "tracked"
       /\ IF slotConn = redispatchConn /\ ~intentional /\ ~inHeld THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
       /\ UNCHANGED <<inFlight, inHeld, settled, outcome>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, intentional, revoked, jobConn, claimedConn,
       claimResuming, deadlineArmed, resultOnly, announced, aborted, everSent,
       sentCount, reranCount, claimedResent, resultDropped
     >>

\* hub.finish() when a machine posts the finished result of a job
\* (src/server/machines.ts lines 817-827).
FinishRun ==
  /\ ~revoked
  /\ everSent
  /\ ~settled
  /\ ~aborted
  /\ IF inFlight \/ inHeld THEN
       /\ inFlight' = FALSE
       /\ inHeld' = FALSE
       /\ settled' = TRUE
       /\ outcome' = "replied"
       /\ proc' = IF proc = "redispatch_resuming" THEN "redispatch_resuming" ELSE "done"
       /\ IF slotConn /= 0 THEN
            /\ graceActive' = FALSE
            /\ timerArmed' = FALSE
          ELSE
            UNCHANGED <<graceActive, timerArmed>>
       /\ UNCHANGED resultDropped
     ELSE
       /\ ~resultDropped
       /\ resultDropped' = TRUE
       /\ UNCHANGED <<inFlight, inHeld, settled, outcome, proc, graceActive, timerArmed>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, intentional, revoked, jobConn, claimedConn,
       redispatchConn, claimResuming, deadlineArmed, resultOnly, announced,
       aborted, everSent, sentCount, reranCount, claimedResent
     >>

\* expire() timer callback (src/server/machines.ts lines 250-267).
ExpireGrace ==
  /\ timerArmed
  /\ graceActive' = FALSE
  /\ timerArmed' = FALSE
  /\ IF inHeld /\ deadlineArmed THEN
       /\ inHeld' = FALSE
       /\ inFlight' = FALSE
       /\ settled' = TRUE
       /\ outcome' = "failed_disconnected"
       /\ proc' = IF proc = "redispatch_resuming" THEN "redispatch_resuming" ELSE "done"
     ELSE
       /\ proc' = WakeProc(proc)
       /\ UNCHANGED <<inFlight, inHeld, settled, outcome>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, intentional, revoked, jobConn, claimedConn,
       redispatchConn, claimResuming, deadlineArmed, resultOnly, announced,
       aborted, everSent, sentCount, reranCount, claimedResent, resultDropped
     >>

\* scheduler.cancel(runId) -> signal.abort() (src/server/machines.ts lines 668-680).
CancelRun ==
  /\ proc /= "idle"
  /\ ~aborted
  /\ ~settled
  /\ aborted' = TRUE
  /\ IF proc \in {"tracked", "redispatch_resuming"} THEN
       /\ inFlight' = FALSE
       /\ inHeld' = FALSE
       /\ settled' = TRUE
       /\ outcome' = "cancelled"
       /\ proc' = IF proc = "tracked" THEN "done" ELSE "redispatch_resuming"
     ELSE
       /\ proc' = WakeProc(proc)
       /\ UNCHANGED <<inFlight, inHeld, settled, outcome>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, graceActive, timerArmed, intentional,
       revoked, jobConn, claimedConn, redispatchConn, claimResuming,
       deadlineArmed, resultOnly, announced, everSent, sentCount, reranCount,
       claimedResent, resultDropped
     >>

\* bridge.cancel(machineId) on local machine stop / sign-out:
\* machines.markStopped(machineId) + scheduler.cancelMachine(machineId)
\* (src/server/app.ts lines 311-314, src/server/machines.ts lines 618-630).
StopLocalMachine ==
  /\ slotConn /= 0
  /\ ~intentional
  /\ intentional' = TRUE
  /\ graceActive' = FALSE
  /\ timerArmed' = FALSE
  /\ IF proc /= "idle" /\ ~aborted /\ ~settled THEN
       /\ aborted' = TRUE
       /\ IF proc \in {"tracked", "redispatch_resuming"} THEN
            /\ inFlight' = FALSE
            /\ inHeld' = FALSE
            /\ settled' = TRUE
            /\ outcome' = "cancelled"
            /\ proc' = IF proc = "tracked" THEN "done" ELSE "redispatch_resuming"
          ELSE
            /\ proc' = WakeProc(proc)
            /\ UNCHANGED <<inFlight, inHeld, settled, outcome>>
     ELSE
       UNCHANGED <<proc, inFlight, inHeld, aborted, settled, outcome>>
  /\ UNCHANGED <<
       nextConn, slotConn, slotProg, revoked, jobConn, claimedConn,
       redispatchConn, claimResuming, deadlineArmed, resultOnly, announced,
       everSent, sentCount, reranCount, claimedResent, resultDropped
     >>

\* DELETE /api/machines/:id -> machines.drop(machineId) (src/server/machines.ts lines 604-615).
RevokeMachine ==
  /\ ~revoked
  /\ revoked' = TRUE
  /\ intentional' = FALSE
  /\ slotConn' = 0
  /\ slotProg' = "none"
  /\ claimedConn' = 0
  /\ graceActive' = FALSE
  /\ timerArmed' = FALSE
  /\ IF inFlight \/ inHeld THEN
       /\ inFlight' = FALSE
       /\ inHeld' = FALSE
       /\ settled' = TRUE
       /\ outcome' = "failed_revoked"
       /\ proc' = IF proc = "redispatch_resuming" THEN "redispatch_resuming" ELSE "done"
     ELSE
       /\ proc' = WakeProc(proc)
       /\ UNCHANGED <<inFlight, inHeld, settled, outcome>>
  /\ UNCHANGED <<
       nextConn, jobConn, redispatchConn, claimResuming, deadlineArmed,
       resultOnly, announced, aborted, everSent, sentCount, reranCount,
       claimedResent, resultDropped
     >>

Done ==
  /\ (proc = "idle" \/ (settled = TRUE /\ proc = "done"))
  /\ UNCHANGED vars

Next ==
  \/ DispatchFresh
  \/ AdoptStarted
  \/ DispatchStep
  \/ DispatchResumeOk
  \/ DispatchResumeFail
  \/ Connect
  \/ Disconnect
  \/ ClaimAlive
  \/ ClaimResumeOk
  \/ ClaimResumeFail
  \/ ClaimExited
  \/ ReportReady
  \/ ReportNotReady
  \/ RedispatchResumeOk
  \/ RedispatchResumeFail
  \/ FinishRun
  \/ ExpireGrace
  \/ CancelRun
  \/ StopLocalMachine
  \/ RevokeMachine
  \/ Done

\* 1. A run is never in both inFlight and held at the same time.
ExclusiveTracking ==
  ~(inFlight /\ inHeld)

\* 2. A run is sent at most once unless redispatch reran it, and never resent on a connection that claimed it.
NoDuplicateOrClaimedSend ==
  /\ sentCount <= 1 + reranCount
  /\ ~claimedResent

\* 3. Every run in inFlight sits on the machine's currently open connection.
InFlightOnLiveSocket ==
  inFlight => (slotConn /= 0 /\ jobConn = slotConn)

\* 4. An active run that was already sent to a machine never rejects its result POST with 404.
NoDroppedResult ==
  ~resultDropped

\* 5. Once a run has settled or been cancelled, no ghost entry remains in inFlight or held.
NoGhostAfterSettle ==
  settled => (~inFlight /\ ~inHeld)

\* 6. Every unsettled run sitting in held has an armed expiry timer and is never left idle in held while the machine is ready.
NoStrandedHeldRun ==
  (inHeld /\ ~settled /\ proc = "tracked")
    => /\ timerArmed
       /\ ~(~resultOnly /\ slotConn /= 0 /\ ~intentional /\ slotProg = "ready")

====
