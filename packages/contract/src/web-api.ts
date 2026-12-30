import { z } from "zod";
import { blankAsEmpty } from "./blank-text.ts";
import { ContextPatch, contextLimits } from "./context.ts";
import {
	AntigravityModel,
	BlockedState,
	ClaudeModel,
	CodexModel,
	CursorModel,
	EditionSnapshot,
	EventEnvelope,
	Handle,
	Message,
	ProblemField,
	ReportedModels,
	RunStep,
	runnerOrder,
	TimelineEvent,
} from "./events.ts";
import {
	ArtifactId,
	CheckId,
	ClientMessageId,
	DeliveryId,
	EditionId,
	ImageId,
	MachineId,
	MachineToken,
	MemberId,
	MessageId,
	OrgId,
	OwnerCommandId,
	RunId,
	UserId,
	WorkspaceId,
	WorkspaceSyncId,
} from "./ids.ts";
import {
	AttachmentMediaType,
	attachmentLimits,
	imageLimits,
	MessageImage,
	maxBytesForMediaType,
} from "./images.ts";
import { Capability, OrgName, OrgRole } from "./orgs.ts";
import {
	AntigravityPermissions,
	ClaudePermissions,
	CodexPermissions,
	CursorPermissions,
} from "./permissions.ts";
import { antigravityNotInstalled } from "./programs.ts";
import { pathOf, route } from "./route.ts";
import { noNul } from "./text.ts";
import {
	AntigravityThinking,
	ClaudeThinking,
	CodexThinking,
	CursorThinking,
	Thinking,
} from "./thinking.ts";
import {
	AcceptanceStrategy,
	AddAgentWorkspace,
	ArtifactName,
	artifactLimits,
	MachineMount,
	MessageSyncOverride,
	NonFileArtifactSource,
	RoomArtifact,
	SyncDirection,
	SyncMode,
} from "./workspaces.ts";

export const Email = z
	.string()
	.trim()
	.toLowerCase()
	.max(254)
	.pipe(z.email())
	.brand<"Email">();
export type Email = z.infer<typeof Email>;

export const DisplayName = noNul(z.string().trim().min(1).max(60));
export const NewPassword = z.string().min(8).max(200);

export const InviteToken = z
	.string()
	.regex(/^inv_[A-Za-z0-9_-]{43}$/)
	.brand<"InviteToken">();
export type InviteToken = z.infer<typeof InviteToken>;

export const User = z.object({
	id: UserId,
	email: Email,
	displayName: DisplayName,
});
export type User = z.infer<typeof User>;

// Whether anyone may sign up and start an org (PUPA_ORG_SIGNUP, open by default).
const orgSignup = z.boolean().default(true);

export const Session = z.discriminatedUnion("state", [
	z.object({
		state: z.literal("anonymous"),
		orgSignup,
	}),
	z.object({
		state: z.literal("signed-in"),
		user: User,
		orgSignup,
	}),
]);
export type Session = z.infer<typeof Session>;

export const LoginRequest = z.object({
	email: Email,
	password: z.string().min(1).max(200),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const SignedIn = z.object({ user: User });

export const ChangePasswordRequest = z.object({
	current: z.string().min(1).max(200),
	next: NewPassword,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequest>;

export const Delivery = z.object({
	id: DeliveryId,
	title: z.string().min(1),
	brief: z.string(),
	ownerId: MemberId,
	createdAt: z.iso.datetime(),
	// Every delivery belongs to one org.
	orgId: OrgId.optional(),
	reviewStatus: z.enum(["working", "review", "final"]).optional(),
	latestEditionNumber: z.number().int().nonnegative().optional(),
});
export type Delivery = z.infer<typeof Delivery>;

export const CreateDeliveryRequest = z.object({
	title: noNul(z.string().overwrite(blankAsEmpty).min(1).max(120)),
	brief: noNul(z.string().trim().max(4000).default("")),
});
export type CreateDeliveryRequest = z.infer<typeof CreateDeliveryRequest>;

export const DeliveryList = z.object({ deliveries: z.array(Delivery) });

// Since web contract 1.13.0: orgs, the teams that share one server.
export const Org = z.object({
	id: OrgId,
	name: OrgName,
	role: OrgRole,
	capabilities: z.array(Capability),
	// Since web contract 5.1.0: this server can wake agents in cloud sandboxes.
	sandboxAgents: z.boolean().optional(),
});
export type Org = z.infer<typeof Org>;

export const OrgList = z.object({ orgs: z.array(Org) });

export const CreateOrgRequest = z.object({ name: OrgName });
export type CreateOrgRequest = z.infer<typeof CreateOrgRequest>;

export const OrgMember = z.object({
	id: UserId,
	displayName: DisplayName,
	email: Email,
	role: OrgRole,
});
export type OrgMember = z.infer<typeof OrgMember>;

export const OrgMemberList = z.object({ members: z.array(OrgMember) });

export const SignupRequest = z.object({
	email: Email,
	displayName: DisplayName,
	password: NewPassword,
	orgName: OrgName,
});
export type SignupRequest = z.infer<typeof SignupRequest>;

export const SignedUp = z.object({ user: User, orgId: OrgId });

export const AgentPlacement = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("server") }),
	z.object({
		kind: z.literal("machine"),
		machineId: MachineId,
		acceptsRoomCommands: z.literal(true),
	}),
	// Since web contract 5.1.0. Only Claude Code requests take this placement.
	z.object({ kind: z.literal("sandbox") }),
]);
export type AgentPlacement = z.infer<typeof AgentPlacement>;

