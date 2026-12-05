import type {
	AgentModel,
	RunStep,
} from "../../packages/contract/src/events.ts";
import type { ImageMediaType } from "../../packages/contract/src/images.ts";
import type { RunPermissions } from "../../packages/contract/src/permissions.ts";
import type { Thinking } from "../../packages/contract/src/thinking.ts";
import { RunnerFailedError, runnerFailureOf } from "./runner-failure.ts";
import { workspaceScrubber } from "./runners/scrub.ts";
import type { ExecutionWorkspace } from "./workspace.ts";

// What runs one agent turn, on the server or on a member's machine.
export type RunImage = {
	path: string;
	mediaType: ImageMediaType;
	name: string;
};

export type RunRequest = {
	prompt: string;
	systemPrompt: string;
	workspace: ExecutionWorkspace;
	model: AgentModel;
	signal: AbortSignal;
	permissions?: RunPermissions;
	thinking?: Thinking;
	images?: readonly RunImage[];
};
export type AgentRunner = (
	request: RunRequest,
	emit: (step: RunStep) => void,
) => Promise<{ reply: string }>;
export type Runners = {
	readonly "claude-code": AgentRunner;
	readonly codex?: AgentRunner;
	readonly cursor?: AgentRunner;
	readonly antigravity?: AgentRunner;
};

const scrubStep = (step: RunStep, scrub: (text: string) => string): RunStep => {
	switch (step.kind) {
		case "note":
			return { ...step, text: scrub(step.text) };
		case "tool":
			return { ...step, summary: scrub(step.summary) };
		case "tool-result":
			return step;
		default: {
			const _exhaustive: never = step;
			return _exhaustive;
		}
	}
};

export const hidingWorkspace =
	(runner: AgentRunner): AgentRunner =>
	async (request, emit) => {
		const scrub = workspaceScrubber([
			request.workspace.rootPath,
			...request.workspace.redactRoots,
		]);
		try {
			const { reply } = await runner(request, (step) =>
				emit(scrubStep(step, scrub)),
			);
			return { reply: scrub(reply) };
		} catch (error) {
			const failure = runnerFailureOf(error);
			throw new RunnerFailedError({
				...failure,
				detail: scrub(failure.detail),
			});
		}
	};
