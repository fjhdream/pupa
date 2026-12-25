import { z } from "zod";
import {
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	ProblemField,
	ReportedModels,
	RunnerFailure,
	RunStep,
} from "./events.ts";
import {
	ArtifactId,
	DeliveryId,
	ImageId,
	MachineConnectionId,
	MachineId,
	MachineToken,
	RunId,
	UserId,
	WorkspaceId,
	WorkspaceSyncId,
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
import { antigravityNotInstalled } from "./programs.ts";
import { pathOf, route } from "./route.ts";
import {
	AntigravityThinking,
	ClaudeThinking,
	CodexThinking,
	CursorThinking,
} from "./thinking.ts";
import {
	ArtifactName,
	artifactLimits,
	MachineMount,
	RoomArtifact,
	Sha256,
	SyncDirection,
	SyncMode,
	UnpushedWork,
	WorkspaceBacking,
	WorkspaceFileEntry,
	WorkspaceManifest,
} from "./workspaces.ts";

export { antigravityNotInstalled, MachineToken };

export const ProgramProbe = z
	.object({
		installed: z.boolean(),
		models: ReportedModels.optional(),
		loggedIn: z.boolean(),
		hint: z.string().trim().min(1).max(200).nullable(),
		// Since machine contract 1.2.0.
		problem: ProblemField,
	})
	.refine((probe) => {
		if (probe.loggedIn && !probe.installed) return false;
		const usable = probe.installed && probe.loggedIn;
		return usable ? probe.hint === null : probe.hint !== null;
	}, "a usable program has no hint; anything else names what to fix");
export type ProgramProbe = z.infer<typeof ProgramProbe>;

export const machineConnectionHeader = "x-pupa-connection";
export const machineRunEpochHeader = "x-pupa-run-epoch";
export const machineIdempotencyKeyHeader = "x-pupa-idempotency-key";

export const MachineProgramsReport = z.object({
	connectionId: MachineConnectionId,
	programs: z.object({
		"claude-code": ProgramProbe,
		codex: ProgramProbe,
		cursor: ProgramProbe,
		// Absent on reports from machine programs older than this contract.
		antigravity: ProgramProbe.default(antigravityNotInstalled),
	}),
});
export type MachineProgramsReport = z.infer<typeof MachineProgramsReport>;

// Since machine contract 2.7.0. Whose machine a token connects as.
export const MachineSelf = z.object({
	machineId: MachineId,
	name: z.string(),
	ownerId: UserId,
});
export type MachineSelf = z.infer<typeof MachineSelf>;

export const JobArtifactInput = z.object({
	id: ArtifactId,
	lineageKey: ArtifactName,
	name: ArtifactName,
	version: z.number().int().positive(),
	mediaType: z.string().trim().min(1).max(160),
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	sha256: Sha256,
	downloadUrl: z.string().min(1).optional(),
});
export type JobArtifactInput = z.infer<typeof JobArtifactInput>;

export const JobArtifactList = z.object({
	artifacts: z.array(JobArtifactInput),
});
export type JobArtifactList = z.infer<typeof JobArtifactList>;

export const inlineJobArtifactsLimit = 200;

export const MachineJobWorkspace = z.object({
	id: WorkspaceId,
	backing: WorkspaceBacking,
	syncMode: SyncMode,
	pullBeforeRun: z.boolean(),
	pushAfterRun: z.boolean(),
	remoteRevision: z.number().int().nonnegative(),
	artifacts: z.array(JobArtifactInput).max(inlineJobArtifactsLimit).default([]),
});
export type MachineJobWorkspace = z.infer<typeof MachineJobWorkspace>;

export const MachineJob = z.object({
	runId: RunId,
	prompt: z.string(),
	systemPrompt: z.string(),
	workspace: MachineJobWorkspace,
	agent: z.discriminatedUnion("runner", [
		z.object({
			runner: z.literal("claude-code"),
			model: ClaudeModel,
			permissions: ClaudePermissions.default(claudePermissionsDefault),
			thinking: ClaudeThinking.optional(),
		}),
		z.object({
			runner: z.literal("codex"),
			model: CodexModel,
			permissions: CodexPermissions.default(codexPermissionsDefault),
			thinking: CodexThinking.optional(),
		}),
		z.object({
			runner: z.literal("cursor"),
			model: CursorModel,
			permissions: CursorPermissions.default(cursorPermissionsDefault),
			thinking: CursorThinking.optional(),
		}),
		z.object({
			runner: z.literal("antigravity"),
			model: AntigravityModel,
			permissions: AntigravityPermissions.default(
				antigravityPermissionsDefault,
			),
			thinking: AntigravityThinking.optional(),
		}),
	]),
	images: z.array(MessageImage).max(imageLimits.maxCount).optional(),
	historyImages: z.array(MessageImage).max(100).optional(),
	epoch: z.int().positive().optional(),
	// Since machine contract 2.6.0. This run may ask the computer's owner to
	// run commands. Absent on servers that cannot take the request.
	ownerCommands: z.boolean().optional(),
	imageUrls: z.record(ImageId, z.string().min(1)).optional(),
	imageHashes: z.record(ImageId, Sha256).optional(),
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
	epoch: z.int().positive().optional(),
});
export type MachineStepsRequest = z.infer<typeof MachineStepsRequest>;

export const MachineHurry = z.object({ hurry: z.boolean() });
export type MachineHurry = z.infer<typeof MachineHurry>;

export const MachineHeldReport = z.object({
	connectionId: MachineConnectionId,
	runs: z
		.array(
			z.object({
				runId: RunId,
				phase: z.enum(["alive", "exited"]),
			}),
		)
		.max(8),
});
export type MachineHeldReport = z.infer<typeof MachineHeldReport>;

export const MachineHeldClaim = z.object({
	runIds: z.array(RunId).max(8),
});
export type MachineHeldClaim = z.infer<typeof MachineHeldClaim>;

export const MachineResultRequest = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("replied"),
		reply: z.string(),
		// Why the workspace did not sync after this reply. The reply stands.
		syncError: z.string().max(400).optional(),
		// Since machine contract 2.6.0.
		unpushed: UnpushedWork.optional(),
		epoch: z.int().positive().optional(),
	}),
	z.object({
		kind: z.literal("failed"),
		failure: RunnerFailure,
		epoch: z.int().positive().optional(),
	}),
]);
export type MachineResultRequest = z.infer<typeof MachineResultRequest>;

