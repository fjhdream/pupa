import { z } from "zod";
import { CheckOutcome, checkLimits, ProposedCheck } from "./checks.ts";
import { ContextPatch } from "./context.ts";
import {
	ArtifactId,
	CheckId,
	DeliveryId,
	EditionId,
	MachineId,
	MemberId,
	MessageId,
	OwnerCommandId,
	RunId,
	UserId,
	WorkspaceId,
} from "./ids.ts";
import { imageLimits, MessageImage } from "./images.ts";
import { OwnerCommand } from "./owner-commands.ts";
import {
	AntigravityPermissions,
	antigravityPermissionsDefault,
	ClaudePermissions,
	CodexPermissions,
	CursorPermissions,
	claudePermissionsDefault,
	codexPermissionsDefault,
	cursorPermissionsDefault,
} from "./permissions.ts";
import {
	AntigravityThinking,
	ClaudeThinking,
	CodexThinking,
	CursorThinking,
	Thinking,
} from "./thinking.ts";
import {
	AcceptanceStrategy,
	AgentWorkspace,
	ArtifactName,
	MessageSyncOverride,
	RoomArtifact,
	SyncMode,
	UnpushedWork,
	WorkspaceBacking,
} from "./workspaces.ts";

export const Handle = z
	.string()
	.trim()
	.toLowerCase()
	.regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
	.brand<"Handle">();
export type Handle = z.infer<typeof Handle>;

export const handleFromName = (name: string): Handle | null => {
	const parsed = Handle.safeParse(
		name
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^[-_]+|[-_]+$/g, "")
			.slice(0, 32),
	);
	return parsed.success ? parsed.data : null;
};

// Older machine programs decode jobs with closed enums.
export const legacyModels = {
	"claude-code": [
		"claude-opus-5-5",
		"claude-sonnet-5-5",
		"claude-haiku-5-5",
		"claude-fable-5-2",
	],
	codex: [
		"gpt-6.2-sol",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6-sol",
		"gpt-6-luna",
	],
	cursor: ["grok-4.7", "grok-4.6", "grok-4.5", "composer-2.5"],
	antigravity: [
		"gemini-4-hydrogen",
		"gemini-4-carbon",
		"gemini-4-neon",
		"gemini-pro-orchestrator",
		"claude-sonnet-5-5",
		"claude-opus-5-5",
	],
} as const;

export const ClaudeModel = z.enum([
	...legacyModels["claude-code"],
	"opus",
	"sonnet",
	"haiku",
	"fable",
]);
export type ClaudeModel = z.infer<typeof ClaudeModel>;

const versionedModel = z.string().regex(/^\d+(?:\.\d+)?(?:-[a-z0-9]+)*$/);
export const CodexModel = z
	.templateLiteral(["gpt-", versionedModel])
	.refine((id) => id.length <= 80);
export type CodexModel = z.infer<typeof CodexModel>;

export const CursorModel = z.union([
	z.templateLiteral(["grok-", versionedModel]).refine((id) => id.length <= 80),
	z.literal("composer-2.5"),
]);
export type CursorModel = z.infer<typeof CursorModel>;

// Antigravity takes effort separately from the base model ID.
export const AntigravityModel = z
	.union([
		z.templateLiteral([
			"gemini-",
			z.string().regex(/^(?:\d+(?:\.\d+)?|pro)(?:-[a-z0-9]+)+$/),
		]),
		z.templateLiteral(["claude-", z.string().regex(/^[a-z]+-\d+(?:-\d+)*$/)]),
	])
	.refine(
		(id) => id.length <= 80 && !/-(?:low|medium|high|xhigh|max)$/.test(id),
	);
export type AntigravityModel = z.infer<typeof AntigravityModel>;

const modelSchemas = {
	"claude-code": ClaudeModel,
	codex: CodexModel,
	cursor: CursorModel,
	antigravity: AntigravityModel,
};

export const ReportedModels = z
	.array(
		z
			.string()
			.max(80)
			.regex(/^[a-z0-9][a-z0-9.-]*$/),
	)
	.max(64);

export const AgentHost = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("server") }),
	z.object({
		kind: z.literal("machine"),
		machineId: MachineId,
		machineName: z.string().min(1).max(60),
		// Since web contract 5.1.0: the server runs this machine's program in a
		// cloud sandbox it wakes on demand. Older pages see a plain machine.
		sandbox: z.literal(true).optional(),
	}),
]);
export type AgentHost = z.infer<typeof AgentHost>;

const machineHost = z.object({
	kind: z.literal("machine"),
	machineId: MachineId,
	machineName: z.string().min(1).max(60),
});

