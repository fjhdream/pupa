import { connectCommand } from "../../packages/contract/src/connect.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import type {
	MachineJob,
	MachineProgramsReport,
	MachineSyncTask,
	MachineToken,
} from "../../packages/contract/src/machine-api.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import type { Logger } from "../runtime/log.ts";
import { isLoopbackHostname } from "../runtime/loopback.ts";
import type { Runners } from "../runtime/runner.ts";
import { stopRememberedChildren } from "../runtime/runners/command.ts";
import { createConnection } from "./connection.ts";
import {
	createMachineDiagnostics,
	type MachineDiagnostics,
} from "./diagnostics.ts";
import { createJobTable, createWorkspaceLock } from "./job-table.ts";
import { createOwnerCommands } from "./owner-commands.ts";
import { probePrograms, runProbeCommand } from "./probe.ts";
import { type JobContext, runJob } from "./run-job.ts";
import { createServerPosts } from "./server-posts.ts";
import { machineHeaders } from "./server-requests.ts";
import {
	maxBackoffMs,
	minBackoffMs,
	runSession,
	type SessionOptions,
	waitToReconnect,
} from "./session.ts";
import {
	createPooledMachineTransport,
	type MachineTransport,
} from "./transport.ts";
import {
	type DeclaredMount,
	executeSyncTask,
	workspaceLockKey,
} from "./workspace-sync.ts";

export { maxFrameChars, maxPullChars } from "./session.ts";

const defaultRetryDelaysMs = [250, 500, 1_000, 2_000];
const defaultMaxJobs = 8;

export interface MachineOptions {
	serverUrl: string;
	token: MachineToken;
	workspacesRoot: string;
	mounts?: readonly DeclaredMount[];
	runners: Runners;
	log: Logger;
	signal: AbortSignal;
	retryDelaysMs?: readonly number[];
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	graceMs?: number;
	idleExitMs?: number;
	/** Resolves once another check is wanted since `probe` last began. */
	untilRecheck?: () => Promise<void>;
	maxJobs?: number;
	childrenDir?: string;
	diagnostics?: MachineDiagnostics;
	transport?: MachineTransport;
	onConnected?: () => void;
}

export class MachineTokenRejectedError extends Error {
	override name = "MachineTokenRejectedError";

	constructor(serverUrl: string) {
		super(
			`${serverUrl} rejected this machine token. It may have been revoked. Create a new machine in Pupa and start again with its token.`,
		);
	}
}

export class MachineOutdatedError extends Error {
	override name = "MachineOutdatedError";

	constructor(serverUrl: string) {
		super(
			`${serverUrl} no longer serves this version of the machine program. Start the current one with: ${connectCommand(serverUrl)}`,
		);
	}
}

export class MachineReplacedError extends Error {
	override name = "MachineReplacedError";

	constructor(serverUrl: string) {
		super(
			`Another machine program connected to ${serverUrl} with this token, so this one stopped. Run only one program per machine token.`,
		);
	}
}

