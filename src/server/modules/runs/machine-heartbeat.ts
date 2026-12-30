import type {
	MachineId,
	RunId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	MachineHeartbeatRequest,
	MachineHeartbeatResponse,
} from "../../../../packages/contract/src/machine-api.ts";
import type { OwnerCommands } from "../../owner-command-runs.ts";
import type { MachineStateRecord } from "../../store.ts";
import type { MachinePresence, SessionLoss } from "./machine-presence.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext, wakeMachine } from "./run-context.ts";
import {
	aborted,
	machineDisconnected,
	machineLost,
	machineNameOf,
	type RunTransitions,
} from "./run-transitions.ts";

export interface HeartbeatReply extends MachineHeartbeatResponse {
	sessionExpired?: true;
}

type RunReport = MachineHeartbeatRequest["runs"][number];

/** One heartbeat, as the steps below need it. */
interface Beat {
	machineId: MachineId;
	body: MachineHeartbeatRequest;
	atMs: number;
	/** The machine as it was before this heartbeat. */
	before: MachineStateRecord;
}

/** True while the machine may go on with the run it reports. */
function isCurrent(
	run: DurableRunRecord | undefined,
	report: RunReport,
): run is DurableRunRecord {
	return (
		run !== undefined &&
		run.status !== "finished" &&
		!run.cancelRequested &&
		(run.leaseEpoch === 0 || run.leaseEpoch === report.epoch)
	);
}

function lastSeenMs({ atMs, before }: Beat): number {
	return before.lastSeenAt === null ? atMs : Date.parse(before.lastSeenAt);
}

/**
 * Compares what a machine says it runs with what the server expects. A revoked
 * machine gets no reply.
 */
