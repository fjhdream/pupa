import {
	type RunnerKind,
	runnerOrder,
} from "../../../../packages/contract/src/events.ts";
import type {
	MachineConnectionId,
	MachineId,
	RunId,
} from "../../../../packages/contract/src/ids.ts";
import { needsAttachmentVersionCheck } from "../../../../packages/contract/src/images.ts";
import type { MachineJob } from "../../../../packages/contract/src/machine-api.ts";
import {
	admissionOf,
	programsFromReport,
} from "../../../../packages/contract/src/programs.ts";
import {
	type Version,
	versionOf,
} from "../../../../packages/contract/src/version.ts";
import type { MachinePrograms } from "../../../../packages/contract/src/web-api.ts";
import type { MachineJobs } from "./machine-jobs.ts";
import {
	type MachinePresence,
	type SessionLoss,
	sessionLoss,
} from "./machine-presence.ts";
import type { DurableRunRecord } from "./rows.ts";
import { isoAt, type RunContext, wakeMachine } from "./run-context.ts";
import {
	aborted,
	agentFailed,
	failedWith,
	machineDisconnected,
	missingParticipant,
	type RunTransitions,
} from "./run-transitions.ts";

const maxBatchChars = 8 * 1024 * 1024 - 64 * 1024;

export interface PulledJobs {
	jobs: MachineJob[];
	abortRunIds: RunId[];
}

export type JobsOutcome = PulledJobs | { loss: SessionLoss };

interface Session {
	machineId: MachineId;
	machineName: string;
	connectionId: MachineConnectionId;
	contract: Version;
	/** Aborted once the machine no longer listens for the answer. */
	signal?: AbortSignal;
	/** The runs claimed for this answer, which it keeps until they are sent. */
	claimed: Set<DurableRunRecord>;
}

interface PreparedJob {
	run: DurableRunRecord;
	job: MachineJob;
	/** True when the run starts again from the beginning. */
	isRestart: boolean;
}

