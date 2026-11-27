import { z } from "zod";
import { ContextPatch, contextLimits } from "./context.ts";
import {
	ClaudeModel,
	CodexModel,
	CursorModel,
	Handle,
	RunnerFailure,
	RunStep,
} from "./events.ts";
import {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "./ids.ts";
import {
	ClaudePermissions,
	CodexPermissions,
	CursorPermissions,
	claudePermissionsDefault,
	codexPermissionsDefault,
	cursorPermissionsDefault,
} from "./permissions.ts";

export const Email = z
	.string()
	.trim()
	.toLowerCase()
	.max(254)
	.pipe(z.email())
	.brand<"Email">();
export type Email = z.infer<typeof Email>;

export const DisplayName = z.string().trim().min(1).max(60);
export const NewPassword = z.string().min(8).max(200);

export const InviteToken = z
	.string()
	.regex(/^inv_[A-Za-z0-9_-]{43}$/)
	.brand<"InviteToken">();
export type InviteToken = z.infer<typeof InviteToken>;

export const MachineToken = z
	.string()
	.regex(/^pmt_[A-Za-z0-9_-]{43}$/)
	.brand<"MachineToken">();
export type MachineToken = z.infer<typeof MachineToken>;

export const User = z.object({
	id: UserId,
	email: Email,
	displayName: DisplayName,
	isAdmin: z.boolean(),
});
export type User = z.infer<typeof User>;

export const Session = z.discriminatedUnion("state", [
	z.object({ state: z.literal("setup"), needsCode: z.boolean() }),
	z.object({ state: z.literal("anonymous") }),
	z.object({ state: z.literal("signed-in"), user: User }),
]);
export type Session = z.infer<typeof Session>;

export const SetupRequest = z.object({
	email: Email,
	displayName: DisplayName,
	password: NewPassword,
	code: z.string().trim().min(1).max(100).optional(),
});
export type SetupRequest = z.infer<typeof SetupRequest>;

export const LoginRequest = z.object({
	email: Email,
	password: z.string().min(1).max(200),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const SignedIn = z.object({ user: User });

export const UserList = z.object({ users: z.array(User) });

export const PasswordReset = z.object({ temporaryPassword: NewPassword });
export type PasswordReset = z.infer<typeof PasswordReset>;

export const RevokedMachines = z.object({ revoked: z.number().int().min(0) });
export type RevokedMachines = z.infer<typeof RevokedMachines>;

export const ChangePasswordRequest = z.object({
	current: z.string().min(1).max(200),
	next: NewPassword,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequest>;

export const Delivery = z.object({
	id: DeliveryId,
	title: z.string().min(1),
	brief: z.string(),
	workspaceDir: z.string().min(1).nullable(),
	ownerId: MemberId,
	createdAt: z.iso.datetime(),
});
export type Delivery = z.infer<typeof Delivery>;

export const CreateDeliveryRequest = z.object({
	title: z.string().trim().min(1).max(120),
	brief: z.string().trim().max(4000).default(""),
	workspaceDir: z.string().trim().min(1).nullable().default(null),
});
export type CreateDeliveryRequest = z.infer<typeof CreateDeliveryRequest>;

export const DeliveryList = z.object({ deliveries: z.array(Delivery) });

export const AgentPlacement = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("server") }),
	z.object({
		kind: z.literal("machine"),
		machineId: MachineId,
		acceptsRoomCommands: z.literal(true),
	}),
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
};

export const AddAgentRequest = z.union([
	z.object({
		...addAgentFields,
		runner: z.literal("claude-code"),
		model: ClaudeModel,
		host: AgentPlacement,
		permissions: ClaudePermissions.optional(),
	}),
	z.object({
		...addAgentFields,
		runner: z.literal("codex"),
		model: CodexModel,
		host: machinePlacement,
		permissions: CodexPermissions.optional(),
	}),
	z.object({
		...addAgentFields,
		runner: z.literal("cursor"),
		model: CursorModel,
		host: machinePlacement,
		permissions: CursorPermissions.optional(),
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

export const PostMessageRequest = z.object({
	body: z.string().trim().min(1).max(20000),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequest>;
export const PostMessageResponse = z.object({ messageId: MessageId });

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

export const ProgramProbe = z
	.object({
		installed: z.boolean(),
		loggedIn: z.boolean(),
		hint: z.string().trim().min(1).max(200).nullable(),
	})
	.refine((probe) => {
		if (probe.loggedIn && !probe.installed) return false;
		const usable = probe.installed && probe.loggedIn;
		return usable ? probe.hint === null : probe.hint !== null;
	}, "a usable program has no hint; anything else names what to fix");
export type ProgramProbe = z.infer<typeof ProgramProbe>;

export const ProgramStatus = z.discriminatedUnion("state", [
	z.object({ state: z.literal("offline") }),
	z.object({ state: z.literal("checking") }),
	z.object({
		state: z.literal("ready"),
		installed: z.literal(true),
		loggedIn: z.literal(true),
	}),
	z.object({
		state: z.literal("not-ready"),
		installed: z.boolean(),
		loggedIn: z.boolean(),
		hint: z.string().min(1).max(200),
	}),
]);
export type ProgramStatus = z.infer<typeof ProgramStatus>;

export const MachinePrograms = z.object({
	"claude-code": ProgramStatus,
	codex: ProgramStatus,
	cursor: ProgramStatus,
});
export type MachinePrograms = z.infer<typeof MachinePrograms>;

export const Machine = z.object({
	id: MachineId,
	name: z.string().min(1).max(60),
	online: z.boolean(),
	programs: MachinePrograms,
	createdAt: z.iso.datetime(),
});
export type Machine = z.infer<typeof Machine>;

export const MachineList = z.object({ machines: z.array(Machine) });

export const CreateMachineRequest = z.object({
	name: z.string().trim().min(1).max(60),
});
export type CreateMachineRequest = z.infer<typeof CreateMachineRequest>;

export const CreatedMachine = z.object({
	machine: Machine,
	token: MachineToken,
});
export type CreatedMachine = z.infer<typeof CreatedMachine>;

export const DesktopReconnect = z.object({ needed: z.boolean() });
export type DesktopReconnect = z.infer<typeof DesktopReconnect>;

export const machineConnectionHeader = "x-pupa-connection";

export const MachineProgramsReport = z.object({
	connectionId: MachineConnectionId,
	programs: z.object({
		"claude-code": ProgramProbe,
		codex: ProgramProbe,
		cursor: ProgramProbe,
	}),
});
export type MachineProgramsReport = z.infer<typeof MachineProgramsReport>;

export const AgentReadinessList = z.object({
	blocked: z.array(
		z.object({
			memberId: MemberId,
			state: z.enum(["revoked", "offline", "checking", "not-ready"]),
			hint: z.string().min(1).max(400),
		}),
	),
});
export type AgentReadinessList = z.infer<typeof AgentReadinessList>;

export const MachineJob = z.object({
	runId: RunId,
	prompt: z.string(),
	systemPrompt: z.string(),
	workspaceDir: z.string().min(1),
	agent: z.discriminatedUnion("runner", [
		z.object({
			runner: z.literal("claude-code"),
			model: ClaudeModel,
			permissions: ClaudePermissions.default(claudePermissionsDefault),
		}),
		z.object({
			runner: z.literal("codex"),
			model: CodexModel,
			permissions: CodexPermissions.default(codexPermissionsDefault),
		}),
		z.object({
			runner: z.literal("cursor"),
			model: CursorModel,
			permissions: CursorPermissions.default(cursorPermissionsDefault),
		}),
	]),
});
export type MachineJob = z.infer<typeof MachineJob>;

export const MachineEvent = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("job"), job: MachineJob }),
	z.object({ kind: z.literal("cancel"), runId: RunId }),
	z.object({ kind: z.literal("replaced") }),
]);
export type MachineEvent = z.infer<typeof MachineEvent>;

export const MachineStepsRequest = z.object({
	batch: z.int().nonnegative(),
	steps: z.array(RunStep).min(1),
});
export type MachineStepsRequest = z.infer<typeof MachineStepsRequest>;

export const MachineResultRequest = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("replied"), reply: z.string() }),
	z.object({ kind: z.literal("failed"), failure: RunnerFailure }),
]);
export type MachineResultRequest = z.infer<typeof MachineResultRequest>;

