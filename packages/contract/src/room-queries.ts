import type { HumanMember } from "./events.ts";
import type { MemberId, MessageId, RunId, UserId } from "./ids.ts";
import type {
	DeliveryEditionRecord,
	EditionContributors,
	MemberContributionCount,
	RoomArtifactRecord,
	RoomState,
	RoomWorkspaceState,
	Run,
	RunStatus,
} from "./room-types.ts";
import type { ArtifactName } from "./workspaces.ts";

// A later run on the same request that is still going or has succeeded, so this
// one needs no retry. Runs that continue different commands share an agent and a
// message, and none of them stands in for another.
export function followUpRun(runs: readonly Run[], run: Run): Run | undefined {
	const later = runs.slice(runs.findIndex(({ id }) => id === run.id) + 1);
	return later.findLast(
		(other) =>
			other.agentId === run.agentId &&
			other.triggerMessageId === run.triggerMessageId &&
			(run.continues === undefined ||
				other.continues === undefined ||
				other.continues === run.continues) &&
			(other.status.kind !== "finished" ||
				other.status.outcome.kind === "succeeded"),
	);
}

export function startedAtOf(status: RunStatus): string | null {
	return status.kind === "queued" ? null : status.startedAt;
}

function clockOf({ status }: Run): {
	started: string | null;
	finished: string | null;
} {
	return {
		started: startedAtOf(status),
		finished: status.kind === "finished" ? status.finishedAt : null,
	};
}

// Steps already stored when `asker` started. The prompt is built from the room
// at that moment, and a later reader uses the same clocks to recover the set.
// A finish timestamp equal to the start counts as already over: one append
// shares one clock, so an earlier append is an earlier or equal clock.
export function runsReadBy(state: RoomState, asker: Run): readonly Run[] {
	const at = clockOf(asker).started;
	if (at === null) return [];
	const visible: Run[] = [];
	for (const run of state.runs.values()) {
		if (run.id === asker.id || run.agentId === asker.agentId) continue;
		const clock = clockOf(run);
		if (clock.started === null || clock.started > at) continue;
		if (clock.finished !== null && clock.finished <= at) continue;
		visible.push(run);
	}
	return visible;
}

export function humanOf(
	state: RoomState,
	userId: UserId,
): HumanMember | undefined {
	return state.members.find(
		(member): member is HumanMember =>
			member.kind === "human" && member.userId === userId,
	);
}

export type InvitePermission =
	| { kind: "allowed" }
	| { kind: "admin-only"; isOwner: boolean }
	| { kind: "owner-only" };

function hasServerAgent(state: RoomState) {
	return state.members.some(
		(member) => member.kind === "agent" && member.agent.host.kind === "server",
	);
}

// The server enforces this rule. The page calls the same function to decide
// whether to show the invite button.
export function invitePermission(
	state: RoomState,
	caller: { id: UserId; mayRunServerAgents: boolean },
): InvitePermission {
	const isOwner = humanOf(state, caller.id)?.role === "owner";
	if (hasServerAgent(state)) {
		return caller.mayRunServerAgents
			? { kind: "allowed" }
			: { kind: "admin-only", isOwner };
	}
	return isOwner ? { kind: "allowed" } : { kind: "owner-only" };
}

export function latestByLineage(
	state: RoomState,
): ReadonlyMap<ArtifactName, RoomArtifactRecord> {
	const latest = new Map<ArtifactName, RoomArtifactRecord>();
	for (const artifact of state.artifacts.values()) {
		const previous = latest.get(artifact.lineageKey);
		if (
			previous === undefined ||
			artifact.version > previous.version ||
			(artifact.version === previous.version && artifact.seq > previous.seq)
		) {
			latest.set(artifact.lineageKey, artifact);
		}
	}
	return latest;
}

export function latestArtifacts(
	state: RoomState,
): readonly RoomArtifactRecord[] {
	return [...latestByLineage(state).values()].sort((a, b) => a.seq - b.seq);
}

export function latestArtifactSeq(state: RoomState): number {
	let max = 0;
	for (const artifact of state.artifacts.values()) {
		if (artifact.seq > max) max = artifact.seq;
	}
	return max;
}

export function workspaceOfMember(
	state: RoomState,
	memberId: MemberId,
): RoomWorkspaceState | undefined {
	for (const workspace of state.workspaces.values()) {
		if (workspace.memberId === memberId) return workspace;
	}
	return undefined;
}

