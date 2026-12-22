import { statSync } from "node:fs";
import {
	blockedDeliverySentence,
	firstBlockedDelivery,
} from "../../packages/contract/src/delivery-plan.ts";
import type {
	AgentModel,
	RunnerKind,
	RunStep,
} from "../../packages/contract/src/events.ts";
import type { AttachmentMediaType } from "../../packages/contract/src/images.ts";
import type { RunPermissions } from "../../packages/contract/src/permissions.ts";
import type { Thinking } from "../../packages/contract/src/thinking.ts";
import type { OwnerTool } from "./owner-tool.ts";
import { RunnerFailedError, runnerFailureOf } from "./runner-failure.ts";
import { workspaceScrubber } from "./runners/scrub.ts";
import type { ExecutionWorkspace } from "./workspace.ts";

// What runs one agent turn, on the server or on a member's machine.
export type RunImage = {
	path: string;
	mediaType: AttachmentMediaType;
	name: string;
	bytes?: number;
	delivery?: "native-inline" | "native-link";
};

export const assertRunnerAttachments = (
	runner: RunnerKind,
	model: AgentModel,
	displayName: string,
	images: readonly RunImage[] | undefined,
): void => {
	if (images === undefined || images.length === 0) return;
	const descriptors = images.map((item, index) => {
		let bytes = item.bytes;
		if (bytes === undefined) {
			try {
				bytes = statSync(item.path).size;
			} catch {
				bytes = 1;
			}
		}
		return {
			id: `run_att_${index}`,
			name: item.name,
			mediaType: item.mediaType,
			bytes: Math.max(1, bytes),
		};
	});
	const blocked = firstBlockedDelivery({
		runner,
		model,
		trigger: descriptors,
	});
	if (blocked !== undefined) {
		throw new RunnerFailedError({
			reason: "agent",
			detail: blockedDeliverySentence(displayName, blocked),
		});
	}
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
	// Where the tool that asks this computer's owner to run a command listens.
	// Absent when nobody can be asked.
	ownerTool?: OwnerTool;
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