/** Works for the server until it is stopped, idle for too long or turned away. */
export async function runMachine({
	serverUrl,
	token,
	workspacesRoot,
	mounts = [],
	runners,
	log,
	signal: stopSignal,
	retryDelaysMs = defaultRetryDelaysMs,
	probe,
	graceMs = 120_000,
	idleExitMs,
	untilRecheck,
	maxJobs = defaultMaxJobs,
	childrenDir,
	diagnostics: givenDiagnostics,
	transport: givenTransport,
	onConnected,
}: MachineOptions): Promise<void> {
	// Everything the program does ends with this one signal.
	const stopping = new AbortController();
	const signal = AbortSignal.any([stopSignal, stopping.signal]);
	const mountRoots = mounts.map((mount) => mount.rootPath);
	const diagnostics =
		givenDiagnostics ??
		createMachineDiagnostics({
			mountCount: mounts.length,
			workspaceRoots: [workspacesRoot, ...mountRoots],
		});
	diagnostics.setMountCount(mounts.length);
	const transport =
		givenTransport ??
		createPooledMachineTransport({
			onPoolReset: (reason) => diagnostics.recordPoolReset(reason),
		});
	diagnostics.setTransportKind(transport.kind);
	const { protocol, hostname } = new URL(serverUrl);
	if (protocol === "http:" && !isLoopbackHostname(hostname)) {
		log.warn("machine.unencrypted_server", {
			serverUrl,
			hint: "The machine token and the agent's work cross the network unencrypted. Use the server's https:// address if it has one.",
		});
	}

	const server = { serverUrl, token, transport };
	const connection = createConnection();
	const jobs = createJobTable({
		maxJobs,
		graceMs,
		signal,
		log,
		diagnostics,
		dropConnection: connection.drop,
	});
	const context: JobContext = {
		server,
		workspacesRoot,
		mounts,
		runners,
		retryDelaysMs,
		log,
		diagnostics,
		posts: createServerPosts({
			server,
			connection,
			graceMs,
			retryDelaysMs,
			log,
			diagnostics,
		}),
		ownerCommands: createOwnerCommands({
			serverUrl,
			headers: machineHeaders(token),
			transport,
			log,
			childrenDir,
		}),
		withWorkspaceLock: createWorkspaceLock(),
	};

	function exitIfIdle() {
		if (idleExitMs === undefined || signal.aborted) return;
		if (!jobs.idleFor(idleExitMs)) return;
		log.info("machine.idle_exit", { idleExitMs });
		stopping.abort();
	}
	// While connected, only the end of a pull may end the program. At any other
	// time the server may just be handing it a job.
	const idleTimer =
		idleExitMs === undefined
			? undefined
			: setInterval(
					() => {
						if (!connection.isUp()) exitIfIdle();
					},
					Math.min(1_000, idleExitMs),
				);

	const session: SessionOptions = {
		server,
		workspacesRoot,
		mounts: mounts.map(({ name, label }) => ({ name, label })),
		check:
			probe ??
			((stop) =>
				probePrograms(stop, runProbeCommand, {
					workspacesRoot,
					blockedRoots: mountRoots,
				})),
		untilRecheck,
		connection,
		jobs,
		startJob: (job: MachineJob) =>
			jobs.start(job, (tracked) => runJob(job, tracked, context)),
		startSync: (task: MachineSyncTask) =>
			jobs.startSync(task.syncId, () => runSync(task, context, signal)),
		onConnected,
		onPulled: exitIfIdle,
		log,
		diagnostics,
		signal,
	};

	let backoffMs = minBackoffMs;
	let outageAt: number | undefined;
	try {
		// An agent that outlived a crash must not work beside the next one.
		await stopRememberedChildren(childrenDir);
		while (!signal.aborted) {
			const outcome = await runSession(session);
			switch (outcome) {
				case "rejected":
					throw new MachineTokenRejectedError(serverUrl);
				case "outdated":
					log.error("machine.outdated", {
						serverUrl,
						contract: contractVersion.machine,
						hint: `Start the current version with: ${connectCommand(serverUrl)}. In a checkout, run git pull and pnpm install first.`,
					});
					throw new MachineOutdatedError(serverUrl);
				case "replaced":
					log.error("machine.replaced", { serverUrl });
					throw new MachineReplacedError(serverUrl);
				case "opened":
					outageAt = Date.now();
					backoffMs = minBackoffMs;
					break;
				case "refused":
				case "unreachable":
					break;
				default: {
					const _exhaustive: never = outcome;
					return _exhaustive;
				}
			}
			if (signal.aborted) break;
			// A program that has just worked tries every second for as long as the
			// server keeps its runs waiting.
			const inGrace = outageAt !== undefined && Date.now() - outageAt < graceMs;
			const delayMs = inGrace ? minBackoffMs : backoffMs;
			if (!inGrace) backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
			diagnostics.recordReconnect({ inMs: delayMs, reason: outcome });
			log.info("machine.reconnecting", { serverUrl, inMs: delayMs });
			await waitToReconnect(delayMs, session);
		}
	} finally {
		clearInterval(idleTimer);
		stopping.abort();
		await jobs.drain();
		context.ownerCommands.close();
		if (givenTransport === undefined) await transport.close();
	}
}

/** Runs one sync that someone asked for outside a run. */
async function runSync(
	task: MachineSyncTask,
	{
		server,
		workspacesRoot,
		mounts,
		retryDelaysMs,
		log,
		diagnostics,
		withWorkspaceLock,
	}: JobContext,
	signal: AbortSignal,
): Promise<void> {
	const { syncId, workspaceId, backing, direction } = task;
	const lockKey = workspaceLockKey({
		workspaceId,
		backing,
		workspacesRoot,
		mounts,
	});
	await withWorkspaceLock(lockKey, async () => {
		if (signal.aborted) return;
		const traceId = newId.trace();
		const outcome = await executeSyncTask({
			...server,
			task,
			workspacesRoot,
			mounts,
			traceId,
			diagnostics,
			retryDelaysMs,
			signal,
		});
		const fields = { syncId, workspaceId, direction, traceId };
		if (outcome.ok) {
			log.info("machine.workspace_synced", {
				...fields,
				...(outcome.remoteRevision === undefined
					? {}
					: { remoteRevision: outcome.remoteRevision }),
			});
		} else if (!signal.aborted) {
			log.error("machine.workspace_sync_failed", {
				...fields,
				error: outcome.error,
			});
		}
	});
}