export function effectiveReviewStatus(
	state: RoomState,
): "working" | "review" | "final" {
	if (state.hasEditionLifecycle) {
		return state.deliveryReview.kind;
	}
	const latest = latestArtifacts(state);
	if (latest.length === 0) {
		return "working";
	}
	return latest.every(
		(item) =>
			state.acceptedArtifacts.get(item.lineageKey)?.artifactId === item.id,
	)
		? "final"
		: "review";
}

export function orderedEditions(
	state: RoomState,
): readonly DeliveryEditionRecord[] {
	return [...state.editions.values()].sort(
		(a, b) => a.number - b.number || a.seq - b.seq,
	);
}

export function latestEdition(
	state: RoomState,
): DeliveryEditionRecord | undefined {
	return orderedEditions(state).at(-1);
}

function addCount(counts: Map<MemberId, number>, memberId: MemberId): void {
	counts.set(memberId, (counts.get(memberId) ?? 0) + 1);
}

function toSortedCounts(
	counts: ReadonlyMap<MemberId, number>,
): readonly MemberContributionCount[] {
	return [...counts.entries()]
		.map(([memberId, count]) => ({ memberId, count }))
		.sort((a, b) => b.count - a.count);
}

function finalizedByAt(
	state: RoomState,
	upToSeq: number | undefined,
): MemberId | null {
	if (upToSeq === undefined) {
		if (state.deliveryReview.kind !== "final") {
			return null;
		}
		return (
			state.editions.get(state.deliveryReview.editionId)?.finalizedBy ?? null
		);
	}
	let latest: DeliveryEditionRecord | undefined;
	for (const edition of state.editions.values()) {
		if (edition.seq > upToSeq) {
			continue;
		}
		if (latest === undefined || edition.seq > latest.seq) {
			latest = edition;
		}
	}
	if (latest === undefined) {
		return null;
	}
	for (const item of state.items) {
		if (item.seq <= latest.seq || item.seq > upToSeq) {
			continue;
		}
		if (item.kind === "artifact" || item.kind === "reopened") {
			return null;
		}
	}
	return latest.finalizedBy;
}

export function editionContributors(
	state: RoomState,
	upToSeq?: number,
	ownerId?: MemberId,
): EditionContributors {
	const resolvedOwnerId =
		ownerId ??
		state.members.find(
			(member) => member.kind === "human" && member.role === "owner",
		)?.id ??
		null;

	const discussedCounts = new Map<MemberId, number>();
	const messageSeqById = new Map<MessageId, number>();
	const runQueuedSeqById = new Map<RunId, number>();

	for (const item of state.items) {
		if (item.kind === "message") {
			messageSeqById.set(item.message.id, item.seq);
			if (upToSeq === undefined || item.seq <= upToSeq) {
				addCount(discussedCounts, item.message.authorId);
			}
		} else if (item.kind === "run") {
			runQueuedSeqById.set(item.runId, item.seq);
		}
	}

	const authoredCounts = new Map<MemberId, number>();
	const sortedArtifacts = [...state.artifacts.values()].sort(
		(a, b) => a.seq - b.seq,
	);
	for (const artifact of sortedArtifacts) {
		if (upToSeq === undefined || artifact.seq <= upToSeq) {
			addCount(authoredCounts, artifact.createdBy);
		}
	}

	const agentRunCounts = new Map<MemberId, number>();
	for (const run of state.runs.values()) {
		if (
			run.status.kind !== "finished" ||
			run.status.outcome.kind !== "succeeded"
		) {
			continue;
		}
		if (upToSeq !== undefined) {
			const replySeq = messageSeqById.get(run.status.outcome.replyMessageId);
			const queuedSeq = runQueuedSeqById.get(run.id);
			if (replySeq !== undefined) {
				if (replySeq > upToSeq) {
					continue;
				}
				if (queuedSeq !== undefined && queuedSeq > upToSeq) {
					continue;
				}
			} else if (queuedSeq !== undefined && queuedSeq > upToSeq) {
				continue;
			}
		}
		addCount(agentRunCounts, run.agentId);
	}

	return {
		ownerId: resolvedOwnerId,
		discussedBy: toSortedCounts(discussedCounts),
		authoredBy: toSortedCounts(authoredCounts),
		agentRunBy: toSortedCounts(agentRunCounts),
		finalizedBy: finalizedByAt(state, upToSeq),
	};
}