export const AgentConfig = z.discriminatedUnion("runner", [
	z.object({
		runner: z.literal("claude-code"),
		model: ClaudeModel,
		host: AgentHost,
		permissions: ClaudePermissions.default(claudePermissionsDefault),
		thinking: ClaudeThinking.optional(),
		workspace: AgentWorkspace.optional(),
	}),
	z.object({
		runner: z.literal("codex"),
		model: CodexModel,
		host: machineHost,
		permissions: CodexPermissions.default(codexPermissionsDefault),
		thinking: CodexThinking.optional(),
		workspace: AgentWorkspace.optional(),
	}),
	z.object({
		runner: z.literal("cursor"),
		model: CursorModel,
		host: machineHost,
		permissions: CursorPermissions.default(cursorPermissionsDefault),
		thinking: CursorThinking.optional(),
		workspace: AgentWorkspace.optional(),
	}),
	z.object({
		runner: z.literal("antigravity"),
		model: AntigravityModel,
		host: machineHost,
		permissions: AntigravityPermissions.default(antigravityPermissionsDefault),
		thinking: AntigravityThinking.optional(),
		workspace: AgentWorkspace.optional(),
	}),
]);
export type AgentConfig = z.infer<typeof AgentConfig>;
export type RunnerKind = AgentConfig["runner"];
export type AgentModel = AgentConfig["model"];

// Why a program on a member's machine cannot run yet. The page words each
// one; a value this page does not know reads as undefined, and the page
// falls back to the hint the server or machine wrote.
export const ProbeProblem = z.enum([
	"missing",
	"logged-out",
	"login-unknown",
	"timeout",
	"broken",
	"outdated",
	"inside-workspace",
	"machine-outdated",
]);
export type ProbeProblem = z.infer<typeof ProbeProblem>;
export const ProblemField = ProbeProblem.optional().catch(undefined);

// Why an agent on a member's machine cannot be mentioned or run.
export const BlockedState = z.enum([
	"revoked",
	"offline",
	"checking",
	"not-ready",
]);
export type BlockedState = z.infer<typeof BlockedState>;

export const runnerOrder = [
	"claude-code",
	"codex",
	"cursor",
	"antigravity",
] as const satisfies readonly RunnerKind[];

const builtInModels = {
	"claude-code": ClaudeModel.options,
	codex: [
		"gpt-6.3-astra",
		"gpt-6.2-astra",
		...legacyModels.codex,
		"gpt-6-astra",
		"gpt-5.6-luna",
	],
	cursor: [
		"grok-4.7",
		"grok-4.7-build-fast",
		"grok-4.6",
		"grok-4.5",
		"composer-2.5",
	],
	antigravity: [
		...legacyModels.antigravity,
		"gemini-pro-orchestrator-neon",
		"gemini-4-argon",
	],
} as const satisfies {
	[K in RunnerKind]: ReadonlyArray<
		Extract<AgentConfig, { runner: K }>["model"]
	>;
};

export const defaultModel = {
	"claude-code": "claude-opus-5-5",
	codex: builtInModels.codex[0],
	cursor: builtInModels.cursor[0],
	antigravity: builtInModels.antigravity[0],
} as const;

export function reportedModelsFor(
	runner: RunnerKind,
	candidates: readonly string[],
): AgentModel[] {
	const ids = new Set<AgentModel>();
	for (const candidate of candidates) {
		const parsed = modelSchemas[runner].safeParse(candidate);
		if (parsed.success) ids.add(parsed.data);
		if (ids.size === 64) break;
	}
	return [...ids];
}

export function modelsFor(
	runner: RunnerKind,
	reported?: readonly string[],
): readonly AgentModel[] {
	if (reported?.length) {
		const ids = reportedModelsFor(runner, reported);
		if (ids.length) return ids;
	}
	return builtInModels[runner];
}

export const Role = z.enum(["owner", "member"]);
export type Role = z.infer<typeof Role>;

const memberBase = {
	id: MemberId,
	handle: Handle,
	displayName: z.string().min(1).max(60),
};

export const HumanMember = z.object({
	...memberBase,
	kind: z.literal("human"),
	userId: UserId,
	role: Role,
});
export type HumanMember = z.infer<typeof HumanMember>;

export const AgentMember = z.object({
	...memberBase,
	kind: z.literal("agent"),
	agent: AgentConfig,
});
export type AgentMember = z.infer<typeof AgentMember>;

export const Member = z.discriminatedUnion("kind", [HumanMember, AgentMember]);
export type Member = z.infer<typeof Member>;

