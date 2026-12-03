import { z } from "zod";
import {
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	ProblemField,
	RunnerFailure,
	RunStep,
} from "./events.ts";
import {
	ImageId,
	MachineConnectionId,
	RunId,
	WorkspaceProbeId,
} from "./ids.ts";
import { imageLimits, MessageImage } from "./images.ts";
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
import { pathOf, route } from "./route.ts";
import {
	AntigravityThinking,
	ClaudeThinking,
	CodexThinking,
	CursorThinking,
} from "./thinking.ts";

export const antigravityNotInstalled = (): ProgramProbe => ({
	installed: false,
	loggedIn: false,
	problem: "missing",
	hint: "没有安装 Antigravity CLI。请先安装 Antigravity CLI（命令 agy），然后重新连接这台机器。",
});

export const MachineToken = z
	.string()
	.regex(/^pmt_[A-Za-z0-9_-]{43}$/)
	.brand<"MachineToken">();
export type MachineToken = z.infer<typeof MachineToken>;

export const ProgramProbe = z
	.object({
		installed: z.boolean(),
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
	epoch: z.int().positive().optional(),
	imageUrls: z.record(ImageId, z.string().min(1)).optional(),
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
		epoch: z.int().positive().optional(),
	}),
	z.object({
		kind: z.literal("failed"),
		failure: RunnerFailure,
		epoch: z.int().positive().optional(),
	}),
]);
export type MachineResultRequest = z.infer<typeof MachineResultRequest>;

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

// Since machine contract 1.11.0. The server asks a connected computer
// whether an absolute path is a directory there.
export const WorkspaceProbeOffer = z.object({
	id: WorkspaceProbeId,
	path: z.string().min(1).max(4096),
});
export type WorkspaceProbeOffer = z.infer<typeof WorkspaceProbeOffer>;

export const WorkspaceProbeWait = z.object({
	waitMs: z.int().min(0).max(30_000).default(0),
});
export type WorkspaceProbeWait = z.infer<typeof WorkspaceProbeWait>;

export const WorkspaceProbeWaitReply = z.object({
	probe: WorkspaceProbeOffer.nullable(),
});
export type WorkspaceProbeWaitReply = z.infer<typeof WorkspaceProbeWaitReply>;

export const WorkspaceProbeReport = z
	.object({
		found: z.boolean(),
		path: z.string().min(1).max(4096).nullable(),
	})
	.refine(
		(report) => report.found === (report.path !== null),
		"found is true only together with the directory's real path",
	);
export type WorkspaceProbeReport = z.infer<typeof WorkspaceProbeReport>;

export const MachinePullResponse = z.object({
	replaced: z.boolean(),
	jobs: z.array(MachineJob),
	abortRunIds: z.array(RunId),
});
export type MachinePullResponse = z.infer<typeof MachinePullResponse>;

// Every route the machine program calls, with its token as the credential.
export const machineApi = {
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
	jobImage: route({
		method: "GET",
		pattern: "/api/machine/jobs/:runId/images/:imageId",
		access: "machine",
		params: z.object({ runId: RunId, imageId: ImageId }),
	}),
	workspaceProbes: route({
		method: "POST",
		pattern: "/api/machine/workspace-probes",
		access: "machine",
		body: WorkspaceProbeWait,
		reply: WorkspaceProbeWaitReply,
	}),
	workspaceProbeReport: route({
		method: "POST",
		pattern: "/api/machine/workspace-probes/:id",
		access: "machine",
		params: z.object({ id: WorkspaceProbeId }),
		body: WorkspaceProbeReport,
	}),
} as const;

// Paths built from machineApi, for tests that send raw requests.
export const machinePaths = {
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
	workspaceProbes: pathOf(machineApi.workspaceProbes),
	workspaceProbeReport: (id: WorkspaceProbeId) =>
		pathOf(machineApi.workspaceProbeReport, { id }),
} as const;
