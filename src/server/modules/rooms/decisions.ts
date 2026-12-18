import {
	applyContext,
	type ContextPatch,
	type SharedContext,
} from "../../../../packages/contract/src/context.ts";
import {
	AgentConfig,
	type AgentHost,
	type EventBody,
	Handle,
	type HumanMember,
	handleFromName,
	type Member,
	modelsFor,
	type Role,
	type RunFailure,
} from "../../../../packages/contract/src/events.ts";
import {
	type ArtifactId,
	type MachineId,
	type MemberId,
	type MessageId,
	newId,
	type UserId,
	type WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../../../packages/contract/src/images.ts";
import { parseMentions } from "../../../../packages/contract/src/mentions.ts";
import {
	loosensAccess,
	runPermissions,
} from "../../../../packages/contract/src/permissions.ts";
import type { Admission } from "../../../../packages/contract/src/programs.ts";
import {
	emptyRoom,
	humanOf,
	invitePermission,
	type RoomState,
	type Run,
} from "../../../../packages/contract/src/room.ts";
import {
	concreteThinking,
	offersThinking,
	type Thinking,
} from "../../../../packages/contract/src/thinking.ts";
import type {
	AcceptArtifactRequest,
	AddAgentRequest,
	ContextBase,
	Email,
	User,
} from "../../../../packages/contract/src/web-api.ts";
import {
	type AcceptancePolicy,
	type AcceptanceStrategy,
	type AgentWorkspace,
	defaultAcceptancePolicy,
	type MachineMount,
	type MessageSyncOverride,
	type MountName,
	type SyncMode,
	type WorkspaceBacking,
} from "../../../../packages/contract/src/workspaces.ts";
import type { Invite, MachineRecord, OrgInvite } from "../../store.ts";
import { handedOver, runThinking } from "./agent-handoff.ts";
import { type CheckRunOutcome, checkRunEvents } from "./check-runs.ts";
import { proposeChecks } from "./checks.ts";
import { agreementPatchesIn } from "./context-reply.ts";
import {
	buildDeliverableRunEvents,
	parseReplyControlFences,
	resolveRepliedBody,
} from "./deliverable-reply.ts";

export type Rejection =
	| { kind: "not_member" }
	| { kind: "owner_only"; action: string }
	| { kind: "admin_only"; action: string }
	| { kind: "machine_unavailable" }
	| { kind: "program_not_ready"; hint: string }
	| { kind: "invalid_model" }
	| { kind: "handle_taken"; handle: Handle }
	| { kind: "risk_unconfirmed" }
	| { kind: "thinking_mismatch" }
	| { kind: "already_member"; email: Email }
	| { kind: "invite_closed"; state: Exclude<InviteState, "open"> }
	| { kind: "wrong_account" }
	| { kind: "email_taken" }
	| { kind: "guest_refused" }
	| { kind: "org_role_only"; action: string }
	| { kind: "no_org" }
	| { kind: "signup_closed" }
	| { kind: "account_exists" }
	| { kind: "already_in_org"; email: Email }
	| { kind: "org_invite_closed"; state: Exclude<InviteState, "open"> }
	| { kind: "mount_unavailable"; mountName: MountName }
	| { kind: "server_mount_forbidden" }
	| { kind: "artifact_not_found" }
	| { kind: "stale_acceptance" }
	| { kind: "stale_edition" }
	| { kind: "already_final" }
	| { kind: "invalid_edition_artifacts"; reason: string }
	| { kind: "workspace_not_found" }
	| { kind: "acceptance_forbidden"; policy: AcceptancePolicy["kind"] };

export type Rejected = { ok: false; rejection: Rejection };

export type Accepted<Id> = { ok: true; id: Id; events: EventBody[] };

export type Decision<Id> = Accepted<Id> | Rejected;

const reject = (rejection: Rejection): Rejected => ({ ok: false, rejection });

const fallbackHandle = Handle.parse("member");

const freeHandle = (state: RoomState, base: Handle): Handle => {
	const taken = new Set(state.members.map((member) => member.handle));
	if (!taken.has(base)) return base;
	for (let n = 2; ; n += 1) {
		const suffix = `-${n}`;
		const candidate = Handle.parse(
			`${base.slice(0, 32 - suffix.length)}${suffix}`,
		);
		if (!taken.has(candidate)) return candidate;
	}
};

const handleOf = (user: User): Handle =>
	handleFromName(user.displayName) ??
	handleFromName(user.email.split("@")[0] ?? "") ??
	fallbackHandle;

const joined = (
	state: RoomState,
	user: User,
	role: Role,
): Accepted<MemberId> => {
	const id = newId.member();
	return {
		ok: true,
		id,
		events: [
			{
				kind: "member.joined",
				member: {
					id,
					kind: "human",
					handle: freeHandle(state, handleOf(user)),
					displayName: user.displayName,
					userId: user.id,
					role,
				},
			},
		],
	};
};

export const admit = (
	state: RoomState,
	user: User,
): { ok: true; member: HumanMember } | Rejected => {
	const member = humanOf(state, user.id);
	return member === undefined
		? reject({ kind: "not_member" })
		: { ok: true, member };
};

export const foundDelivery = (user: User): Accepted<MemberId> =>
	joined(emptyRoom, user, "owner");

export const join = (state: RoomState, user: User): Accepted<MemberId> => {
	const member = humanOf(state, user.id);
	return member === undefined
		? joined(state, user, "member")
		: { ok: true, id: member.id, events: [] };
};

export type InviteState = "open" | "expired" | "accepted";

export type Inviter = { id: UserId; mayRunServerAgents: boolean };

export const inviteStateFor = (
	invite: Pick<Invite, "acceptedAt" | "expiresAt">,
	inviterMayInvite: boolean,
	now: Date,
): InviteState => {
	if (invite.acceptedAt !== null) return "accepted";
	if (invite.expiresAt <= now.toISOString()) return "expired";
	return inviterMayInvite ? "open" : "expired";
};

export const inviteState = (
	state: RoomState,
	invite: Pick<Invite, "acceptedAt" | "expiresAt">,
	inviter: Inviter | undefined,
	now: Date,
): InviteState => inviteStateFor(invite, mayStillInvite(state, inviter), now);

export const usableInvite = (
	state: RoomState,
	invite: Invite,
	inviter: Inviter | undefined,
	now: Date,
): { ok: true } | Rejected => {
	const current = inviteState(state, invite, inviter, now);
	return current === "open"
		? { ok: true }
		: reject({ kind: "invite_closed", state: current });
};

export const acceptInvite = (
	state: RoomState,
	user: User,
	invite: Invite,
	inviter: Inviter | undefined,
	now: Date,
	{ guest, admitsGuests }: { guest: boolean; admitsGuests: boolean },
): Decision<MemberId> => {
	const usable = usableInvite(state, invite, inviter, now);
	if (!usable.ok) return usable;
	if (invite.email !== user.email) return reject({ kind: "wrong_account" });
	if (guest && !admitsGuests) return reject({ kind: "guest_refused" });
	return join(state, user);
};

export const joinOrg = (
	invite: Pick<OrgInvite, "email">,
	state: InviteState,
	user: User,
	inOrg: boolean,
): { ok: true } | Rejected => {
	if (state !== "open") return reject({ kind: "org_invite_closed", state });
	if (invite.email !== user.email) return reject({ kind: "wrong_account" });
	if (inOrg) return reject({ kind: "already_in_org", email: user.email });
	return { ok: true };
};

export type Caller = { member: HumanMember; mayRunServerAgents: boolean };

const mayInvite = (state: RoomState, by: Caller): { ok: true } | Rejected => {
	const permission = invitePermission(state, {
		id: by.member.userId,
		mayRunServerAgents: by.mayRunServerAgents,
	});
	switch (permission.kind) {
		case "allowed":
			return { ok: true };
		case "admin-only":
			return reject({
				kind: "admin_only",
				action: "invite people to a delivery with an agent on the server",
			});
		case "owner-only":
			return reject({ kind: "owner_only", action: "invite people" });
		default: {
			const _exhaustive: never = permission;
			return _exhaustive;
		}
	}
};

const mayStillInvite = (state: RoomState, inviter: Inviter | undefined) => {
	if (inviter === undefined) return false;
	const member = humanOf(state, inviter.id);
	return (
		member !== undefined &&
		mayInvite(state, {
			member,
			mayRunServerAgents: inviter.mayRunServerAgents,
		}).ok
	);
};

export const inviteTo = (
	state: RoomState,
	by: Caller,
	invitee: { email: Email; userId: UserId | undefined; guest: boolean },
	admitsGuests: boolean,
): { ok: true } | Rejected => {
	const allowed = mayInvite(state, by);
	if (!allowed.ok) return allowed;
	if (invitee.userId !== undefined && humanOf(state, invitee.userId)) {
		return reject({ kind: "already_member", email: invitee.email });
	}
	if (invitee.guest && !admitsGuests) {
		return reject({ kind: "guest_refused" });
	}
	return { ok: true };
};

const hostFor = (
	by: Caller,
	request: AddAgentRequest,
	machineOf: (id: MachineId) => MachineRecord | undefined,
	programOf: (id: MachineId, runner: AddAgentRequest["runner"]) => Admission,
): { ok: true; host: AgentHost } | Rejected => {
	const { host: placement, runner, model } = request;
	switch (placement.kind) {
		case "server":
			return by.mayRunServerAgents
				? { ok: true, host: { kind: "server" } }
				: reject({
						kind: "admin_only",
						action: "add an agent that runs on the server",
					});
		case "machine": {
			const machine = machineOf(placement.machineId);
			if (machine?.ownerId !== by.member.userId) {
				return reject({ kind: "machine_unavailable" });
			}
			const admission = programOf(machine.id, runner);
			if (admission.kind !== "ready") {
				return reject({ kind: "program_not_ready", hint: admission.hint });
			}
			if (!modelsFor(runner, admission.models).includes(model)) {
				if (!admission.models) return reject({ kind: "invalid_model" });
				const hint = "所选机器已不提供这个模型。请重新选择模型。";
				return reject({ kind: "program_not_ready", hint });
			}
			const { id: machineId, name: machineName } = machine;
			return { ok: true, host: { kind: "machine", machineId, machineName } };
		}
		case "sandbox":
			return reject({ kind: "admin_only", action: "add a sandbox agent" });
		default: {
			const _exhaustive: never = placement;
			return _exhaustive;
		}
	}
};

export const addAgent = (
	state: RoomState,
	by: Caller,
	request: AddAgentRequest,
	machineOf: (id: MachineId) => MachineRecord | undefined,
	programOf: (
		id: MachineId,
		runner: AddAgentRequest["runner"],
	) => Admission = () => ({ kind: "ready" }),
	mountsOf: (id: MachineId) => readonly MachineMount[] = () => [],
): Decision<MemberId> => {
	const placed = hostFor(by, request, machineOf, programOf);
	if (!placed.ok) return placed;
	const backing: WorkspaceBacking = request.workspace?.backing ?? {
		kind: "remote-desk",
	};
	const syncMode: SyncMode = request.workspace?.syncMode ?? "auto";
	if (placed.host.kind === "server" && backing.kind !== "remote-desk") {
		return reject({ kind: "server_mount_forbidden" });
	}
	if (
		placed.host.kind === "machine" &&
		backing.kind === "host-mount" &&
		!mountsOf(placed.host.machineId).some(
			(mount) => mount.name === backing.mountName,
		)
	) {
		return reject({ kind: "mount_unavailable", mountName: backing.mountName });
	}
	if (state.members.some((member) => member.handle === request.handle)) {
		return reject({ kind: "handle_taken", handle: request.handle });
	}
	const workspace: AgentWorkspace = {
		id: newId.workspace(),
		backing,
		syncMode,
	};
	if (request.runner === "cursor") {
		const resolved = runPermissions({
			runner: "cursor",
			permissions: request.permissions,
		});
		const id = newId.member();
		const agent = AgentConfig.safeParse({
			runner: resolved.runner,
			model: request.model,
			host: placed.host,
			permissions: {
				sandbox: resolved.sandbox,
				force: resolved.force,
			},
			workspace,
		});
		if (!agent.success) {
			return reject({
				kind: "admin_only",
				action: "place Codex, Grok CLI, or Antigravity CLI on the server",
			});
		}
		if (loosensAccess(resolved) && request.acceptsRisk !== true) {
			return reject({ kind: "risk_unconfirmed" });
		}
		return {
			ok: true,
			id,
			events: [
				{
					kind: "member.joined",
					member: {
						id,
						kind: "agent",
						handle: request.handle,
						displayName: request.displayName,
						agent: agent.data,
					},
				},
			],
		};
	}
	const thinking = concreteThinking(
		request.runner,
		request.model,
		"thinking" in request ? request.thinking : undefined,
	);
	if (thinking === undefined) return reject({ kind: "thinking_mismatch" });
	const built = (() => {
		switch (request.runner) {
			case "claude-code": {
				if (thinking.runner !== "claude-code") {
					return reject({ kind: "thinking_mismatch" });
				}
				const resolved = runPermissions({
					runner: "claude-code",
					permissions: request.permissions,
				});
				return {
					loosened: loosensAccess(resolved),
					agent: {
						runner: resolved.runner,
						model: request.model,
						host: placed.host,
						permissions: {
							permissionMode: resolved.permissionMode,
							permissionPrompts: resolved.permissionPrompts,
							allowRead: resolved.allowRead,
							allowDomains: resolved.allowDomains,
							allowEnv: resolved.allowEnv,
						},
						thinking,
						workspace,
					},
				};
			}
			case "codex": {
				if (thinking.runner !== "codex") {
					return reject({ kind: "thinking_mismatch" });
				}
				const resolved = runPermissions({
					runner: "codex",
					permissions: request.permissions,
				});
				return {
					loosened: loosensAccess(resolved),
					agent: {
						runner: resolved.runner,
						model: request.model,
						host: placed.host,
						permissions: {
							askForApproval: resolved.askForApproval,
							sandbox: resolved.sandbox,
						},
						thinking,
						workspace,
					},
				};
			}
			case "antigravity": {
				if (thinking.runner !== "antigravity") {
					return reject({ kind: "thinking_mismatch" });
				}
				const resolved = runPermissions({
					runner: "antigravity",
					permissions: request.permissions,
				});
				return {
					loosened: loosensAccess(resolved),
					agent: {
						runner: resolved.runner,
						model: request.model,
						host: placed.host,
						permissions: {
							mode: resolved.mode,
							dangerouslySkipPermissions: resolved.dangerouslySkipPermissions,
						},
						thinking,
						workspace,
					},
				};
			}
			default: {
				const _exhaustive: never = request;
				return _exhaustive;
			}
		}
	})();
	if ("ok" in built) return built;
	if (built.loosened && request.acceptsRisk !== true) {
		return reject({ kind: "risk_unconfirmed" });
	}
	const id = newId.member();
	const agent = AgentConfig.safeParse(built.agent);
	if (!agent.success) {
		return reject({
			kind: "admin_only",
			action: "place Codex, Grok CLI, or Antigravity CLI on the server",
		});
	}
	return {
		ok: true,
		id,
		events: [
			{
				kind: "member.joined",
				member: {
					id,
					kind: "agent",
					handle: request.handle,
					displayName: request.displayName,
					agent: agent.data,
				},
			},
		],
	};
};

const contextEvent = (
	state: RoomState,
	authorId: MemberId,
	patches: readonly ContextPatch[],
): EventBody[] => {
	if (patches.length === 0) return [];
	const applied = applyContext(state.context, patches);
	if (!applied.ok || applied.context === state.context) return [];
	return [{ kind: "context.patched", authorId, patches: [...patches] }];
};

export const postMessage = (
	state: RoomState,
	by: HumanMember,
	body: string,
	images: readonly MessageImage[] = [],
	thinking: readonly { agentId: MemberId; thinking: Thinking }[] = [],
	id: MessageId = newId.message(),
	sync?: MessageSyncOverride,
):
	| { ok: true; id: MessageId; events: EventBody[] }
	| { ok: false; reason: "context" | "thinking" } => {
	const requested = agreementPatchesIn(body);
	if (requested.length > 0 && !applyContext(state.context, requested).ok) {
		return { ok: false, reason: "context" };
	}
	const mentions = parseMentions(body, state.members);
	const agentIds = mentions.filter((memberId) =>
		state.members.some(
			(member) => member.id === memberId && member.kind === "agent",
		),
	);
	const queued =
		body.length === 0
			? []
			: agentIds.map((agentId) => {
					const member = state.members.find(
						(candidate) => candidate.id === agentId,
					);
					if (
						member?.kind === "agent" &&
						!offersThinking(member.agent.runner)
					) {
						return {
							kind: "run.queued" as const,
							run: {
								id: newId.run(),
								agentId,
								triggerMessageId: id,
								...(sync === undefined ? {} : { sync }),
							},
						};
					}
					const snapshot = runThinking(state, agentId, thinking);
					return snapshot === undefined
						? undefined
						: {
								kind: "run.queued" as const,
								run: {
									id: newId.run(),
									agentId,
									triggerMessageId: id,
									thinking: snapshot,
									...(sync === undefined ? {} : { sync }),
								},
							};
				});
	if (queued.some((event) => event === undefined)) {
		return { ok: false, reason: "thinking" };
	}
	return {
		ok: true,
		id,
		events: [
			{
				kind: "message.posted",
				message: {
					id,
					authorId: by.id,
					body,
					mentions,
					...(images.length > 0 ? { images: [...images] } : {}),
				},
			},
			...contextEvent(state, by.id, agreementPatchesIn(body)),
			...queued.flatMap((event) => (event === undefined ? [] : [event])),
		],
	};
};

const touchedFields = (
	patches: readonly ContextPatch[],
): (keyof ContextBase)[] => [
	...new Set(
		patches.flatMap((patch) =>
			patch.op === "advance-focus" || patch.op === "complete-focus"
				? (["focus", "decisions"] as const)
				: [patch.field],
		),
	),
];

const fieldMatches = (
	current: SharedContext[keyof SharedContext],
	expected: ContextBase[keyof ContextBase],
) => {
	if (typeof current === "string") return current === expected;
	return (
		Array.isArray(expected) &&
		current.length === expected.length &&
		current.every((item, index) => item === expected[index])
	);
};

export const patchContext = (
	state: RoomState,
	by: HumanMember,
	patches: readonly ContextPatch[],
	base: ContextBase,
):
	| { ok: true; events: EventBody[] }
	| { ok: false; reason: "invalid" | "stale" } => {
	if (patches.length === 0) return { ok: false, reason: "invalid" };
	for (const field of touchedFields(patches)) {
		const expected = base[field];
		if (expected === undefined) return { ok: false, reason: "invalid" };
		if (!fieldMatches(state.context[field], expected)) {
			return { ok: false, reason: "stale" };
		}
	}
	const applied = applyContext(state.context, patches);
	if (!applied.ok) return { ok: false, reason: "invalid" };
	if (applied.context === state.context) return { ok: true, events: [] };
	return {
		ok: true,
		events: [
			{ kind: "context.patched", authorId: by.id, patches: [...patches] },
		],
	};
};

export type RunEnd =
	| {
			kind: "replied";
			reply: string;
			// What the agreed checks did when the room ran them against this
			// reply. Absent when the room ran none, as on a member's machine.
			checks?: readonly CheckRunOutcome[];
	  }
	| { kind: "failed"; failure: RunFailure }
	| { kind: "aborted" };

const failed = (run: Pick<Run, "id">, failure: RunFailure): EventBody => ({
	kind: "run.finished",
	runId: run.id,
	outcome: { kind: "failed", failure },
});

const driftedFrom = (
	seen: SharedContext | undefined,
	current: SharedContext,
	patches: readonly ContextPatch[],
) =>
	seen !== undefined &&
	touchedFields(patches).some(
		(field) => !fieldMatches(current[field], seen[field]),
	);

export const finishRun = (
	state: RoomState,
	run: Pick<Run, "id" | "agentId">,
	end: RunEnd,
	seen?: SharedContext,
): EventBody[] => {
	switch (end.kind) {
		case "aborted":
			return [
				{ kind: "run.finished", runId: run.id, outcome: { kind: "cancelled" } },
			];
		case "failed":
			return [failed(run, end.failure)];
		case "replied": {
			const controls = parseReplyControlFences(end.reply);
			const drifted = driftedFrom(seen, state.context, controls.patches);
			const applied =
				drifted || controls.patches.length === 0
					? null
					: applyContext(state.context, controls.patches);
			const accepted = drifted || applied?.ok === true;
			const rejected = applied !== null && !applied.ok;
			const changed = applied?.ok === true && applied.context !== state.context;
			const patches = changed
				? contextEvent(state, run.agentId, controls.patches)
				: [];
			const deliverables = buildDeliverableRunEvents(
				state,
				run,
				controls.deliverable,
			);
			const checks = proposeChecks(state, run.agentId, controls.checks);
			const body = resolveRepliedBody({
				body: controls.body,
				contextChanged: changed,
				contextAccepted: accepted,
				contextRejectedOrDrifted: drifted || rejected,
				deliverables,
				proposedChecks: checks.length,
			});
			if (body === "") return [failed(run, { reason: "no-reply" })];
			const id = newId.message();
			return [
				{
					kind: "message.posted",
					message: {
						id,
						authorId: run.agentId,
						body,
						mentions: parseMentions(body, state.members),
					},
				},
				...patches,
				...deliverables.events,
				...checks,
				{
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "succeeded", replyMessageId: id },
				},
				...handedOver(state, run, controls.handoff, id),
				...checkRunEvents(state, run, end.checks ?? [], id),
			];
		}
		default: {
			const _exhaustive: never = end;
			return _exhaustive;
		}
	}
};