const machinePlacement = z.object({
	kind: z.literal("machine"),
	machineId: MachineId,
	acceptsRoomCommands: z.literal(true),
});

const addAgentFields = {
	handle: Handle,
	displayName: DisplayName,
	acceptsRisk: z.literal(true).optional(),
	workspace: AddAgentWorkspace.optional(),
};

export const AddAgentRequest = z.union([
	z.object({
		...addAgentFields,
		runner: z.literal("claude-code"),
		model: ClaudeModel,
		host: AgentPlacement,
		permissions: ClaudePermissions.optional(),
		thinking: ClaudeThinking.optional(),
	}),
	z.object({
		...addAgentFields,
		runner: z.literal("codex"),
		model: CodexModel,
		host: machinePlacement,
		permissions: CodexPermissions.optional(),
		thinking: CodexThinking.optional(),
	}),
	z.object({
		...addAgentFields,
		runner: z.literal("cursor"),
		model: CursorModel,
		host: machinePlacement,
		permissions: CursorPermissions.optional(),
		thinking: CursorThinking.optional(),
	}),
	z.object({
		...addAgentFields,
		runner: z.literal("antigravity"),
		model: AntigravityModel,
		host: machinePlacement,
		permissions: AntigravityPermissions.optional(),
		thinking: AntigravityThinking.optional(),
	}),
	z
		.object({
			...addAgentFields,
			model: ClaudeModel,
			host: AgentPlacement,
			permissions: ClaudePermissions.optional(),
		})
		.strict()
		.transform((value) => ({ runner: "claude-code" as const, ...value })),
]);
export type AddAgentRequest = z.infer<typeof AddAgentRequest>;
export const AddAgentResponse = z.object({ memberId: MemberId });

export const PostMessageRequest = z
	.object({
		body: z.string().overwrite(blankAsEmpty).max(20000),
		images: z.array(ImageId).max(imageLimits.maxCount).optional(),
		reusedImages: z.array(ImageId).max(imageLimits.maxCount).optional(),
		imageOrder: z.array(ImageId).max(imageLimits.maxCount).optional(),
		checkOnly: z.literal(true).optional(),
		// Present only when this assignment changes that agent's saved value.
		// Absent entries keep the agent's saved thinking, or the verified
		// official default, on the queued run. It does not change the agent.
		thinking: z
			.array(
				z.object({
					agentId: MemberId,
					thinking: Thinking,
				}),
			)
			.optional(),
		// Since web contract 1.7.0. The page picks it once per message and sends
		// it again with each retry. The server stores one message per author and
		// ID in a room, and answers a repeat with the first post's message.
		clientMessageId: ClientMessageId.optional(),
		sync: MessageSyncOverride.optional(),
	})
	.refine(
		(message) =>
			(message.images?.length ?? 0) + (message.reusedImages?.length ?? 0) <=
			imageLimits.maxCount,
	)
	.refine(({ images = [], reusedImages = [], imageOrder }) => {
		if (!imageOrder) return true;
		const ids = new Set([...images, ...reusedImages]);
		return (
			imageOrder.length === images.length + reusedImages.length &&
			imageOrder.every((id) => ids.delete(id)) &&
			ids.size === 0
		);
	})
	.refine(
		({ checkOnly, body, clientMessageId, images = [], reusedImages = [] }) => {
			const empty = !body && !images.length && !reusedImages.length;
			return checkOnly ? empty && clientMessageId !== undefined : !empty;
		},
	);
export type PostMessageRequest = z.infer<typeof PostMessageRequest>;
// Since web 2.3, events?history=paged starts with a named history event
// carrying the latest sequence. Older message bodies are read by event range.
export const messagePageSize = 64;
export const MessageReference = EventEnvelope.extend({
	kind: z.literal("message.ref"),
	id: MessageId,
	authorId: MemberId,
});
export type MessageReference = z.infer<typeof MessageReference>;
export const MessagePage = z.object({
	messages: z
		.array(z.object({ seq: EventEnvelope.shape.seq, message: Message }))
		.max(messagePageSize),
});
export type MessagePage = z.infer<typeof MessagePage>;

