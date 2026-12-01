import { z } from "zod";

// These execute code before Claude's sandbox or the confinement hook starts.
// Allowing one would put it back into the process that was stripped of it.
export const unsandboxedStartupVariables = new Set([
	"node_options",
	"node_path",
	"ld_preload",
	"ld_library_path",
	"ld_audit",
	"dyld_insert_libraries",
	"dyld_library_path",
	"dyld_framework_path",
	"dyld_fallback_library_path",
	"dyld_fallback_framework_path",
	"dyld_versioned_library_path",
	"dyld_versioned_framework_path",
]);

export const variableNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const VariableName = z
	.string()
	.trim()
	.regex(
		variableNamePattern,
		"must be the name of an environment variable such as NPM_TOKEN",
	)
	.refine(
		(name) => !unsandboxedStartupVariables.has(name.toLowerCase()),
		"cannot be NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable, because those run code before the sandbox",
	)
	.refine(
		(name) => name.toUpperCase() !== "DATABASE_URL",
		"cannot be DATABASE_URL, because that is the server's database credential",
	);

export const AllowedDomain = z
	.string()
	.trim()
	.toLowerCase()
	.regex(
		/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/,
		"must be a host name such as registry.example.com or *.example.com",
	);

// `~/` alone is the home directory. The sandbox already denies that directory,
// and an allow entry equal to it would open the whole home.
export const namesHomeDirectory = (path: string) => {
	const rest = path === "~" ? "" : path.startsWith("~/") ? path.slice(2) : null;
	return rest === "" || rest === "." || rest === "./";
};

// Stored as written. `~/` is expanded on the computer that launches the agent,
// not on the server that saved the delivery.
export const StoredPath = z
	.string()
	.trim()
	.refine(
		(path) =>
			(path.startsWith("~/") ||
				path.startsWith("/") ||
				/^[A-Za-z]:[\\/]/.test(path)) &&
			!namesHomeDirectory(path),
		"must be an absolute path or start with ~/, and not the home directory itself",
	);

const listed = <T extends z.ZodType>(item: T) =>
	z.array(item).max(32).default([]);

export const ClaudePermissionMode = z.enum([
	"auto",
	"default",
	"acceptEdits",
	"plan",
	"dontAsk",
	"bypassPermissions",
]);
export type ClaudePermissionMode = z.infer<typeof ClaudePermissionMode>;

export const ClaudePermissions = z.object({
	permissionMode: ClaudePermissionMode.default("auto"),
	permissionPrompts: z.literal("none").default("none"),
	allowRead: listed(StoredPath),
	allowDomains: listed(AllowedDomain),
	allowEnv: listed(VariableName),
});
export type ClaudePermissions = z.infer<typeof ClaudePermissions>;

export const CodexSandboxMode = z.enum([
	"workspace-write",
	"read-only",
	"danger-full-access",
]);
export type CodexSandboxMode = z.infer<typeof CodexSandboxMode>;

export const CodexPermissions = z.object({
	askForApproval: z.literal("never").default("never"),
	sandbox: CodexSandboxMode.default("workspace-write"),
});
export type CodexPermissions = z.infer<typeof CodexPermissions>;

export const CursorSandboxMode = z.enum(["enabled", "disabled"]);
export type CursorSandboxMode = z.infer<typeof CursorSandboxMode>;

export const CursorPermissions = z.object({
	sandbox: CursorSandboxMode.default("enabled"),
	force: z.boolean().default(false),
});
export type CursorPermissions = z.infer<typeof CursorPermissions>;

// `default` and `plan` are not modes this program can store.
export const AntigravityMode = z.enum(["auto", "accept-edits"]);
export type AntigravityMode = z.infer<typeof AntigravityMode>;

export const AntigravityPermissions = z.object({
	mode: AntigravityMode.default("auto"),
	dangerouslySkipPermissions: z.boolean().default(false),
});
export type AntigravityPermissions = z.infer<typeof AntigravityPermissions>;

export const claudePermissionsDefault = (): ClaudePermissions => ({
	permissionMode: "auto",
	permissionPrompts: "none",
	allowRead: [],
	allowDomains: [],
	allowEnv: [],
});

export const codexPermissionsDefault = (): CodexPermissions => ({
	askForApproval: "never",
	sandbox: "workspace-write",
});

export const cursorPermissionsDefault = (): CursorPermissions => ({
	sandbox: "enabled",
	force: false,
});