export const acceptArtifact = (
	state: RoomState,
	actor: Member,
	artifactId: ArtifactId,
	{ note, expectedAcceptedArtifactId }: AcceptArtifactRequest = {},
	policy: AcceptancePolicy = defaultAcceptancePolicy,
): Decision<ArtifactId> => {
	const artifact = state.artifacts.get(artifactId);
	if (artifact === undefined) {
		return reject({ kind: "artifact_not_found" });
	}
	let strategy: AcceptanceStrategy;
	if (actor.kind === "human") strategy = "manual";
	else if (policy.kind === "tiered") strategy = "auto-merge";
	else if (policy.kind === "lead-agent" && actor.id === policy.leadMemberId)
		strategy = "lead-agent";
	else return reject({ kind: "acceptance_forbidden", policy: policy.kind });

	const current =
		state.acceptedArtifacts.get(artifact.lineageKey)?.artifactId ?? null;
	if (
		expectedAcceptedArtifactId !== undefined &&
		expectedAcceptedArtifactId !== current
	) {
		return reject({ kind: "stale_acceptance" });
	}
	const trimmedNote = note?.trim();
	return {
		ok: true,
		id: artifact.id,
		events: [
			{
				kind: "artifact.accepted",
				artifactId: artifact.id,
				lineageKey: artifact.lineageKey,
				acceptedBy: actor.id,
				strategy,
				...(trimmedNote === undefined || trimmedNote === ""
					? {}
					: { note: trimmedNote }),
			},
		],
	};
};