// Since machine contract 2.6.0. The machine sends the same request, with the
// same id, until the answer is no longer "waiting".
export const MachineCommandRequest = z.object({
	command: OwnerCommand,
	epoch: z.int().positive().optional(),
});
export type MachineCommandRequest = z.infer<typeof MachineCommandRequest>;

export const MachineCommandAnswer = z.object({
	answer: z.enum(["waiting", "allowed", "refused", "parked"]),
});
export type MachineCommandAnswer = z.infer<typeof MachineCommandAnswer>;

export const MachineRunReport = z.object({
	runId: RunId,
	epoch: z.int().nonnegative().default(0),
	phase: z.enum(["alive", "exited"]),
});
export type MachineRunReport = z.infer<typeof MachineRunReport>;

export const MachineHeartbeatRequest = z.object({
	connectionId: MachineConnectionId,
	register: z.boolean().optional(),
	contractVersion: z.string().min(1).optional(),
	programs: MachineProgramsReport.shape.programs.optional(),
	mounts: z.array(MachineMount).max(32).optional(),
	runs: z.array(MachineRunReport).max(64).default([]),
});
export type MachineHeartbeatRequest = z.infer<typeof MachineHeartbeatRequest>;

export const MachineHeartbeatResponse = z.object({
	replaced: z.boolean(),
	hurry: z.boolean(),
	leaseTtlMs: z.int().positive(),
	keepRunIds: z.array(RunId),
	abortRunIds: z.array(RunId),
});
export type MachineHeartbeatResponse = z.infer<typeof MachineHeartbeatResponse>;

export const MachinePullRequest = z.object({
	connectionId: MachineConnectionId,
	freeSlots: z.int().min(0).max(64),
	waitMs: z.int().min(0).max(30_000).default(0),
});
export type MachinePullRequest = z.infer<typeof MachinePullRequest>;

