import { z } from "zod";
import {
	ClaudeModel,
	CodexModel,
	CursorModel,
	RunnerFailure,
	RunStep,
} from "./events.ts";
import { MachineConnectionId, RunId } from "./ids.ts";
import {
	ClaudePermissions,
	CodexPermissions,
	CursorPermissions,
	claudePermissionsDefault,
	codexPermissionsDefault,
	cursorPermissionsDefault,
} from "./permissions.ts";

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

export const machinePaths = {
	jobs: "/api/machine/jobs",
	programs: "/api/machine/programs",
	steps: (runId: RunId) => `/api/machine/jobs/${runId}/steps`,
	result: (runId: RunId) => `/api/machine/jobs/${runId}/result`,
} as const;