// With history=paged&steps=paged, keep tool identity for pairing and fetch
// the full text only when the step is shown.
export const StepReference = EventEnvelope.extend({
	kind: z.literal("step.ref"),
	runId: RunId,
	batch: z.int().nonnegative().optional(),
	step: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("note") }),
		z.object({ kind: z.literal("tool"), callId: z.string(), tool: z.string() }),
	]),
});
export type StepReference = z.infer<typeof StepReference>;
export const StepPage = z.object({
	steps: z
		.array(
			z.object({ seq: EventEnvelope.shape.seq, runId: RunId, step: RunStep }),
		)
		.max(messagePageSize),
});
export type StepPage = z.infer<typeof StepPage>;

export const PostMessageResponse = z.object({ messageId: MessageId });
export const UploadedImage = z.object({ image: MessageImage });
export type UploadedImage = z.infer<typeof UploadedImage>;

export const UploadedArtifact = z.object({ artifact: RoomArtifact });
export type UploadedArtifact = z.infer<typeof UploadedArtifact>;

export const PromoteImageRequest = z
	.object({
		expectedLatestSourceId: ArtifactId.nullable().optional(),
		name: z.string().trim().min(1).max(160).optional(),
		summary: z.string().trim().max(400).optional(),
	})
	.default({});
export type PromoteImageRequest = z.infer<typeof PromoteImageRequest>;

export const AcceptArtifactRequest = z.object({
	expectedLatestArtifactId: ArtifactId.optional(),
	expectedAcceptedArtifactId: ArtifactId.nullable().optional(),
	note: z.string().trim().max(400).optional(),
});
export type AcceptArtifactRequest = z.infer<typeof AcceptArtifactRequest>;

export const AcceptedArtifactResponse = z.object({
	artifactId: ArtifactId,
	lineageKey: ArtifactName,
	strategy: AcceptanceStrategy,
});
export type AcceptedArtifactResponse = z.infer<typeof AcceptedArtifactResponse>;

export const CreateDeliverableRequest = z.object({
	lineageKey: ArtifactName.optional(),
	name: ArtifactName,
	source: NonFileArtifactSource,
	summary: z.string().trim().max(400).optional(),
});
export type CreateDeliverableRequest = z.infer<typeof CreateDeliverableRequest>;

export const RequestReviewRequest = z.object({
	summary: z.string().trim().max(400).optional(),
});
export type RequestReviewRequest = z.infer<typeof RequestReviewRequest>;

export const ReviewRequestedResponse = z.object({
	status: z.literal("review"),
});
export type ReviewRequestedResponse = z.infer<typeof ReviewRequestedResponse>;

export const FinalizeEditionRequest = z.object({
	summary: z.string().trim().max(400),
	artifactIds: z.array(ArtifactId).max(64),
	expectedEditionNumber: z.number().int().nonnegative(),
	expectedLatestArtifactSeq: z.number().int().nonnegative().optional(),
	expectedLatestArtifactIds: z.array(ArtifactId).max(128).optional(),
	acceptArtifacts: z
		.array(
			z.object({
				artifactId: ArtifactId,
				expectedAcceptedArtifactId: ArtifactId.nullable().optional(),
			}),
		)
		.max(64)
		.optional(),
});
export type FinalizeEditionRequest = z.infer<typeof FinalizeEditionRequest>;

export const EditionResponse = z.object({
	edition: EditionSnapshot.extend({
		finalizedBy: MemberId,
		finalizedAt: z.iso.datetime(),
		seq: z.number().int().positive(),
	}),
});
export type EditionResponse = z.infer<typeof EditionResponse>;

export const ReopenDeliveryRequest = z.object({
	fromEditionId: EditionId,
	reason: z.string().trim().max(400).optional(),
});
export type ReopenDeliveryRequest = z.infer<typeof ReopenDeliveryRequest>;

export const ReopenDeliveryResponse = z.object({
	status: z.literal("review"),
});
export type ReopenDeliveryResponse = z.infer<typeof ReopenDeliveryResponse>;

export const UpdateWorkspacePolicyRequest = z.object({
	syncMode: SyncMode,
});
export type UpdateWorkspacePolicyRequest = z.infer<
	typeof UpdateWorkspacePolicyRequest
>;

export const WorkspacePolicyResponse = z.object({
	workspaceId: WorkspaceId,
	syncMode: SyncMode,
});
export type WorkspacePolicyResponse = z.infer<typeof WorkspacePolicyResponse>;

export const RequestWorkspaceSyncRequest = z.object({
	direction: SyncDirection,
});
export type RequestWorkspaceSyncRequest = z.infer<
	typeof RequestWorkspaceSyncRequest
>;

export const WorkspaceSyncResponse = z.object({
	syncId: WorkspaceSyncId,
	status: z.enum(["queued", "completed"]),
	remoteRevision: z.number().int().nonnegative().optional(),
});
export type WorkspaceSyncResponse = z.infer<typeof WorkspaceSyncResponse>;

export const CreateImageUploadRequest = z
	.object({
		name: noNul(z.string().min(1).max(200)),
		mediaType: AttachmentMediaType,
		bytes: z.number().int().positive().max(attachmentLimits.maxBytes),
	})
	.refine((req) => req.bytes <= maxBytesForMediaType(req.mediaType));
