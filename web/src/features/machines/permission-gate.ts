import type { RunnerKind } from "@pupa/contract/events.ts";
import {
	AllowedDomain,
	type AntigravityPermissions,
	type ClaudePermissionMode,
	type ClaudePermissions,
	type CodexPermissions,
	type CursorPermissions,
	defaultAntigravityPermissions,
	defaultClaudePermissions,
	defaultCodexPermissions,
	defaultCursorPermissions,
	namesHomeDirectory,
	StoredPath,
	splitPermissionList,
	unsandboxedStartupVariables,
	VariableName,
} from "@pupa/contract/permissions.ts";
import { t } from "../../i18n.ts";

interface ClaudeDraft {
	permissionMode: ClaudePermissionMode;
	allowRead: string;
	allowDomain: string;
	allowEnv: string;
}

/** What was filled in for each program. Choosing another one keeps the rest. */
export interface PermissionDrafts {
	"claude-code": ClaudeDraft;
	codex: CodexPermissions;
	cursor: CursorPermissions;
	antigravity: AntigravityPermissions;
}

export const initialDrafts: PermissionDrafts = {
	"claude-code": {
		permissionMode: defaultClaudePermissions.permissionMode,
		allowRead: "",
		allowDomain: "",
		allowEnv: "",
	},
	codex: defaultCodexPermissions,
	cursor: defaultCursorPermissions,
	antigravity: defaultAntigravityPermissions,
};

/** The permissions to send, or null while a field is invalid. */
export type PermissionGate =
	| {
			runner: "claude-code";
			highRisk: boolean;
			permissions: ClaudePermissions | null;
	  }
	| { runner: "codex"; highRisk: boolean; permissions: CodexPermissions }
	| { runner: "cursor"; highRisk: boolean; permissions: CursorPermissions }
	| {
			runner: "antigravity";
			highRisk: boolean;
			permissions: AntigravityPermissions;
	  };

function listError(
	value: string,
	accepts: (item: string) => boolean,
	message: (item: string) => string,
) {
	const items = splitPermissionList(value);
	if (items.length > 32) return t("最多 32 项。", "Up to 32 items.");
	const bad = items.find((item) => !accepts(item));
	return bad === undefined ? null : message(bad);
}

function pathError(value: string) {
	const home = splitPermissionList(value).find((item) =>
		namesHomeDirectory(item),
	);
	if (home !== undefined) {
		return t(
			`「${home}」是主目录，请填子目录，如 ~/datasets。`,
			`“${home}” is your home directory. Use a subfolder, such as ~/datasets.`,
		);
	}
	return listError(
		value,
		(item) => StoredPath.safeParse(item).success,
		(item) =>
			t(
				`「${item}」须为绝对路径或 ~/ 路径。`,
				`“${item}” must be absolute or start with ~/.`,
			),
	);
}

function domainError(value: string) {
	return listError(
		value,
		(item) => AllowedDomain.safeParse(item).success,
		(item) =>
			t(
				`「${item}」须为主机名，如 example.com 或 *.example.com。`,
				`“${item}” must be a hostname, such as example.com or *.example.com.`,
			),
	);
}

function envError(value: string) {
	return (
		listError(
			value,
			(item) => !unsandboxedStartupVariables.has(item.toLowerCase()),
			(item) =>
				t(
					`${item} 影响启动或动态库加载，不可传入。`,
					`${item} affects startup or library loading and isn’t allowed.`,
				),
		) ??
		listError(
			value,
			(item) => VariableName.safeParse(item).success,
			(item) =>
				t(
					`「${item}」不是有效变量名。`,
					`“${item}” isn’t a valid variable name.`,
				),
		)
	);
}

export function claudeProblems(draft: ClaudeDraft) {
	return {
		read: pathError(draft.allowRead),
		domain: domainError(draft.allowDomain),
		env: envError(draft.allowEnv),
	};
}

export function widensClaude(draft: ClaudeDraft) {
	return [draft.allowRead, draft.allowDomain, draft.allowEnv].some(
		(list) => splitPermissionList(list).length > 0,
	);
}

export function permissionGate(
	runner: RunnerKind,
	drafts: PermissionDrafts,
): PermissionGate {
	switch (runner) {
		case "claude-code": {
			const draft = drafts[runner];
			const { read, domain, env } = claudeProblems(draft);
			const unsandboxed = draft.permissionMode === "bypassPermissions";
			if (read !== null || domain !== null || env !== null) {
				return { runner, highRisk: unsandboxed, permissions: null };
			}
			return {
				runner,
				highRisk: unsandboxed || widensClaude(draft),
				permissions: {
					permissionMode: draft.permissionMode,
					permissionPrompts: "none",
					allowRead: splitPermissionList(draft.allowRead).map((item) =>
						StoredPath.parse(item),
					),
					allowDomains: splitPermissionList(draft.allowDomain).map((item) =>
						AllowedDomain.parse(item),
					),
					allowEnv: splitPermissionList(draft.allowEnv).map((item) =>
						VariableName.parse(item),
					),
				},
			};
		}
		case "codex": {
			const permissions = drafts[runner];
			return {
				runner,
				highRisk: permissions.sandbox === "danger-full-access",
				permissions,
			};
		}
		case "cursor": {
			const permissions = drafts[runner];
			return {
				runner,
				highRisk: permissions.sandbox === "disabled" || permissions.force,
				permissions,
			};
		}
		case "antigravity": {
			const permissions = drafts[runner];
			return {
				runner,
				highRisk: permissions.dangerouslySkipPermissions,
				permissions,
			};
		}
		default: {
			const exhaustive: never = runner;
			return exhaustive;
		}
	}
}

export function riskSummary(gate: PermissionGate) {
	if (!gate.highRisk || gate.permissions === null) return null;
	switch (gate.runner) {
		case "claude-code": {
			const { permissionMode, allowRead, allowDomains, allowEnv } =
				gate.permissions;
			if (permissionMode !== "bypassPermissions") {
				return t("扩大访问", "Broader access");
			}
			return allowRead.length || allowDomains.length || allowEnv.length
				? t("关闭沙箱并扩大访问", "Sandbox off, broader access")
				: t("关闭沙箱", "Sandbox off");
		}
		case "codex":
			return t("关闭沙箱", "Sandbox off");
		case "cursor":
			if (gate.permissions.sandbox !== "disabled") {
				return t("跳过确认", "Confirmations skipped");
			}
			return gate.permissions.force
				? t("关闭沙箱并跳过确认", "Sandbox off, confirmations skipped")
				: t("关闭沙箱", "Sandbox off");
		case "antigravity":
			return t("自动批准工具调用", "Tool calls auto-approved");
		default: {
			const exhaustive: never = gate;
			return exhaustive;
		}
	}
}