export const antigravityPermissionsDefault = (): AntigravityPermissions => ({
	mode: "auto",
	dangerouslySkipPermissions: false,
});

export const defaultClaudePermissions = claudePermissionsDefault();
export const defaultCodexPermissions = codexPermissionsDefault();
export const defaultCursorPermissions = cursorPermissionsDefault();
export const defaultAntigravityPermissions = antigravityPermissionsDefault();

export type RunPermissions =
	| ({ runner: "claude-code" } & ClaudePermissions)
	| ({ runner: "codex" } & CodexPermissions)
	| ({ runner: "cursor" } & CursorPermissions)
	| ({ runner: "antigravity" } & AntigravityPermissions);

type StoredClaude = {
	runner: "claude-code";
	permissions?: ClaudePermissions;
};
type StoredCodex = {
	runner: "codex";
	permissions?: CodexPermissions;
};
type StoredCursor = {
	runner: "cursor";
	permissions?: CursorPermissions;
};
type StoredAntigravity = {
	runner: "antigravity";
	permissions?: AntigravityPermissions;
};

export function runPermissions(
	stored: StoredClaude,
): Extract<RunPermissions, { runner: "claude-code" }>;
export function runPermissions(
	stored: StoredCodex,
): Extract<RunPermissions, { runner: "codex" }>;
export function runPermissions(
	stored: StoredCursor,
): Extract<RunPermissions, { runner: "cursor" }>;
export function runPermissions(
	stored: StoredAntigravity,
): Extract<RunPermissions, { runner: "antigravity" }>;
export function runPermissions(
	stored: StoredClaude | StoredCodex | StoredCursor | StoredAntigravity,
): RunPermissions;
export function runPermissions(
	stored: StoredClaude | StoredCodex | StoredCursor | StoredAntigravity,
): RunPermissions {
	switch (stored.runner) {
		case "claude-code":
			return {
				runner: "claude-code",
				...(stored.permissions ?? defaultClaudePermissions),
			};
		case "codex":
			return {
				runner: "codex",
				...(stored.permissions ?? defaultCodexPermissions),
			};
		case "cursor":
			return {
				runner: "cursor",
				...(stored.permissions ?? defaultCursorPermissions),
			};
		case "antigravity":
			return {
				runner: "antigravity",
				...(stored.permissions ?? defaultAntigravityPermissions),
			};
		default: {
			const _exhaustive: never = stored;
			return _exhaustive;
		}
	}
}

export const claudePermissionsOf = (
	permissions: RunPermissions | undefined,
): ClaudePermissions =>
	permissions?.runner === "claude-code"
		? {
				permissionMode: permissions.permissionMode,
				permissionPrompts: permissions.permissionPrompts,
				allowRead: permissions.allowRead,
				allowDomains: permissions.allowDomains,
				allowEnv: permissions.allowEnv,
			}
		: defaultClaudePermissions;

export const codexPermissionsOf = (
	permissions: RunPermissions | undefined,
): CodexPermissions =>
	permissions?.runner === "codex"
		? {
				askForApproval: permissions.askForApproval,
				sandbox: permissions.sandbox,
			}
		: defaultCodexPermissions;

export const cursorPermissionsOf = (
	permissions: RunPermissions | undefined,
): CursorPermissions =>
	permissions?.runner === "cursor"
		? { sandbox: permissions.sandbox, force: permissions.force }
		: defaultCursorPermissions;

export const antigravityPermissionsOf = (
	permissions: RunPermissions | undefined,
): AntigravityPermissions =>
	permissions?.runner === "antigravity"
		? {
				mode: permissions.mode,
				dangerouslySkipPermissions: permissions.dangerouslySkipPermissions,
			}
		: defaultAntigravityPermissions;

export const loosensAccess = (permissions: RunPermissions): boolean => {
	switch (permissions.runner) {
		case "claude-code":
			return (
				permissions.permissionMode === "bypassPermissions" ||
				permissions.allowRead.length > 0 ||
				permissions.allowDomains.length > 0 ||
				permissions.allowEnv.length > 0
			);
		case "codex":
			return permissions.sandbox === "danger-full-access";
		case "cursor":
			return permissions.sandbox === "disabled" || permissions.force;
		case "antigravity":
			return permissions.dangerouslySkipPermissions;
		default: {
			const _exhaustive: never = permissions;
			return _exhaustive;
		}
	}
};

export const splitPermissionList = (value: string): string[] =>
	value
		.split(/[\n,]+/)
		.map((item) => item.trim())
		.filter((item) => item !== "");