export type CreateImageUploadRequest = z.infer<typeof CreateImageUploadRequest>;

export const DirectUploadTarget = z.object({
	method: z.literal("PUT"),
	url: z.string().min(1),
	headers: z.record(z.string(), z.string()),
});
export type DirectUploadTarget = z.infer<typeof DirectUploadTarget>;

export const CreatedImageUpload = z.object({
	image: MessageImage,
	upload: DirectUploadTarget,
});
export type CreatedImageUpload = z.infer<typeof CreatedImageUpload>;

export const CreateArtifactUploadRequest = z.object({
	name: noNul(z.string().trim().min(1).max(artifactLimits.maxNameChars)),
	mediaType: z
		.string()
		.trim()
		.min(1)
		.max(160)
		.default("application/octet-stream"),
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	summary: noNul(z.string().trim().max(400)).optional(),
});
export type CreateArtifactUploadRequest = z.infer<
	typeof CreateArtifactUploadRequest
>;

export const CreatedArtifactUpload = z.object({
	artifactId: ArtifactId,
	upload: DirectUploadTarget.nullable(),
});
export type CreatedArtifactUpload = z.infer<typeof CreatedArtifactUpload>;

export const CompleteArtifactUploadRequest = z.object({
	name: noNul(z.string().trim().min(1).max(artifactLimits.maxNameChars)),
	mediaType: z
		.string()
		.trim()
		.min(1)
		.max(160)
		.default("application/octet-stream"),
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	summary: noNul(z.string().trim().max(400)).optional(),
});
export type CompleteArtifactUploadRequest = z.infer<
	typeof CompleteArtifactUploadRequest
>;

const contextBaseText = z.string().max(contextLimits.text);
const contextBaseList = z
	.array(z.string().max(contextLimits.text))
	.max(contextLimits.items);

export const ContextBase = z
	.object({
		goal: contextBaseText.optional(),
		focus: contextBaseText.optional(),
		summary: z.string().max(contextLimits.summary).optional(),
		constraints: contextBaseList.optional(),
		decisions: contextBaseList.optional(),
		openQuestions: contextBaseList.optional(),
	})
	.strict();
export type ContextBase = z.infer<typeof ContextBase>;

export const PatchContextRequest = z.object({
	patches: z.array(ContextPatch).min(1).max(contextLimits.patches),
	base: ContextBase,
});
export type PatchContextRequest = z.infer<typeof PatchContextRequest>;

// A human freezing or dropping one proposed check. Since web 3.2.0.
export const DecideCheckRequest = z.object({
	agreed: z.boolean(),
	// Since contract 3.4.0. Agreeing on a client that says the command runs
	// on the server after every turn. Without it the check is a criterion the
	// room shows and never runs, so an older page cannot hand out that right.
	authorizesRun: z.boolean().optional(),
});
export type DecideCheckRequest = z.infer<typeof DecideCheckRequest>;

// The owner of the computer answering one request. Since web 5.2.0.
export const DecideCommandRequest = z.object({ allowed: z.boolean() });
export type DecideCommandRequest = z.infer<typeof DecideCommandRequest>;

export const CreateInviteRequest = z.object({ email: Email });
export type CreateInviteRequest = z.infer<typeof CreateInviteRequest>;

export const CreatedInvite = z.object({
	token: InviteToken,
	email: Email,
	expiresAt: z.iso.datetime(),
});
export type CreatedInvite = z.infer<typeof CreatedInvite>;

export const InviteView = z.discriminatedUnion("state", [
	z.object({
		state: z.literal("open"),
		email: Email,
		deliveryTitle: z.string(),
		inviterName: z.string(),
		hasAccount: z.boolean(),
	}),
	z.object({ state: z.literal("expired") }),
	z.object({ state: z.literal("accepted") }),
]);
export type InviteView = z.infer<typeof InviteView>;

export const SignupWithInviteRequest = z.object({
	displayName: DisplayName,
	password: NewPassword,
});
export type SignupWithInviteRequest = z.infer<typeof SignupWithInviteRequest>;

export const AcceptedInvite = z.object({ deliveryId: DeliveryId });
export const SignedUpWithInvite = z.object({
	user: User,
	deliveryId: DeliveryId,
});

export const CreateOrgInviteRequest = z.object({ email: Email, role: OrgRole });
export type CreateOrgInviteRequest = z.infer<typeof CreateOrgInviteRequest>;

export const CreatedOrgInvite = z.object({
	token: InviteToken,
	email: Email,
	role: OrgRole,
	expiresAt: z.iso.datetime(),
});
export type CreatedOrgInvite = z.infer<typeof CreatedOrgInvite>;

export const OrgInviteView = z.discriminatedUnion("state", [
	z.object({
		state: z.literal("open"),
		email: Email,
		orgName: OrgName,
		inviterName: z.string(),
		role: OrgRole,
		hasAccount: z.boolean(),
	}),
	z.object({ state: z.literal("expired") }),
	z.object({ state: z.literal("accepted") }),
]);
export type OrgInviteView = z.infer<typeof OrgInviteView>;

