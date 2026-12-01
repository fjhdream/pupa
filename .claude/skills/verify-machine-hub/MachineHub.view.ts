type Vars = {
	revoked: boolean;
	slotConn: number;
	timerArmed: boolean;
	intentional: boolean;
	slotProg: string;
	resultDropped: boolean;
	settled: boolean;
	inFlight: boolean;
	inHeld: boolean;
	outcome: string;
	proc: string;
	jobConn: number;
	resultOnly: boolean;
};

export const title = "Pupa MachineHub run lifecycle and recovery";

export const colors = {
	Idle: "teal",
	Queued: "blue",
	Running: "purple",
	Held: "orange",
	Settled: "tan",
};

export const group = (v: Vars) => {
	if (v.settled) return "Settled";
	if (v.proc === "idle") return "Idle";
	if (v.inFlight) return "Running";
	if (v.inHeld || v.proc === "redispatch_resuming") return "Held";
	return "Queued";
};

export const state = (v: Vars) => {
	const conn = v.revoked
		? "machine revoked"
		: v.slotConn === 0
			? v.timerArmed
				? "offline in grace"
				: "offline"
			: v.intentional
				? `conn ${v.slotConn} stopping`
				: v.slotProg === "ready"
					? `conn ${v.slotConn} ready`
					: v.slotProg === "not_ready"
						? `conn ${v.slotConn} unready`
						: `conn ${v.slotConn} checking`;
	if (v.resultDropped && !v.settled) {
		return `Result 404 dropped (${conn})`;
	}
	if (v.settled) {
		if (v.inFlight || v.inHeld) {
			return `Settled (${v.outcome}) with ghost in ${v.inHeld ? "held" : "inFlight"}`;
		}
		return `Settled (${v.outcome})`;
	}
	if (v.proc === "idle") return `No run (${conn})`;
	if (v.inFlight) return `Run inFlight on conn ${v.jobConn} (${conn})`;
	if (v.inHeld) {
		return v.resultOnly
			? `Run held for result (${conn})`
			: `Run held for recovery (${conn})`;
	}
	if (v.proc === "redispatch_resuming") {
		return `Resuming held run off-map (${conn})`;
	}
	return `Run waiting in dispatch (${conn})`;
};

export const step = (action: string, _from: Vars, to: Vars) => {
	switch (action) {
		case "DispatchFresh":
			return "user @mentions agent";
		case "AdoptStarted":
			return "server restarts and adopts started run";
		case "DispatchStep":
			return "dispatch loop advances";
		case "DispatchResumeOk":
			return "queued run finishes resume write";
		case "DispatchResumeFail":
			return "queued run fails resume write";
		case "Connect":
			return `machine opens conn ${to.slotConn}`;
		case "Disconnect":
			return "machine stream closes";
		case "ClaimAlive":
			return "machine claims surviving run";
		case "ClaimResumeOk":
			return "reattached run finishes resume write";
		case "ClaimResumeFail":
			return "reattached run fails resume write";
		case "ClaimExited":
			return "machine claims exited run";
		case "ReportReady":
			return "machine reports program ready";
		case "ReportNotReady":
			return "machine reports program unready";
		case "RedispatchResumeOk":
			return "redispatch finishes resume write";
		case "RedispatchResumeFail":
			return "redispatch fails resume write";
		case "FinishRun":
			return to.resultDropped
				? "machine posts result (404 dropped)"
				: "machine posts result";
		case "ExpireGrace":
			return "grace deadline expires";
		case "CancelRun":
			return "user stops run";
		case "StopLocalMachine":
			return "owner signs out and stops local machine";
		case "RevokeMachine":
			return "owner revokes machine";
		case "Done":
			return null;
		default:
			return action;
	}
};
