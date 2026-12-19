type Vars = {
	mMode: string;
	mRevoked: boolean;
	mConn: number;
	mProg: string;
	mGraceActive: boolean;
	mWakeable: boolean;
	outboxState: string;
	rStatus: string;
	rHolder: number;
	rEpoch: number;
	rCancelReq: boolean;
	rReranPending: boolean;
	roomStatus: string;
	roomOutcome: string;
	pullPhase: string;
	hbPhase: string;
	violation: string;
};

export const title =
	"Pupa DurableRunCoordinator machine lifecycle and multi-gateway fencing";

export const colors = {
	Idle: "teal",
	Queued: "blue",
	Leased: "purple",
	Waiting: "orange",
	Settling: "yellow",
	Finished: "tan",
};

export const group = (v: Vars) => {
	if (v.rStatus === "finished" || v.roomStatus === "finished")
		return "Finished";
	if (v.rStatus === "none" && v.outboxState === "none") return "Idle";
	if (v.rStatus === "leased") return "Leased";
	if (v.rStatus === "waiting") return "Waiting";
	if (v.rStatus === "settling") return "Settling";
	return "Queued";
};

export const state = (v: Vars) => {
	const mode = v.mMode === "legacy" ? "legacy" : "pull";
	const conn = v.mRevoked
		? "revoked"
		: v.mConn === 0
			? v.mGraceActive
				? "offline in grace"
				: v.mWakeable
					? "asleep, wakeable"
					: "offline"
			: v.mProg === "ready"
				? `conn ${v.mConn} ready`
				: v.mProg === "not_ready"
					? `conn ${v.mConn} unready`
					: `conn ${v.mConn} checking`;

	switch (v.violation) {
		case "stale_disconnect":
			return `Stale disconnect overwrote or killed live run (${mode}, ${conn})`;
		case "claimed_resent":
			return `Claimed run resent (${mode}, ${conn})`;
		case "dup_dispatch":
			return `Duplicate run dispatched (${mode}, ${conn})`;
		case "repeated_full_restart":
			return `Second full restart dispatched (${mode}, ${conn})`;
		case "dispatched_cancelled":
			return `Cancelled run dispatched (${mode}, ${conn})`;
		case "dispatched_stopped":
			return `Stopped machine received run (${mode}, ${conn})`;
		case "zombie_write":
			return `Stale write accepted (${mode}, ${conn})`;
		case "result_dropped":
			return `Live result rejected 404 (${mode}, ${conn})`;
		case "cancel_overridden":
			return `Cancelled run settled as ${v.roomOutcome} (${mode})`;
		case "post_finish_event":
			return `Post-finish recovery event appended (${mode})`;
		default:
			break;
	}

	if (v.rStatus === "finished") {
		return `Finished (${v.roomOutcome})`;
	}
	if (v.rStatus === "none") {
		return v.outboxState === "pending"
			? `Queued in outbox (${mode}, ${conn})`
			: `No run (${mode}, ${conn})`;
	}
	const cancelTag = v.rCancelReq ? ", cancelling" : "";
	if (v.rStatus === "leased") {
		const phase =
			v.pullPhase === "claimed"
				? " preparing"
				: v.pullPhase === "started"
					? " awaiting dispatch"
					: "";
		return `Leased ep ${v.rEpoch} on conn ${v.rHolder}${phase}${cancelTag} (${mode}, ${conn})`;
	}
	if (v.rStatus === "waiting") {
		return v.rReranPending
			? `Waiting for rerun${cancelTag} (${mode}, ${conn})`
			: `Waiting in grace${cancelTag} (${mode}, ${conn})`;
	}
	if (v.rStatus === "settling") {
		return `Settling exited run${cancelTag} (${mode}, ${conn})`;
	}
	return `Queued in DB${cancelTag} (${mode}, ${conn})`;
};

export const step = (action: string, from: Vars, to: Vars) => {
	switch (action) {
		case "EnqueueRun":
			return "user @mentions agent";
		case "OutboxDrainBegin":
			return "outbox materializes durable run";
		case "OutboxDrainFinish":
			return "outbox finishes offline/grace check";
		case "AdoptStarted":
			return "server restarts and adopts started run";
		case "PullRegisterBegin":
			return `pull machine registers conn ${to.mConn}`;
		case "PullHeartbeatBegin":
			return to.violation === "stop_resurrect"
				? "in-flight heartbeat resurrects stopped machine"
				: "pull machine sends heartbeat";
		case "HeartbeatApply":
			if (
				from.hbPhase === "omit_drop" &&
				from.rStatus !== "finished" &&
				to.rStatus === "finished"
			) {
				return "server closes the omitted dispatch without repeating it";
			}
			return "coordinator applies heartbeat run state";
		case "HeartbeatAppendResumed":
			return to.violation === "post_finish_event"
				? "heartbeat appends resumed after finish"
				: "heartbeat appends resumed note";
		case "LegacyConnect":
			return `legacy SSE opens conn ${to.mConn}`;
		case "LegacyClaimBegin":
			return "legacy SSE claims held run";
		case "LegacyReportProgramsBegin":
			return "legacy SSE reports programs";
		case "LegacyTouch":
			return "legacy SSE refreshes lease";
		case "ClosePull":
			return "pull long-poll closes between requests";
		case "PullClaim":
			return to.rStatus === "leased"
				? `pull claims run (epoch ${to.rEpoch})`
				: "pull checks run eligibility";
		case "PullBuildStart":
			return "gateway builds prompt and records run start";
		case "PullStopRepeatedRestart":
			return "gateway fails run after repeated full restart";
		case "PullDispatch":
			return "gateway marks job dispatched and returns it";
		case "PullAbortBeforeDispatch":
			return "pull request aborts before dispatch mark";
		case "PullAbortAfterDispatch":
			return "pull request aborts before restart note and rolls back restart";
		case "PullNoteRestart":
			return to.violation === "post_finish_event"
				? "restart note appended after finish"
				: "gateway appends restart note and delivers job";
		case "DisconnectBegin":
			return "machine disconnects and enters grace";
		case "DisconnectApply":
			return to.violation === "stale_disconnect"
				? "stale disconnect overwrites newer connection's run"
				: "disconnect moves leased run to waiting";
		case "JobExitsOnMachine":
			return "agent process exits on machine";
		case "RecordSteps":
			return "machine posts progress steps";
		case "FinishBegin":
			return to.violation === "result_dropped"
				? "machine posts result (rejected 404)"
				: "machine starts result settlement";
		case "FinishApply":
			return to.violation === "zombie_write"
				? "stale machine finishes rerun"
				: to.violation === "result_dropped"
					? "result settlement rejected 404"
					: "result settles in room transaction";
		case "TickLeaseTtl":
			return "lease TTL elapses";
		case "TickRunGrace":
			return "preserved run grace deadline elapses";
		case "TickGrace":
			return "grace deadline elapses";
		case "ReconcileBegin":
			return "sweeper snapshots expired or offline run";
		case "ReconcileApply":
			return "sweeper commits lease or grace transition";
		case "CancelRunBegin":
			return "user presses stop";
		case "CancelRunSettle":
			return "cancel settles run as cancelled";
		case "RevokeMachine":
			return "owner revokes machine";
		case "Done":
			return null;
		default:
			return action;
	}
};