export const AcceptedOrgInvite = z.object({ orgId: OrgId });
export const SignedUpWithOrgInvite = z.object({ user: User, orgId: OrgId });

export const ProgramStatus = z.discriminatedUnion("state", [
	z.object({ state: z.literal("offline") }),
	z.object({ state: z.literal("checking") }),
	z.object({
		state: z.literal("ready"),
		installed: z.literal(true),
		models: ReportedModels.optional(),
		loggedIn: z.literal(true),
	}),
	z.object({
		state: z.literal("not-ready"),
		installed: z.boolean(),
		loggedIn: z.boolean(),
		// Since web contract 1.2.0.
		problem: ProblemField,
		hint: z.string().min(1).max(200),
	}),
]);
export type ProgramStatus = z.infer<typeof ProgramStatus>;

const antigravityMissingStatus = () => {
	const probe = antigravityNotInstalled();
	return {
		state: "not-ready" as const,
		installed: false as const,
		loggedIn: false as const,
		problem: probe.problem,
		hint: probe.hint ?? "没有安装 Antigravity CLI。",
	};
};

export const MachinePrograms = z.object({
	"claude-code": ProgramStatus,
	codex: ProgramStatus,
	cursor: ProgramStatus,
	// Absent on machine lists old pages sent and old servers replied with.
	antigravity: ProgramStatus.default(antigravityMissingStatus),
});
export type MachinePrograms = z.infer<typeof MachinePrograms>;

export const Machine = z.object({
	id: MachineId,
	name: z.string().min(1).max(60),
	online: z.boolean(),
	programs: MachinePrograms,
	mounts: z.array(MachineMount).default([]),
	createdAt: z.iso.datetime(),
	// Since contract 5.4.0. The server allows every command its agents ask
	// the owner to run, without waiting for a click.
	autoApprove: z.boolean().default(false),
});
export type Machine = z.infer<typeof Machine>;

export const MachineAutoApproveRequest = z.object({ enabled: z.boolean() });
export type MachineAutoApproveRequest = z.infer<
	typeof MachineAutoApproveRequest
>;

export const MachineList = z.object({ machines: z.array(Machine) });

export const CreateMachineRequest = z.object({
	name: noNul(z.string().trim().min(1).max(60)),
});
export type CreateMachineRequest = z.infer<typeof CreateMachineRequest>;

export const CreatedMachine = z.object({
	machine: Machine,
	token: MachineToken,
});
export type CreatedMachine = z.infer<typeof CreatedMachine>;

export const AgentReadinessList = z.object({
	blocked: z.array(
		z.object({
			memberId: MemberId,
			state: BlockedState,
			// Since web contract 1.2.0, so the page can word the reason itself.
			machineName: z.string().min(1).max(60).optional(),
			runner: z.enum(runnerOrder).optional(),
			problem: ProblemField,
			hint: z.string().min(1).max(400),
		}),
	),
	// Since web contract 5.1.0: sandbox agents that a mention wakes.
	resting: z
		.array(
			z.object({
				memberId: MemberId,
				state: z.enum(["preparing", "asleep"]).catch("asleep"),
			}),
		)
		.optional(),
});
export type AgentReadinessList = z.infer<typeof AgentReadinessList>;

const inDelivery = z.object({ id: DeliveryId });
const inOrg = z.object({ orgId: OrgId });
const byToken = z.object({ token: InviteToken });