/** Hands the runs that wait for a machine to one of its pulls. */
export function createMachineDispatch(
	{
		store,
		rooms,
		eventStream,
		log,
		stopping,
		graceMs,
		machineLeaseTtlMs,
		now,
	}: RunContext,
	{
		presence,
		transitions,
		machineJobs,
	}: {
		presence: MachinePresence;
		transitions: RunTransitions;
		machineJobs: MachineJobs;
	},
) {
	const { settle } = transitions;

	/** Gives a run back that the machine will not hear of. */
	async function release(
		{ connectionId, machineId, claimed }: Session,
		run: DurableRunRecord,
		{ undoRestart = false }: { undoRestart?: boolean } = {},
	): Promise<void> {
		claimed.delete(run);
		const latest = await store.durableRun(run.id);
		if (latest === undefined || latest.status === "finished") return;
		if (latest.cancelRequested) {
			await settle(latest, aborted);
			return;
		}
		const isUnsent =
			latest.status === "leased" ||
			(latest.status === "waiting" &&
				!latest.reranPending &&
				(latest.dispatchedAt === null || undoRestart));
		if (
			latest.leaseHolder !== connectionId ||
			latest.leaseEpoch !== run.leaseEpoch ||
			!isUnsent
		) {
			return;
		}
		const atMs = now();
		if (latest.startedAt !== null) {
			await store.renewDurableRunLease({
				runId: run.id,
				epoch: run.leaseEpoch,
				leaseExpiresAt: null,
				status: "waiting",
				reranPending: true,
				graceSince: latest.graceSince ?? run.graceSince ?? isoAt(atMs),
				graceDeadline:
					latest.graceDeadline ?? run.graceDeadline ?? isoAt(atMs + graceMs),
				dispatchedAt: null,
				...(undoRestart ? { fullRestarts: 0 } : {}),
				expectedLeaseHolder: connectionId,
				updatedAt: isoAt(atMs),
			});
		} else if (latest.status === "leased") {
			await store.releaseDroppedMachineRun({
				runId: run.id,
				epoch: run.leaseEpoch,
				connectionId,
				updatedAt: isoAt(atMs),
			});
		}
		await wakeMachine(eventStream, machineId);
	}

	/** Ends the runs that this machine cannot take as it is now. */
	async function refuse(
		run: DurableRunRecord,
		{ machineName, contract }: Session,
		programs: MachinePrograms,
	): Promise<void> {
		const isClaimable =
			run.status === "queued" ||
			(run.status === "waiting" &&
				(run.reranPending || run.startedAt === null));
		if (run.cancelRequested || !isClaimable) return;
		const at = { epoch: run.leaseEpoch };
		const admission = admissionOf(
			machineName,
			run.runner,
			"online",
			programs[run.runner],
		);
		if (admission.kind !== "ready") {
			const { problem, runner, hint } = admission;
			await settle(
				run,
				failedWith({
					reason: "machine-not-ready",
					machineName: admission.machineName,
					runner,
					state: admission.kind,
					...(problem === undefined ? {} : { problem }),
					hint,
				}),
				at,
			);
			return;
		}
		if (!needsAttachmentVersionCheck(contract)) return;
		const detail = await machineJobs.attachmentBlock(
			run,
			contract,
			machineName,
		);
		if (detail !== undefined) await settle(run, agentFailed(detail), at);
	}

	async function start(
		session: Session,
		run: DurableRunRecord,
	): Promise<MachineJob | undefined> {
		const at = { epoch: run.leaseEpoch };
		const started = await machineJobs.start(run, session);
		switch (started.kind) {
			case "ready":
				log.info("run.started", {
					deliveryId: run.deliveryId,
					runId: run.id,
					epoch: run.leaseEpoch,
				});
				return started.job;
			case "finished":
				return undefined;
			case "missing":
				await settle(run, missingParticipant, at);
				return undefined;
			case "unsupported":
				await settle(run, agentFailed(started.detail), at);
				return undefined;
			case "restarted":
				await stopRestarting(session, run);
				return undefined;
			case "fenced":
				await release(session, run);
				return undefined;
			default: {
				const _exhaustive: never = started;
				return _exhaustive;
			}
		}
	}

	/** A run starts over once. After that it ends, and needs no second card. */
	async function stopRestarting(
		{ machineName }: Session,
		run: DurableRunRecord,
	): Promise<void> {
		await settle(run, machineDisconnected(machineName), {
			epoch: run.leaseEpoch,
			recoveryCard: false,
		});
	}

	/** Claims runs one at a time, as long as their jobs fit into one answer. */
	async function prepare(
		session: Session,
		readyRunners: readonly RunnerKind[],
		freeSlots: number,
		charsUsed: number,
	): Promise<PreparedJob[]> {
		const { machineId, connectionId, contract, signal, claimed } = session;
		const prepared: PreparedJob[] = [];
		const seen = new Set<RunId>();
		let usedChars = charsUsed;
		while (prepared.length < freeSlots && !signal?.aborted) {
			const [candidate] = await store.peekClaimableMachineRuns({
				machineId,
				readyRunners,
				limit: 1,
				nowIso: isoAt(now()),
			});
			if (candidate === undefined || seen.has(candidate.id)) break;
			seen.add(candidate.id);
			if (prepared.length > 0) {
				const size = await machineJobs.sizeOf(candidate, contract);
				if (size !== undefined && usedChars + size + 1 >= maxBatchChars) break;
			}
			if (signal?.aborted) break;
			const claimMs = now();
			const [run] = await store.claimMachineRuns({
				machineId,
				connectionId,
				readyRunners,
				limit: 1,
				onlyRunId: candidate.id,
				nowIso: isoAt(claimMs),
				leaseExpiresAtIso: isoAt(claimMs + machineLeaseTtlMs),
			});
			if (run === undefined) continue;
			claimed.add(run);
			if (signal?.aborted) {
				await release(session, run);
				break;
			}
			let job: MachineJob | undefined;
			try {
				job = await start(session, run);
			} catch (error) {
				await giveUp(session, run, error);
				if (prepared.length === 0) throw error;
				break;
			}
			if (job === undefined) {
				claimed.delete(run);
				continue;
			}
			usedChars += JSON.stringify(job).length + 1;
			prepared.push({ run, job, isRestart: run.startedAt !== null });
		}
		return prepared;
	}

	/** One run that cannot be sent must not take the others with it. */
	async function giveUp(
		session: Session,
		run: DurableRunRecord,
		error: unknown,
		undoRestart = false,
	): Promise<void> {
		log.error("machine.job_failed", {
			deliveryId: run.deliveryId,
			runId: run.id,
			error,
		});
		// Its lease runs out when even this fails, and then the sweep takes it.
		await release(session, run, { undoRestart }).catch(() => undefined);
	}

	/** Marks a run that starts over as sent, and says so in its room. */
	async function noteDispatchedRestart(
		{ machineId, connectionId, signal }: Session,
		run: DurableRunRecord,
	): Promise<"noted" | "finished" | "unsent"> {
		const noted = await rooms.withRoom(run.deliveryId, (room) =>
			room.transaction(async () => {
				if (signal?.aborted) return "unsent";
				const shown = room.state().runs.get(run.id)?.status.kind;
				if (shown === undefined || shown === "finished") return "finished";
				const latest = await store.durableRun(run.id);
				if (latest === undefined || latest.status === "finished") {
					return "finished";
				}
				const loss = await presence.lossOf(machineId, connectionId);
				if (latest.cancelRequested || loss !== undefined) return "unsent";
				const atMs = now();
				const stamped = await store.renewDurableRunLease({
					runId: run.id,
					epoch: run.leaseEpoch,
					leaseExpiresAt: isoAt(atMs + machineLeaseTtlMs),
					expectedStatus: "leased",
					expectedLeaseHolder: connectionId,
					requireConnectionId: connectionId,
					dispatchedAt: isoAt(atMs),
					updatedAt: isoAt(atMs),
				});
				if (stamped === undefined) return "unsent";
				const waitedMs =
					run.graceSince === null ? 0 : atMs - Date.parse(run.graceSince);
				await room.append([
					{ kind: "run.recovering", runId: run.id },
					{
						kind: "run.resumed",
						runId: run.id,
						interruptedMs: Math.max(0, waitedMs),
						reran: true,
					},
				]);
				return "noted";
			}),
		);
		return noted ?? "finished";
	}

	/** True when the job goes out with this answer. */
	async function send(
		session: Session,
		{ run, isRestart }: PreparedJob,
	): Promise<boolean> {
		const { signal } = session;
		if (signal?.aborted) {
			await release(session, run, { undoRestart: isRestart });
			return false;
		}
		if (!isRestart) return true;
		const noted = await noteDispatchedRestart(session, run);
		if (noted === "finished") return false;
		if (noted === "unsent") {
			await release(session, run, { undoRestart: true });
			return false;
		}
		if (!signal?.aborted) return true;
		// The room already says that it started over, so that still counts.
		await release(session, run);
		return false;
	}

	async function dispatch(
		session: Session,
		prepared: readonly PreparedJob[],
	): Promise<MachineJob[]> {
		if (prepared.length === 0) return [];
		const { connectionId, signal, claimed } = session;
		if (signal?.aborted) {
			for (const { run } of prepared) {
				await release(session, run);
			}
			return [];
		}
		const atMs = now();
		const marked = await store.markMachineRunsDispatched({
			runs: prepared.map(({ run, isRestart }) => ({
				runId: run.id,
				epoch: run.leaseEpoch,
				restarting: isRestart,
			})),
			connectionId,
			dispatchedAt: isoAt(atMs),
			leaseExpiresAt: isoAt(atMs + machineLeaseTtlMs),
		});
		const jobs: MachineJob[] = [];
		const failures: unknown[] = [];
		for (const item of prepared) {
			const { run, job, isRestart } = item;
			try {
				if (marked.has(run.id)) {
					if (await send(session, item)) jobs.push(job);
				} else if (isRestart && (await hasUsedRestart(session, run))) {
					claimed.delete(run);
					await stopRestarting(session, run);
				} else {
					await release(session, run);
				}
			} catch (error) {
				failures.push(error);
				await giveUp(session, run, error, isRestart);
			}
		}
		if (jobs.length === 0 && failures.length > 0) throw failures[0];
		return jobs;
	}

	async function hasUsedRestart(
		{ connectionId }: Session,
		run: DurableRunRecord,
	): Promise<boolean> {
		const latest = await store.durableRun(run.id);
		return (
			latest?.status === "leased" &&
			latest.leaseHolder === connectionId &&
			latest.leaseEpoch === run.leaseEpoch &&
			latest.fullRestarts > 0 &&
			!latest.cancelRequested
		);
	}

	/** Keeps the machine and its claimed runs alive while jobs are prepared. */
	function keepAlive({
		machineId,
		connectionId,
		signal,
		claimed,
	}: Session): () => void {
		const renewing = setInterval(
			() => {
				if (stopping.aborted || signal?.aborted || claimed.size === 0) return;
				const atMs = now();
				const updatedAt = isoAt(atMs);
				const renewals = [...claimed].map((run) =>
					store.renewDurableRunLease({
						runId: run.id,
						epoch: run.leaseEpoch,
						leaseExpiresAt: isoAt(atMs + machineLeaseTtlMs),
						requireConnectionId: connectionId,
						expectedLeaseHolder: connectionId,
						updatedAt,
					}),
				);
				// What fails here is tried again at the next beat.
				void Promise.allSettled([
					store.touchMachine(machineId, updatedAt),
					...renewals,
				]);
			},
			Math.max(50, Math.floor(machineLeaseTtlMs / 3)),
		);
		renewing.unref();
		return () => clearInterval(renewing);
	}

	/** Without a run that waits for it, a machine that is back has no grace. */
	async function endGrace({ machineId, connectionId }: Session): Promise<void> {
		const open = await store.durableRunsOfMachine(machineId);
		const isAwaited = open.some(
			({ status }) => status === "waiting" || status === "settling",
		);
		if (!isAwaited) await store.clearMachineGrace(machineId, connectionId);
	}

	return async function pullJobs({
		machineId,
		machineName,
		connectionId,
		freeSlots,
		signal,
	}: {
		machineId: MachineId;
		machineName: string;
		connectionId: MachineConnectionId;
		freeSlots: number;
		signal?: AbortSignal;
	}): Promise<JobsOutcome> {
		const machine = await store.machineState(machineId);
		if (machine === undefined) return { loss: "revoked" };
		const loss = sessionLoss(machine, connectionId);
		if (loss !== undefined) return { loss };
		if (signal?.aborted) return { jobs: [], abortRunIds: [] };
		await store.touchMachine(machineId, isoAt(now()));

		const openRuns = await store.durableRunsOfMachine(machineId);
		const abortRunIds: RunId[] = [];
		for (const run of openRuns) {
			if (!run.cancelRequested) continue;
			if (run.leaseHolder === connectionId) abortRunIds.push(run.id);
			await settle(run, aborted);
		}
		if (freeSlots <= 0 || machine.programs === null) {
			return { jobs: [], abortRunIds };
		}

		const contract = versionOf(machine.contractVersion ?? undefined);
		const programs = programsFromReport(machine.programs, contract);
		const session: Session = {
			machineId,
			machineName,
			connectionId,
			contract,
			signal,
			claimed: new Set(),
		};
		for (const run of openRuns) {
			await refuse(run, session, programs);
		}
		const readyRunners = runnerOrder.filter(
			(runner) =>
				admissionOf(machineName, runner, "online", programs[runner]).kind ===
				"ready",
		);
		const emptyAnswer = { replaced: false, jobs: [], abortRunIds };
		const stopKeeping = keepAlive(session);
		let jobs: MachineJob[];
		try {
			const prepared = await prepare(
				session,
				readyRunners,
				freeSlots,
				JSON.stringify(emptyAnswer).length,
			);
			jobs = await dispatch(session, prepared);
		} finally {
			stopKeeping();
		}
		if (jobs.length === 0) {
			const lost = await presence.lossOf(machineId, connectionId);
			if (lost !== undefined) return { loss: lost };
			await endGrace(session);
		}
		return { jobs, abortRunIds };
	};
}