export const Message = z
	.object({
		id: MessageId,
		authorId: MemberId,
		body: z.string(),
		mentions: z.array(MemberId),
		images: z.array(MessageImage).max(imageLimits.maxCount).optional(),
	})
	.refine(
		(message) => message.body.length > 0 || (message.images?.length ?? 0) > 0,
	);
export type Message = z.infer<typeof Message>;

export const RunStep = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("note"), text: z.string() }),
	z.object({
		kind: z.literal("tool"),
		callId: z.string(),
		tool: z.string(),
		summary: z.string(),
	}),
	z.object({
		kind: z.literal("tool-result"),
		callId: z.string(),
		ok: z.boolean(),
	}),
]);
export type RunStep = z.infer<typeof RunStep>;

const AgentFailure = z.object({
	reason: z.literal("agent"),
	detail: z.string(),
});
const SandboxFailure = z.object({
	reason: z.literal("sandbox-unavailable"),
	detail: z.string(),
});

export const RunnerFailure = z.discriminatedUnion("reason", [
	AgentFailure,
	SandboxFailure,
]);
export type RunnerFailure = z.infer<typeof RunnerFailure>;

export const RunFailure = z.discriminatedUnion("reason", [
	AgentFailure,
	SandboxFailure,
	z.object({ reason: z.literal("no-reply") }),
	z.object({ reason: z.literal("machine-offline"), machineName: z.string() }),
	z.object({
		reason: z.literal("machine-disconnected"),
		machineName: z.string(),
	}),
	z.object({
		reason: z.literal("machine-revoked"),
		machineName: z.string(),
	}),
	z.object({
		reason: z.literal("machine-not-ready"),
		machineName: z.string(),
		runner: z.enum(runnerOrder),
		// Since contract 1.2.0. Older stored events carry only the hint.
		state: BlockedState.optional().catch(undefined),
		problem: ProblemField,
		hint: z.string(),
	}),
	z.object({ reason: z.literal("server-restarted") }),
]);
export type RunFailure = z.infer<typeof RunFailure>;

export const RunOutcome = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("succeeded"), replyMessageId: MessageId }),
	z.object({ kind: z.literal("failed"), failure: RunFailure }),
	z.object({ kind: z.literal("cancelled") }),
]);
export type RunOutcome = z.infer<typeof RunOutcome>;

export const EditionSnapshot = z.object({
	id: EditionId,
	number: z.number().int().positive(),
	summary: z.string().trim().max(400),
	artifactIds: z.array(ArtifactId).max(64),
	basedOnEditionId: EditionId.nullable(),
});
export type EditionSnapshot = z.infer<typeof EditionSnapshot>;