export const MachineSyncTask = z.object({
	syncId: WorkspaceSyncId,
	workspaceId: WorkspaceId,
	deliveryId: DeliveryId,
	backing: WorkspaceBacking,
	direction: SyncDirection,
	remoteRevision: z.number().int().nonnegative(),
	artifacts: z.array(JobArtifactInput).max(inlineJobArtifactsLimit).default([]),
});
export type MachineSyncTask = z.infer<typeof MachineSyncTask>;

export const CommitWorkspaceManifestRequest = z.object({
	expectedRevision: z.number().int().nonnegative(),
	files: z.array(WorkspaceFileEntry).max(artifactLimits.maxWorkspaceFiles),
});
export type CommitWorkspaceManifestRequest = z.infer<
	typeof CommitWorkspaceManifestRequest
>;

export const CompleteWorkspaceSyncRequest = z.discriminatedUnion("ok", [
	z.object({
		ok: z.literal(true),
		remoteRevision: z.number().int().nonnegative().optional(),
	}),
	z.object({
		ok: z.literal(false),
		error: z.string().trim().min(1).max(400),
	}),
]);
export type CompleteWorkspaceSyncRequest = z.infer<
	typeof CompleteWorkspaceSyncRequest
>;

export const PublishedWorkspaceArtifact = z.object({
	artifact: RoomArtifact,
});
export type PublishedWorkspaceArtifact = z.infer<
	typeof PublishedWorkspaceArtifact
>;

export const UploadedWorkspaceBlob = z.object({
	sha256: Sha256,
	bytes: z.number().int().nonnegative(),
});
export type UploadedWorkspaceBlob = z.infer<typeof UploadedWorkspaceBlob>;

export const MachineDirectUploadTarget = z.object({
	method: z.literal("PUT"),
	url: z.string().min(1),
	headers: z.record(z.string(), z.string()),
});
export type MachineDirectUploadTarget = z.infer<
	typeof MachineDirectUploadTarget
>;

export const CreateWorkspaceBlobUploadRequest = z.object({
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
});
export type CreateWorkspaceBlobUploadRequest = z.infer<
	typeof CreateWorkspaceBlobUploadRequest
>;

export const CreatedWorkspaceBlobUpload = z.object({
	upload: MachineDirectUploadTarget.nullable(),
	// The workspace already holds these bytes, so the upload can be skipped.
	stored: z.boolean().optional(),
});
export type CreatedWorkspaceBlobUpload = z.infer<
	typeof CreatedWorkspaceBlobUpload
>;

export const CreateWorkspaceArtifactUploadRequest = z.object({
	name: z.string().trim().min(1).max(artifactLimits.maxNameChars),
	mediaType: z
		.string()
		.trim()
		.min(1)
		.max(160)
		.default("application/octet-stream"),
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	summary: z.string().trim().max(400).optional(),
});
export type CreateWorkspaceArtifactUploadRequest = z.infer<
	typeof CreateWorkspaceArtifactUploadRequest
>;

export const CreatedWorkspaceArtifactUpload = z.object({
	artifactId: ArtifactId,
	upload: MachineDirectUploadTarget.nullable(),
});
export type CreatedWorkspaceArtifactUpload = z.infer<
	typeof CreatedWorkspaceArtifactUpload
>;

export const CompleteWorkspaceArtifactUploadRequest = z.object({
	name: z.string().trim().min(1).max(artifactLimits.maxNameChars),
	mediaType: z
		.string()
		.trim()
		.min(1)
		.max(160)
		.default("application/octet-stream"),
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	summary: z.string().trim().max(400).optional(),
});
export type CompleteWorkspaceArtifactUploadRequest = z.infer<
	typeof CompleteWorkspaceArtifactUploadRequest
>;

export const MachinePullResponse = z.object({
	replaced: z.boolean(),
	jobs: z.array(MachineJob),
	abortRunIds: z.array(RunId),
	syncTasks: z.array(MachineSyncTask).default([]),
});
export type MachinePullResponse = z.infer<typeof MachinePullResponse>;