export const ApiErrorCode = z.enum([
	"invalid_request",
	"unauthenticated",
	"forbidden",
	"not_found",
	"setup_done",
	"invalid_credentials",
	"too_many_attempts",
	"email_taken",
	"handle_taken",
	"invite_not_usable",
	"program_not_ready",
	"workspace_not_a_directory",
	"forbidden_origin",
	"stale_context",
	"internal",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const ApiError = z.object({
	error: z.object({ code: ApiErrorCode, message: z.string() }),
});
export type ApiError = z.infer<typeof ApiError>;

export const paths = {
	session: "/api/session",
	setup: "/api/setup",
	login: "/api/login",
	logout: "/api/logout",
	password: "/api/password",
	users: "/api/users",
	passwordReset: (id: UserId) => `/api/users/${id}/password-reset`,
	revokeMachinesOf: (id: UserId) => `/api/users/${id}/machines/revoke`,
	deliveries: "/api/deliveries",
	events: (id: DeliveryId) => `/api/deliveries/${id}/events`,
	agents: (id: DeliveryId) => `/api/deliveries/${id}/agents`,
	messages: (id: DeliveryId) => `/api/deliveries/${id}/messages`,
	context: (id: DeliveryId) => `/api/deliveries/${id}/context`,
	invites: (id: DeliveryId) => `/api/deliveries/${id}/invites`,
	cancelRun: (id: DeliveryId, runId: RunId) =>
		`/api/deliveries/${id}/runs/${runId}/cancel`,
	invite: (token: InviteToken) => `/api/invites/${token}`,
	acceptInvite: (token: InviteToken) => `/api/invites/${token}/accept`,
	signupWithInvite: (token: InviteToken) => `/api/invites/${token}/signup`,
	machines: "/api/machines",
	machine: (id: MachineId) => `/api/machines/${id}`,
	desktopReconnect: "/api/desktop/reconnect",
	machineJobs: "/api/machine/jobs",
	machinePrograms: "/api/machine/programs",
	agentReadiness: (id: DeliveryId) => `/api/deliveries/${id}/agent-readiness`,
	machineSteps: (runId: RunId) => `/api/machine/jobs/${runId}/steps`,
	machineResult: (runId: RunId) => `/api/machine/jobs/${runId}/result`,
} as const;

export const invitePagePath = (token: InviteToken) => `/invite/${token}`;