export const updateWorkspacePolicy = (
	state: RoomState,
	workspaceId: WorkspaceId,
	syncMode: SyncMode,
): Decision<WorkspaceId> => {
	const workspace = state.workspaces.get(workspaceId);
	if (workspace === undefined) {
		return reject({ kind: "workspace_not_found" });
	}
	return {
		ok: true,
		id: workspace.id,
		events: [
			{
				kind: "workspace.updated",
				workspaceId: workspace.id,
				memberId: workspace.memberId,
				backing: workspace.backing,
				syncMode,
			},
		],
	};
};

export const abandonUnfinishedRuns = (state: RoomState): EventBody[] =>
	[...state.runs.values()]
		.filter((run) => run.status.kind !== "finished")
		.map((run) => failed(run, { reason: "server-restarted" }));

export type RecoveredRun = {
	id: Run["id"];
	agentId: Run["agentId"];
	triggerMessageId: Run["triggerMessageId"];
	thinking?: Run["thinking"];
};

export type RecoveryPlan = {
	events: EventBody[];
	adopt: RecoveredRun[];
	grace: { machineId: MachineId; deadline: string }[];
};

// A restart has no live socket. Machine runs still inside the grace that
// started at the last heartbeat are kept. Anything else is finished here.
// A second call does not extend a deadline that was already stored.
export const planRecovery = (
	state: RoomState,
	seenAt: (machineId: MachineId) => string | undefined,
	nowMs: number,
	graceMs: number,
): RecoveryPlan => {
	const events: EventBody[] = [];
	const adopt: RecoveredRun[] = [];
	const grace: RecoveryPlan["grace"] = [];
	const noted = new Set<MachineId>();
	for (const run of state.runs.values()) {
		if (run.status.kind === "finished") continue;
		const member = state.members.find(
			(candidate) => candidate.id === run.agentId,
		);
		const host =
			member?.kind === "agent" && member.agent.host.kind === "machine"
				? member.agent.host
				: undefined;
		if (host === undefined) {
			events.push(failed(run, { reason: "server-restarted" }));
			continue;
		}
		const deadlineMs =
			run.status.kind === "waiting"
				? Date.parse(run.status.deadline)
				: (() => {
						const seen = seenAt(host.machineId);
						return seen === undefined ? undefined : Date.parse(seen) + graceMs;
					})();
		if (deadlineMs === undefined) {
			events.push(failed(run, { reason: "server-restarted" }));
			continue;
		}
		if (nowMs >= deadlineMs) {
			events.push(
				failed(
					run,
					run.status.kind === "queued"
						? { reason: "machine-offline", machineName: host.machineName }
						: { reason: "machine-disconnected", machineName: host.machineName },
				),
			);
			continue;
		}
		const deadline = new Date(deadlineMs).toISOString();
		if (run.status.kind !== "waiting") {
			const seen = seenAt(host.machineId);
			events.push({
				kind: "run.waiting",
				runId: run.id,
				since: seen ?? new Date(nowMs).toISOString(),
				deadline,
			});
		}
		adopt.push({
			id: run.id,
			agentId: run.agentId,
			triggerMessageId: run.triggerMessageId,
			...(run.thinking === undefined ? {} : { thinking: run.thinking }),
		});
		if (!noted.has(host.machineId)) {
			noted.add(host.machineId);
			grace.push({ machineId: host.machineId, deadline });
		}
	}
	return { events, adopt, grace };
};