export function createMachineHeartbeats(
	{ store, eventStream, graceMs, machineLeaseTtlMs, now }: RunContext,
	{
		presence,
		transitions,
		queueOwed,
		drainOutbox,
	}: {
		presence: MachinePresence;
		transitions: RunTransitions;
		queueOwed: OwnerCommands["queueOwed"];
		drainOutbox: () => Promise<void>;
	},
): (
	machineId: MachineId,
	body: MachineHeartbeatRequest,
) => Promise<HeartbeatReply | undefined> {
	const { settle } = transitions;

	function replyWith(reply: Partial<HeartbeatReply>): HeartbeatReply {
		return {
			replaced: false,
			hurry: false,
			leaseTtlMs: machineLeaseTtlMs,
			keepRunIds: [],
			abortRunIds: [],
			...reply,
		};
	}

	function replyToLost(loss: SessionLoss): HeartbeatReply | undefined {
		switch (loss) {
			case "revoked":
				return undefined;
			case "replaced":
				return replyWith({ replaced: true });
			case "expired":
				return replyWith({ sessionExpired: true });
			default: {
				const _exhaustive: never = loss;
				return _exhaustive;
			}
		}
	}

	/** Until when a finished agent may still hand in its result. */
	function resultDeadline(
		run: DurableRunRecord,
		{ body, atMs, before }: Beat,
	): string | null {
		const isOurs =
			run.leaseHolder === body.connectionId &&
			(run.status === "leased" || run.status === "settling");
		if (isOurs || run.graceDeadline !== null) return run.graceDeadline;
		if (before.graceUntil !== null) return before.graceUntil;
		return body.register === true ? isoAt(atMs + graceMs) : null;
	}

	/** The lease goes to the connection that reports the run. */
	async function keep(
		run: DurableRunRecord,
		report: RunReport,
		beat: Beat,
	): Promise<boolean> {
		const { body, atMs } = beat;
		const kept = await store.renewDurableRunLease({
			runId: run.id,
			epoch: run.leaseEpoch,
			leaseHolder: body.connectionId,
			leaseExpiresAt: isoAt(atMs + machineLeaseTtlMs),
			reranPending: false,
			requireConnectionId: body.connectionId,
			updatedAt: isoAt(atMs),
			...(report.phase === "exited"
				? { status: "settling", graceDeadline: resultDeadline(run, beat) }
				: { status: "leased", graceSince: null, graceDeadline: null }),
		});
		if (kept === undefined) return false;
		if (report.phase !== "exited" && run.status === "waiting") {
			const sinceMs =
				run.graceSince === null ? lastSeenMs(beat) : Date.parse(run.graceSince);
			await transitions.resume(run, Math.max(0, atMs - sinceMs));
		}
		return true;
	}

	async function answerReport(
		run: DurableRunRecord | undefined,
		report: RunReport,
		beat: Beat,
	): Promise<"keep" | "abort" | "later" | { loss: SessionLoss }> {
		if (isCurrent(run, report)) {
			if (await keep(run, report, beat)) return "keep";
			const loss = await presence.lossOf(
				beat.machineId,
				beat.body.connectionId,
			);
			if (loss !== undefined) return { loss };
			// Something else moved the run. The next heartbeat sees where to.
			if (isCurrent(await store.durableRun(report.runId), report)) {
				return "later";
			}
		}
		await transitions.settleIfCancelled(report.runId);
		return "abort";
	}

	function endOmitted(run: DurableRunRecord, { body }: Beat): Promise<boolean> {
		return settle(run, machineDisconnected(machineNameOf(run)), {
			epoch: run.leaseEpoch,
			ifExpired: { kind: "omitted", connectionId: body.connectionId },
		});
	}

	/** A run was sent to this connection, which does not speak of it. */
	function isOmitted(run: DurableRunRecord, { body, atMs }: Beat): boolean {
		return (
			run.status === "leased" &&
			run.leaseHolder === body.connectionId &&
			run.startedAt !== null &&
			run.dispatchedAt !== null &&
			atMs - Date.parse(run.dispatchedAt) >=
				Math.floor((machineLeaseTtlMs * 2) / 3)
		);
	}

	/** A machine that is back does not have this run. */
	async function placeAbsent(
		run: DurableRunRecord,
		beat: Beat,
	): Promise<SessionLoss | undefined> {
		const { machineId, body, atMs } = beat;
		const at = isoAt(atMs);
		const epoch = run.leaseEpoch;
		if (run.cancelRequested) {
			await settle(run, aborted);
			return undefined;
		}
		if (run.graceDeadline !== null && Date.parse(run.graceDeadline) <= atMs) {
			if (run.status === "settling") {
				await settle(run, machineDisconnected(machineNameOf(run)), {
					epoch,
					ifExpired: { kind: "settling", at },
				});
			} else if (run.status !== "leased") {
				await settle(run, machineLost(run), {
					epoch,
					ifExpired: { kind: "grace", at },
				});
			}
			return undefined;
		}
		if (
			run.startedAt === null ||
			run.leaseHolder === body.connectionId ||
			run.status === "settling"
		) {
			return undefined;
		}
		if (run.dispatchedAt !== null) {
			await endOmitted(run, beat);
			return undefined;
		}
		const since = run.graceSince ?? isoAt(lastSeenMs(beat));
		const deadline = run.graceDeadline ?? isoAt(lastSeenMs(beat) + graceMs);
		if (Date.parse(deadline) <= atMs) {
			await settle(run, machineDisconnected(machineNameOf(run)), { epoch });
			return undefined;
		}
		// The machine never got it, so its next pull may start it again.
		const queued = await store.renewDurableRunLease({
			runId: run.id,
			epoch,
			leaseHolder: body.connectionId,
			leaseExpiresAt: null,
			status: "waiting",
			requireUndispatched: true,
			reranPending: true,
			graceSince: since,
			graceDeadline: deadline,
			requireConnectionId: body.connectionId,
			updatedAt: at,
		});
		return queued === undefined
			? presence.lossOf(machineId, body.connectionId)
			: undefined;
	}

	return async function heartbeat(machineId, body) {
		const atMs = now();
		const before = await store.machineState(machineId);
		if (before === undefined) return undefined;
		const accepted = await store.heartbeatMachine({
			id: machineId,
			connectionId: body.connectionId,
			register: body.register,
			contractVersion: body.contractVersion,
			programs: body.programs,
			mounts: body.mounts,
			at: isoAt(atMs),
		});
		if (accepted === null) return undefined;
		if (accepted.replaced) return replyToLost("replaced");
		if (accepted.expired === true) return replyToLost("expired");
		if (accepted.previousConnectionId !== null) {
			await eventStream.publishControl({
				kind: "machine.replaced",
				machineId,
				connectionId: accepted.previousConnectionId,
			});
		}

		if (body.register === true) await queueOwed(machineId);
		if (body.programs !== undefined) await drainOutbox();

		const beat: Beat = { machineId, body, atMs, before };
		const runs = await store.durableRunsOfMachine(machineId);
		const keepRunIds: RunId[] = [];
		const abortRunIds: RunId[] = [];
		for (const report of body.runs) {
			const run = runs.find(({ id }) => id === report.runId);
			const answer = await answerReport(run, report, beat);
			if (typeof answer === "object") return replyToLost(answer.loss);
			if (answer === "keep") keepRunIds.push(report.runId);
			if (answer === "abort") abortRunIds.push(report.runId);
		}

		const reported = new Set(body.runs.map(({ runId }) => runId));
		const absent = runs.filter(({ id }) => !reported.has(id));
		if ((await store.machineState(machineId)) !== undefined) {
			for (const run of absent) {
				if (isOmitted(run, beat)) await endOmitted(run, beat);
			}
		}
		const isBack = body.register === true;
		if (isBack || body.programs !== undefined) {
			for (const run of absent) {
				if (run.status === "finished") continue;
				const loss = await placeAbsent(run, beat);
				if (loss !== undefined) return replyToLost(loss);
			}
		}

		const requeued = isBack
			? await store.requeueRunningWorkspaceSyncs(machineId, isoAt(atMs))
			: 0;
		if (requeued > 0 || (body.programs !== undefined && runs.length > 0)) {
			await wakeMachine(eventStream, machineId);
		}
		return replyWith({ hurry: accepted.hurry, keepRunIds, abortRunIds });
	};
}
