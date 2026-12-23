import type { AgentConfig, Member, RunnerKind } from "@pupa/contract/events.ts";
import { defaultModel } from "@pupa/contract/events.ts";
import type {
	ArtifactId,
	CheckId,
	DeliveryId,
	EditionId,
	MachineId,
	MemberId,
	MessageId,
	OrgId,
	RunId,
	UserId,
	WorkspaceId,
} from "@pupa/contract/ids.ts";
import {
	antigravityPermissionsDefault,
	claudePermissionsDefault,
	codexPermissionsDefault,
	cursorPermissionsDefault,
} from "@pupa/contract/permissions.ts";
import type { ArtifactSource } from "@pupa/contract/workspaces.ts";

// What the adapters share, so that a message's author, a deliverable's version
// and a run's agent are the same ones in every value a component is given.

function suffix(name: string) {
	return name.padEnd(16, "0").slice(0, 16);
}

export const ids = {
	artifact: (version: number) =>
		`art_${suffix(`plan${version}x`)}` as ArtifactId,
	check: (index: number) => `chk_${suffix(`check${index}x`)}` as CheckId,
	delivery: (index = 0) => `dlv_${suffix(`launch${index}x`)}` as DeliveryId,
	edition: (number: number) =>
		`edn_${suffix(`edition${number}x`)}` as EditionId,
	machine: "mch_studio0000000000" as MachineId,
	message: (name: string) => `msg_${suffix(name)}` as MessageId,
	org: (index: number) => `org_${suffix(`team${index}x`)}` as OrgId,
	run: (name: string) => `run_${suffix(name)}` as RunId,
	workspace: "wsp_writer0000000000" as WorkspaceId,
};

export const person = "mem_person0000000000" as MemberId;
export const writer = "mem_writer0000000000" as MemberId;
export const reviewer = "mem_reviewer00000000" as MemberId;
export const personUser = "usr_person0000000000" as UserId;

/** A time on the day Elyx's clock stands still at, at noon UTC. */
export function at(time: string) {
	return `2026-01-01T${time}.000Z`;
}

export function agentConfig(runner: RunnerKind): AgentConfig {
	const host = {
		kind: "machine" as const,
		machineId: ids.machine,
		machineName: "工作室 Mac",
	};
	switch (runner) {
		case "claude-code":
			return {
				runner,
				model: defaultModel[runner],
				host,
				permissions: claudePermissionsDefault(),
				thinking: { runner, effort: "high", ultracode: false },
			};
		case "codex":
			return {
				runner,
				model: defaultModel[runner],
				host,
				permissions: codexPermissionsDefault(),
				thinking: { runner, modelReasoningEffort: "high", serviceTier: "fast" },
			};
		case "cursor":
			return {
				runner,
				model: defaultModel[runner],
				host,
				permissions: cursorPermissionsDefault(),
			};
		case "antigravity":
			return {
				runner,
				model: defaultModel[runner],
				host,
				permissions: antigravityPermissionsDefault(),
				thinking: { runner, effort: "high" },
			};
		default: {
			const _exhaustive: never = runner;
			return _exhaustive;
		}
	}
}

export function members(
	personName = "林夏",
	agentName = "小满",
): readonly [Member, Member, Member] {
	return [
		{
			kind: "human",
			id: person,
			userId: personUser,
			handle: "linxia" as Member["handle"],
			displayName: personName,
			role: "owner",
		},
		{
			kind: "agent",
			id: writer,
			handle: "xiaoman" as Member["handle"],
			displayName: agentName,
			agent: agentConfig("claude-code"),
		},
		{
			kind: "agent",
			id: reviewer,
			handle: "jiaodui" as Member["handle"],
			displayName: "校对",
			agent: agentConfig("codex"),
		},
	];
}

export type SourceScenario =
	| "file"
	| "code"
	| "check-passed"
	| "check-failed"
	| "link"
	| "decision";

export function sourceOf(scenario: SourceScenario): ArtifactSource {
	switch (scenario) {
		case "file":
			return {
				kind: "file",
				mediaType: "text/markdown",
				bytes: 18_432,
				sha256: "a".repeat(64),
			};
		case "code":
			return {
				kind: "code-ref",
				provider: "github",
				repo: "acme/website",
				ref: "pr-128",
				prNumber: 128,
				url: "https://github.com/acme/website/pull/128",
				diffStat: { files: 6, additions: 214, deletions: 38 },
			};
		case "check-passed":
		case "check-failed":
			return {
				kind: "check",
				command: "pnpm test",
				status: scenario === "check-passed" ? "passed" : "failed",
				summary:
					scenario === "check-passed"
						? "42 项测试全部通过"
						: "42 项测试有 3 项失败",
			};
		case "link":
			return {
				kind: "link",
				url: "https://preview.example.com/launch",
				category: "deploy",
			};
		case "decision":
			return {
				kind: "decision",
				statement: "首发只做网页版，移动端放到下一版。",
			};
		default: {
			const _exhaustive: never = scenario;
			return _exhaustive;
		}
	}
}