// Every route the browser calls. The server mounts each entry and the page
// calls it through the same entry, so a path is written only here.
export const webApi = {
	session: route({
		method: "GET",
		pattern: "/api/session",
		access: "public",
		reply: Session,
	}),
	login: route({
		method: "POST",
		pattern: "/api/login",
		access: "public",
		body: LoginRequest,
		reply: SignedIn,
	}),
	logout: route({ method: "POST", pattern: "/api/logout", access: "session" }),
	changePassword: route({
		method: "POST",
		pattern: "/api/password",
		access: "session",
		body: ChangePasswordRequest,
	}),
	deliveries: route({
		method: "GET",
		pattern: "/api/deliveries",
		access: "session",
		reply: DeliveryList,
	}),
	createDelivery: route({
		method: "POST",
		pattern: "/api/deliveries",
		access: "session",
		body: CreateDeliveryRequest,
		reply: Delivery,
	}),
	events: route({
		method: "GET",
		pattern: "/api/deliveries/:id/events",
		access: "session",
		params: inDelivery,
		reply: TimelineEvent,
		stream: true,
	}),
	addAgent: route({
		method: "POST",
		pattern: "/api/deliveries/:id/agents",
		access: "session",
		params: inDelivery,
		body: AddAgentRequest,
		reply: AddAgentResponse,
	}),
	agentReadiness: route({
		method: "GET",
		pattern: "/api/deliveries/:id/agent-readiness",
		access: "session",
		params: inDelivery,
		reply: AgentReadinessList,
	}),
	stepPage: route({
		method: "GET",
		pattern: "/api/deliveries/:id/steps",
		access: "session",
		params: inDelivery,
		reply: StepPage,
	}),
	messagePage: route({
		method: "GET",
		pattern: "/api/deliveries/:id/messages",
		access: "session",
		params: inDelivery,
		reply: MessagePage,
	}),
	postMessage: route({
		method: "POST",
		pattern: "/api/deliveries/:id/messages",
		access: "session",
		params: inDelivery,
		body: PostMessageRequest,
		reply: PostMessageResponse,
	}),
	uploadImage: route({
		method: "POST",
		pattern: "/api/deliveries/:id/images",
		access: "session",
		params: inDelivery,
		reply: UploadedImage,
	}),
	createImageUpload: route({
		method: "POST",
		pattern: "/api/deliveries/:id/images/uploads",
		access: "session",
		params: inDelivery,
		body: CreateImageUploadRequest,
		reply: CreatedImageUpload,
	}),
	completeImageUpload: route({
		method: "POST",
		pattern: "/api/deliveries/:id/images/:imageId/complete",
		access: "session",
		params: z.object({ id: DeliveryId, imageId: ImageId }),
		reply: UploadedImage,
	}),
	image: route({
		method: "GET",
		pattern: "/api/deliveries/:id/images/:imageId",
		access: "session",
		params: z.object({ id: DeliveryId, imageId: ImageId }),
	}),
	deleteImage: route({
		method: "DELETE",
		pattern: "/api/deliveries/:id/images/:imageId",
		access: "session",
		params: z.object({ id: DeliveryId, imageId: ImageId }),
	}),
	promoteImage: route({
		method: "POST",
		pattern: "/api/deliveries/:id/images/:imageId/promote",
		access: "session",
		params: z.object({ id: DeliveryId, imageId: ImageId }),
		body: PromoteImageRequest,
		reply: UploadedArtifact,
	}),
	uploadArtifact: route({
		method: "POST",
		pattern: "/api/deliveries/:id/artifacts",
		access: "session",
		params: inDelivery,
		reply: UploadedArtifact,
	}),
	createArtifactUpload: route({
		method: "POST",
		pattern: "/api/deliveries/:id/artifacts/uploads",
		access: "session",
		params: inDelivery,
		body: CreateArtifactUploadRequest,
		reply: CreatedArtifactUpload,
	}),
	completeArtifactUpload: route({
		method: "POST",
		pattern: "/api/deliveries/:id/artifacts/:artifactId/complete",
		access: "session",
		params: z.object({ id: DeliveryId, artifactId: ArtifactId }),
		body: CompleteArtifactUploadRequest,
		reply: UploadedArtifact,
	}),
	downloadArtifact: route({
		method: "GET",
		pattern: "/api/deliveries/:id/artifacts/:artifactId",
		access: "session",
		params: z.object({ id: DeliveryId, artifactId: ArtifactId }),
	}),
	acceptArtifact: route({
		method: "POST",
		pattern: "/api/deliveries/:id/artifacts/:artifactId/accept",
		access: "session",
		params: z.object({ id: DeliveryId, artifactId: ArtifactId }),
		body: AcceptArtifactRequest,
		reply: AcceptedArtifactResponse,
	}),
	createDeliverable: route({
		method: "POST",
		pattern: "/api/deliveries/:id/deliverables",
		access: "session",
		params: inDelivery,
		body: CreateDeliverableRequest,
		reply: UploadedArtifact,
	}),
	requestReview: route({
		method: "POST",
		pattern: "/api/deliveries/:id/review-request",
		access: "session",
		params: inDelivery,
		body: RequestReviewRequest,
		reply: ReviewRequestedResponse,
	}),
	finalizeEdition: route({
		method: "POST",
		pattern: "/api/deliveries/:id/editions",
		access: "session",
		params: inDelivery,
		body: FinalizeEditionRequest,
		reply: EditionResponse,
	}),
	reopenDelivery: route({
		method: "POST",
		pattern: "/api/deliveries/:id/reopen",
		access: "session",
		params: inDelivery,
		body: ReopenDeliveryRequest,
		reply: ReopenDeliveryResponse,
	}),
	updateWorkspacePolicy: route({
		method: "POST",
		pattern: "/api/deliveries/:id/workspaces/:workspaceId/policy",
		access: "session",
		params: z.object({ id: DeliveryId, workspaceId: WorkspaceId }),
		body: UpdateWorkspacePolicyRequest,
		reply: WorkspacePolicyResponse,
	}),
	syncWorkspace: route({
		method: "POST",
		pattern: "/api/deliveries/:id/workspaces/:workspaceId/sync",
		access: "session",
		params: z.object({ id: DeliveryId, workspaceId: WorkspaceId }),
		body: RequestWorkspaceSyncRequest,
		reply: WorkspaceSyncResponse,
	}),
	patchContext: route({
		method: "POST",
		pattern: "/api/deliveries/:id/context",
		access: "session",
		params: inDelivery,
		body: PatchContextRequest,
	}),
	decideCheck: route({
		method: "POST",
		pattern: "/api/deliveries/:id/checks/:checkId",
		access: "session",
		params: z.object({ id: DeliveryId, checkId: CheckId }),
		body: DecideCheckRequest,
	}),
	decideCommand: route({
		method: "POST",
		pattern: "/api/deliveries/:id/commands/:commandId",
		access: "session",
		params: z.object({ id: DeliveryId, commandId: OwnerCommandId }),
		body: DecideCommandRequest,
	}),
	createInvite: route({
		method: "POST",
		pattern: "/api/deliveries/:id/invites",
		access: "session",
		params: inDelivery,
		body: CreateInviteRequest,
		reply: CreatedInvite,
	}),
	cancelRun: route({
		method: "POST",
		pattern: "/api/deliveries/:id/runs/:runId/cancel",
		access: "session",
		params: z.object({ id: DeliveryId, runId: RunId }),
	}),
	retryRun: route({
		method: "POST",
		pattern: "/api/deliveries/:id/runs/:runId/retry",
		access: "session",
		params: z.object({ id: DeliveryId, runId: RunId }),
	}),
	reconnectMachine: route({
		method: "POST",
		pattern: "/api/machines/:id/reconnect",
		access: "session",
		params: z.object({ id: MachineId }),
	}),
	invite: route({
		method: "GET",
		pattern: "/api/invites/:token",
		access: "public",
		params: byToken,
		reply: InviteView,
	}),
	signupWithInvite: route({
		method: "POST",
		pattern: "/api/invites/:token/signup",
		access: "public",
		params: byToken,
		body: SignupWithInviteRequest,
		reply: SignedUpWithInvite,
	}),
	acceptInvite: route({
		method: "POST",
		pattern: "/api/invites/:token/accept",
		access: "session",
		params: byToken,
		reply: AcceptedInvite,
	}),
	machines: route({
		method: "GET",
		pattern: "/api/machines",
		access: "session",
		reply: MachineList,
	}),
	createMachine: route({
		method: "POST",
		pattern: "/api/machines",
		access: "session",
		body: CreateMachineRequest,
		reply: CreatedMachine,
	}),
	revokeMachine: route({
		method: "DELETE",
		pattern: "/api/machines/:id",
		access: "session",
		params: z.object({ id: MachineId }),
	}),
	// Since contract 5.4.0. Only the owner of the computer may change it.
	setMachineAutoApprove: route({
		method: "POST",
		pattern: "/api/machines/:id/auto-approve",
		access: "session",
		params: z.object({ id: MachineId }),
		body: MachineAutoApproveRequest,
	}),
	orgs: route({
		method: "GET",
		pattern: "/api/orgs",
		access: "session",
		reply: OrgList,
	}),
	createOrg: route({
		method: "POST",
		pattern: "/api/orgs",
		access: "session",
		body: CreateOrgRequest,
		reply: Org,
	}),
	orgDeliveries: route({
		method: "GET",
		pattern: "/api/orgs/:orgId/deliveries",
		access: "session",
		params: inOrg,
		reply: DeliveryList,
	}),
	createOrgDelivery: route({
		method: "POST",
		pattern: "/api/orgs/:orgId/deliveries",
		access: "session",
		params: inOrg,
		body: CreateDeliveryRequest,
		reply: Delivery,
	}),
	orgMembers: route({
		method: "GET",
		pattern: "/api/orgs/:orgId/members",
		access: "session",
		params: inOrg,
		reply: OrgMemberList,
	}),
	createOrgInvite: route({
		method: "POST",
		pattern: "/api/orgs/:orgId/invites",
		access: "session",
		params: inOrg,
		body: CreateOrgInviteRequest,
		reply: CreatedOrgInvite,
	}),
	orgInvite: route({
		method: "GET",
		pattern: "/api/org-invites/:token",
		access: "public",
		params: byToken,
		reply: OrgInviteView,
	}),
	signupWithOrgInvite: route({
		method: "POST",
		pattern: "/api/org-invites/:token/signup",
		access: "public",
		params: byToken,
		body: SignupWithInviteRequest,
		reply: SignedUpWithOrgInvite,
	}),
	acceptOrgInvite: route({
		method: "POST",
		pattern: "/api/org-invites/:token/accept",
		access: "session",
		params: byToken,
		reply: AcceptedOrgInvite,
	}),
	signup: route({
		method: "POST",
		pattern: "/api/signup",
		access: "public",
		body: SignupRequest,
		reply: SignedUp,
	}),
} as const;