// Every route the machine program calls, with its token as the credential. The
// server no longer serves jobs, programs and held, which only 1.x used. The
// recorded 2.x samples still name them, so they leave with contract 3.0.0.
export const machineApi = {
	self: route({
		method: "GET",
		pattern: "/api/machine/self",
		access: "machine",
		reply: MachineSelf,
	}),
	jobs: route({
		method: "GET",
		pattern: "/api/machine/jobs",
		access: "machine",
		reply: MachineEvent,
		stream: true,
	}),
	heartbeat: route({
		method: "POST",
		pattern: "/api/machine/heartbeat",
		access: "machine",
		body: MachineHeartbeatRequest,
		reply: MachineHeartbeatResponse,
	}),
	pull: route({
		method: "POST",
		pattern: "/api/machine/pull",
		access: "machine",
		body: MachinePullRequest,
		reply: MachinePullResponse,
	}),
	programs: route({
		method: "POST",
		pattern: "/api/machine/programs",
		access: "machine",
		body: MachineProgramsReport,
	}),
	held: route({
		method: "POST",
		pattern: "/api/machine/held",
		access: "machine",
		body: MachineHeldReport,
		reply: MachineHeldClaim,
	}),
	hurry: route({
		method: "POST",
		pattern: "/api/machine/hurry",
		access: "machine",
		body: z.object({}),
		reply: MachineHurry,
	}),
	steps: route({
		method: "POST",
		pattern: "/api/machine/jobs/:runId/steps",
		access: "machine",
		params: z.object({ runId: RunId }),
		body: MachineStepsRequest,
	}),
	result: route({
		method: "POST",
		pattern: "/api/machine/jobs/:runId/result",
		access: "machine",
		params: z.object({ runId: RunId }),
		body: MachineResultRequest,
	}),
	command: route({
		method: "POST",
		pattern: "/api/machine/jobs/:runId/commands",
		access: "machine",
		params: z.object({ runId: RunId }),
		body: MachineCommandRequest,
		reply: MachineCommandAnswer,
	}),
	jobImage: route({
		method: "GET",
		pattern: "/api/machine/jobs/:runId/images/:imageId",
		access: "machine",
		params: z.object({ runId: RunId, imageId: ImageId }),
	}),
	workspaceManifest: route({
		method: "GET",
		pattern: "/api/machine/workspaces/:workspaceId/manifest",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId }),
		reply: WorkspaceManifest,
	}),
	commitWorkspaceManifest: route({
		method: "POST",
		pattern: "/api/machine/workspaces/:workspaceId/manifest",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId }),
		body: CommitWorkspaceManifestRequest,
		reply: WorkspaceManifest,
	}),
	downloadWorkspaceBlob: route({
		method: "GET",
		pattern: "/api/machine/workspaces/:workspaceId/blobs/:sha256",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId, sha256: Sha256 }),
	}),
	uploadWorkspaceBlob: route({
		method: "PUT",
		pattern: "/api/machine/workspaces/:workspaceId/blobs/:sha256",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId, sha256: Sha256 }),
		reply: UploadedWorkspaceBlob,
	}),
	createWorkspaceBlobUpload: route({
		method: "POST",
		pattern: "/api/machine/workspaces/:workspaceId/blobs/:sha256/uploads",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId, sha256: Sha256 }),
		body: CreateWorkspaceBlobUploadRequest,
		reply: CreatedWorkspaceBlobUpload,
	}),
	completeWorkspaceBlobUpload: route({
		method: "POST",
		pattern: "/api/machine/workspaces/:workspaceId/blobs/:sha256/complete",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId, sha256: Sha256 }),
		reply: UploadedWorkspaceBlob,
	}),
	workspaceArtifacts: route({
		method: "GET",
		pattern: "/api/machine/workspaces/:workspaceId/artifacts",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId }),
		reply: JobArtifactList,
	}),
	downloadWorkspaceArtifact: route({
		method: "GET",
		pattern: "/api/machine/workspaces/:workspaceId/artifacts/:artifactId",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId, artifactId: ArtifactId }),
	}),
	publishWorkspaceArtifact: route({
		method: "POST",
		pattern: "/api/machine/workspaces/:workspaceId/artifacts",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId }),
		reply: PublishedWorkspaceArtifact,
	}),
	createWorkspaceArtifactUpload: route({
		method: "POST",
		pattern: "/api/machine/workspaces/:workspaceId/artifacts/uploads",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId }),
		body: CreateWorkspaceArtifactUploadRequest,
		reply: CreatedWorkspaceArtifactUpload,
	}),
	completeWorkspaceArtifactUpload: route({
		method: "POST",
		pattern:
			"/api/machine/workspaces/:workspaceId/artifacts/:artifactId/complete",
		access: "machine",
		params: z.object({ workspaceId: WorkspaceId, artifactId: ArtifactId }),
		body: CompleteWorkspaceArtifactUploadRequest,
		reply: PublishedWorkspaceArtifact,
	}),
	completeWorkspaceSync: route({
		method: "POST",
		pattern: "/api/machine/workspace-syncs/:syncId/complete",
		access: "machine",
		params: z.object({ syncId: WorkspaceSyncId }),
		body: CompleteWorkspaceSyncRequest,
	}),
} as const;