export const EventBody = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("member.joined"), member: Member }),
	z.object({ kind: z.literal("message.posted"), message: Message }),
	z.object({
		kind: z.literal("run.queued"),
		run: z.object({
			id: RunId,
			agentId: MemberId,
			triggerMessageId: MessageId,
			// Concrete native values at send time. Absent on runs queued
			// before this field existed.
			thinking: Thinking.optional(),
			sync: MessageSyncOverride.optional(),
			// How far this run sits from the human message that started the
			// chain. A run a human triggered is hop 1 and stores nothing;
			// a run an agent handed over carries its hop. Since contract 3.1.0.
			hop: z.number().int().min(1).optional(),
			// Since contract 3.3.0. A run the room started itself to fix a
			// failing agreed check. One per failure, and a repair run never
			// asks for another, so a red check costs at most one extra run.
			repair: z.boolean().optional(),
			// Since contract 5.2.0. The owner said yes, but the asking run did not
			// use it. This run may claim that one command, once.
			continues: OwnerCommandId.optional(),
		}),
	}),
	z.object({ kind: z.literal("run.started"), runId: RunId }),
	z.object({
		kind: z.literal("run.waiting"),
		runId: RunId,
		since: z.iso.datetime(),
		deadline: z.iso.datetime(),
	}),
	z.object({ kind: z.literal("run.recovering"), runId: RunId }),
	z.object({
		kind: z.literal("run.resumed"),
		runId: RunId,
		interruptedMs: z.number().int().nonnegative(),
		reran: z.boolean(),
	}),
	z.object({
		kind: z.literal("run.progress"),
		runId: RunId,
		step: RunStep,
		// Since web contract 1.10.0. The machine step batch the step came in.
		// Steps from the server's own runner carry none.
		batch: z.int().nonnegative().optional(),
	}),
	z.object({
		kind: z.literal("run.finished"),
		runId: RunId,
		outcome: RunOutcome,
		// Since contract 5.2.0. Commits the run left on the computer.
		unpushed: UnpushedWork.optional(),
	}),
	z.object({
		// Since contract 5.2.0. An agent asking the owner of its computer to
		// run one command it may not run itself.
		kind: z.literal("command.requested"),
		runId: RunId,
		// The member who owns the computer, the only one who may answer.
		ownerId: MemberId,
		command: OwnerCommand,
	}),
	z.object({
		// Since contract 5.2.0. Nobody answered while the run stood still, so
		// the run goes on. The request stays open.
		kind: z.literal("command.parked"),
		commandId: OwnerCommandId,
	}),
	z.object({
		// Since contract 5.2.0. Only the owner of the computer decides.
		kind: z.literal("command.decided"),
		commandId: OwnerCommandId,
		by: MemberId,
		allowed: z.boolean(),
		// Since contract 5.4.0. The owner turned on auto-approve for the
		// computer, so the server allowed it for them without a click.
		auto: z.literal(true).optional(),
	}),
	z.object({
		// Since contract 5.2.0. This run used the yes. `claimId` is the request
		// it made, so a retry of the same request still reads as allowed and a
		// second request does not.
		kind: z.literal("command.claimed"),
		commandId: OwnerCommandId,
		runId: RunId,
		claimId: OwnerCommandId,
	}),
	z.object({
		kind: z.literal("context.patched"),
		authorId: MemberId,
		patches: z.array(ContextPatch).min(1).max(20),
	}),
	z.object({
		kind: z.literal("recovery.failed"),
		machineId: MachineId,
		machineName: z.string().min(1).max(60),
		runIds: z.array(RunId).min(1).max(8),
		cause: z.enum(["timeout", "revoked"]),
	}),
	z.object({
		kind: z.literal("artifact.published"),
		artifact: RoomArtifact,
	}),
	z.object({
		kind: z.literal("artifact.accepted"),
		artifactId: ArtifactId,
		lineageKey: ArtifactName,
		acceptedBy: MemberId,
		strategy: AcceptanceStrategy,
		note: z.string().trim().max(400).optional(),
	}),
	z.object({
		// Since contract 3.2.0. An agent proposing what "done" means for this
		// delivery. It changes nothing until a human agrees.
		kind: z.literal("check.proposed"),
		proposedBy: MemberId,
		checks: z.array(ProposedCheck).min(1).max(checkLimits.perReply),
	}),
	z.object({
		// Since contract 3.2.0. A human freezing or dropping one proposed
		// check. Only a human decides, so an agent cannot grade itself.
		kind: z.literal("check.decided"),
		checkId: CheckId,
		by: MemberId,
		agreed: z.boolean(),
		// Since contract 3.4.0. The person agreed on a page that says Pupa
		// runs this command on the server after every turn. A check agreed
		// without it stays a criterion the room shows and never runs.
		authorizesRun: z.boolean().optional(),
	}),
	z.object({
		// Since contract 3.3.0. What happened when the room ran one agreed
		// check in the delivery's workspace after a run. A failing check is
		// red in the room and blocks nothing; it asks for one repair run.
		kind: z.literal("check.ran"),
		checkId: CheckId,
		// The run whose reply the check was run against.
		runId: RunId,
		outcome: CheckOutcome,
	}),
	z.object({
		kind: z.literal("workspace.updated"),
		workspaceId: WorkspaceId,
		memberId: MemberId,
		backing: WorkspaceBacking.optional(),
		syncMode: SyncMode,
		remoteRevision: z.number().int().nonnegative().optional(),
		lastSyncedAt: z.iso.datetime().nullable().optional(),
		lastSyncError: z.string().trim().max(400).nullable().optional(),
	}),
	z.object({
		kind: z.literal("delivery.review_requested"),
		requestedBy: MemberId,
		summary: z.string().trim().max(400).optional(),
	}),
	z.object({
		kind: z.literal("edition.finalized"),
		edition: EditionSnapshot,
		finalizedBy: MemberId,
		strategy: AcceptanceStrategy,
	}),
	z.object({
		kind: z.literal("delivery.reopened"),
		reopenedBy: MemberId,
		fromEditionId: EditionId,
		reason: z.string().trim().max(400).optional(),
	}),
]);
export type EventBody = z.infer<typeof EventBody>;

export const EventEnvelope = z.object({
	deliveryId: DeliveryId,
	seq: z.number().int().positive(),
	at: z.iso.datetime(),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const TimelineEvent = EventEnvelope.and(EventBody);
export type TimelineEvent = EventEnvelope & EventBody;