// Paths built from webApi, for tests and scripts that send raw requests.
export const paths = {
	session: pathOf(webApi.session),
	login: pathOf(webApi.login),
	logout: pathOf(webApi.logout),
	password: pathOf(webApi.changePassword),
	deliveries: pathOf(webApi.deliveries),
	events: (id: DeliveryId) => pathOf(webApi.events, { id }),
	agents: (id: DeliveryId) => pathOf(webApi.addAgent, { id }),
	stepPage: (id: DeliveryId) => pathOf(webApi.stepPage, { id }),
	messagePage: (id: DeliveryId) => pathOf(webApi.messagePage, { id }),
	messages: (id: DeliveryId) => pathOf(webApi.postMessage, { id }),
	uploadImage: (id: DeliveryId) => pathOf(webApi.uploadImage, { id }),
	createImageUpload: (id: DeliveryId) =>
		pathOf(webApi.createImageUpload, { id }),
	completeImageUpload: (id: DeliveryId, imageId: ImageId) =>
		pathOf(webApi.completeImageUpload, { id, imageId }),
	image: (id: DeliveryId, imageId: ImageId) =>
		pathOf(webApi.image, { id, imageId }),
	deleteImage: (id: DeliveryId, imageId: ImageId) =>
		pathOf(webApi.deleteImage, { id, imageId }),
	promoteImage: (id: DeliveryId, imageId: ImageId) =>
		pathOf(webApi.promoteImage, { id, imageId }),
	uploadArtifact: (id: DeliveryId) => pathOf(webApi.uploadArtifact, { id }),
	createArtifactUpload: (id: DeliveryId) =>
		pathOf(webApi.createArtifactUpload, { id }),
	completeArtifactUpload: (id: DeliveryId, artifactId: ArtifactId) =>
		pathOf(webApi.completeArtifactUpload, { id, artifactId }),
	downloadArtifact: (id: DeliveryId, artifactId: ArtifactId) =>
		pathOf(webApi.downloadArtifact, { id, artifactId }),
	acceptArtifact: (id: DeliveryId, artifactId: ArtifactId) =>
		pathOf(webApi.acceptArtifact, { id, artifactId }),
	createDeliverable: (id: DeliveryId) =>
		pathOf(webApi.createDeliverable, { id }),
	requestReview: (id: DeliveryId) => pathOf(webApi.requestReview, { id }),
	finalizeEdition: (id: DeliveryId) => pathOf(webApi.finalizeEdition, { id }),
	reopenDelivery: (id: DeliveryId) => pathOf(webApi.reopenDelivery, { id }),
	updateWorkspacePolicy: (id: DeliveryId, workspaceId: WorkspaceId) =>
		pathOf(webApi.updateWorkspacePolicy, { id, workspaceId }),
	syncWorkspace: (id: DeliveryId, workspaceId: WorkspaceId) =>
		pathOf(webApi.syncWorkspace, { id, workspaceId }),
	context: (id: DeliveryId) => pathOf(webApi.patchContext, { id }),
	decideCheck: (id: DeliveryId, checkId: CheckId) =>
		pathOf(webApi.decideCheck, { id, checkId }),
	decideCommand: (id: DeliveryId, commandId: OwnerCommandId) =>
		pathOf(webApi.decideCommand, { id, commandId }),
	invites: (id: DeliveryId) => pathOf(webApi.createInvite, { id }),
	cancelRun: (id: DeliveryId, runId: RunId) =>
		pathOf(webApi.cancelRun, { id, runId }),
	retryRun: (id: DeliveryId, runId: RunId) =>
		pathOf(webApi.retryRun, { id, runId }),
	reconnectMachine: (id: MachineId) => pathOf(webApi.reconnectMachine, { id }),
	invite: (token: InviteToken) => pathOf(webApi.invite, { token }),
	acceptInvite: (token: InviteToken) => pathOf(webApi.acceptInvite, { token }),
	signupWithInvite: (token: InviteToken) =>
		pathOf(webApi.signupWithInvite, { token }),
	machines: pathOf(webApi.machines),
	machine: (id: MachineId) => pathOf(webApi.revokeMachine, { id }),
	machineAutoApprove: (id: MachineId) =>
		pathOf(webApi.setMachineAutoApprove, { id }),
	agentReadiness: (id: DeliveryId) => pathOf(webApi.agentReadiness, { id }),
	orgs: pathOf(webApi.orgs),
	orgDeliveries: (orgId: OrgId) => pathOf(webApi.orgDeliveries, { orgId }),
	orgMembers: (orgId: OrgId) => pathOf(webApi.orgMembers, { orgId }),
	orgInvites: (orgId: OrgId) => pathOf(webApi.createOrgInvite, { orgId }),
	orgInvite: (token: InviteToken) => pathOf(webApi.orgInvite, { token }),
	signupWithOrgInvite: (token: InviteToken) =>
		pathOf(webApi.signupWithOrgInvite, { token }),
	acceptOrgInvite: (token: InviteToken) =>
		pathOf(webApi.acceptOrgInvite, { token }),
	signup: pathOf(webApi.signup),
} as const;

export const invitePagePath = (token: InviteToken) => `/invite/${token}`;
export const orgInvitePagePath = (token: InviteToken) => `/join/${token}`;
export const orgPagePath = (orgId: OrgId) => `/o/${orgId}`;