// Paths built from machineApi, for tests that send raw requests.
export const machinePaths = {
	self: pathOf(machineApi.self),
	jobs: pathOf(machineApi.jobs),
	heartbeat: pathOf(machineApi.heartbeat),
	pull: pathOf(machineApi.pull),
	programs: pathOf(machineApi.programs),
	held: pathOf(machineApi.held),
	hurry: pathOf(machineApi.hurry),
	steps: (runId: RunId) => pathOf(machineApi.steps, { runId }),
	result: (runId: RunId) => pathOf(machineApi.result, { runId }),
	jobImage: (runId: RunId, imageId: ImageId) =>
		pathOf(machineApi.jobImage, { runId, imageId }),
	workspaceManifest: (workspaceId: WorkspaceId) =>
		pathOf(machineApi.workspaceManifest, { workspaceId }),
	commitWorkspaceManifest: (workspaceId: WorkspaceId) =>
		pathOf(machineApi.commitWorkspaceManifest, { workspaceId }),
	downloadWorkspaceBlob: (workspaceId: WorkspaceId, sha256: Sha256) =>
		pathOf(machineApi.downloadWorkspaceBlob, { workspaceId, sha256 }),
	uploadWorkspaceBlob: (workspaceId: WorkspaceId, sha256: Sha256) =>
		pathOf(machineApi.uploadWorkspaceBlob, { workspaceId, sha256 }),
	createWorkspaceBlobUpload: (workspaceId: WorkspaceId, sha256: Sha256) =>
		pathOf(machineApi.createWorkspaceBlobUpload, { workspaceId, sha256 }),
	completeWorkspaceBlobUpload: (workspaceId: WorkspaceId, sha256: Sha256) =>
		pathOf(machineApi.completeWorkspaceBlobUpload, { workspaceId, sha256 }),
	workspaceArtifacts: (workspaceId: WorkspaceId) =>
		pathOf(machineApi.workspaceArtifacts, { workspaceId }),
	downloadWorkspaceArtifact: (
		workspaceId: WorkspaceId,
		artifactId: ArtifactId,
	) =>
		pathOf(machineApi.downloadWorkspaceArtifact, { workspaceId, artifactId }),
	publishWorkspaceArtifact: (workspaceId: WorkspaceId) =>
		pathOf(machineApi.publishWorkspaceArtifact, { workspaceId }),
	createWorkspaceArtifactUpload: (workspaceId: WorkspaceId) =>
		pathOf(machineApi.createWorkspaceArtifactUpload, { workspaceId }),
	completeWorkspaceArtifactUpload: (
		workspaceId: WorkspaceId,
		artifactId: ArtifactId,
	) =>
		pathOf(machineApi.completeWorkspaceArtifactUpload, {
			workspaceId,
			artifactId,
		}),
	completeWorkspaceSync: (syncId: WorkspaceSyncId) =>
		pathOf(machineApi.completeWorkspaceSync, { syncId }),
} as const;
