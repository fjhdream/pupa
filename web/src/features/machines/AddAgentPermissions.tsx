import type { RunnerKind } from "@pupa/contract/events.ts";
import {
	AllowedDomain,
	type AntigravityMode,
	type AntigravityPermissions,
	type ClaudePermissionMode,
	type ClaudePermissions,
	type CodexPermissions,
	type CodexSandboxMode,
	type CursorPermissions,
	type CursorSandboxMode,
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
import {
	type ReactNode,
	useId,
	useLayoutEffect,
	useMemo,
	useState,
} from "react";
import { t } from "../../i18n.ts";
import type { Host } from "./agent-host.ts";
import {
	ChoiceRow,
	type Choices,
	FlagRow,
	RowValue,
	ToggleRow,
} from "./permission-row.tsx";

export type PermissionGate =
	| {
			runner: "claude-code";
			highRisk: boolean;
			permissions: ClaudePermissions | null;
	  }
	| {
			runner: "codex";
			highRisk: boolean;
			permissions: CodexPermissions | null;
	  }
	| {
			runner: "cursor";
			highRisk: boolean;
			permissions: CursorPermissions | null;
	  }
	| {
			runner: "antigravity";
			highRisk: boolean;
			permissions: AntigravityPermissions | null;
	  };

type ClaudeDraft = {
	permissionMode: ClaudePermissionMode;
	allowRead: string;
	allowDomain: string;
	allowEnv: string;
};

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
			const _exhaustive: never = gate;
			return _exhaustive;
		}
	}
}

const antigravityModes: Choices<AntigravityMode> = [
	{ value: "auto" },
	{ value: "accept-edits" },
];

const claudeModes: Choices<ClaudePermissionMode> = [
	{ value: "auto" },
	{
		value: "default",
		get label() {
			return t("default（也称 Manual）", "default (Manual)");
		},
	},
	{ value: "acceptEdits" },
	{ value: "plan" },
	{ value: "dontAsk" },
	{ value: "bypassPermissions", tone: "danger" },
];

const codexSandboxes: Choices<CodexSandboxMode> = [
	{ value: "workspace-write" },
	{ value: "read-only" },
	{ value: "danger-full-access", tone: "danger" },
];

const cursorSandboxes: Choices<CursorSandboxMode> = [
	{ value: "enabled" },
	{ value: "disabled", tone: "danger" },
];

const listError = (
	value: string,
	accepts: (item: string) => boolean,
	message: (item: string) => string,
) => {
	const items = splitPermissionList(value);
	if (items.length > 32) return t("最多 32 项。", "Up to 32 items.");
	const bad = items.find((item) => !accepts(item));
	return bad === undefined ? null : message(bad);
};

const pathError = (value: string) => {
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
};

const domainError = (value: string) =>
	listError(
		value,
		(item) => AllowedDomain.safeParse(item).success,
		(item) =>
			t(
				`「${item}」须为主机名，如 example.com 或 *.example.com。`,
				`“${item}” must be a hostname, such as example.com or *.example.com.`,
			),
	);

const envError = (value: string) => {
	const items = splitPermissionList(value);
	if (items.length > 32) return t("最多 32 项。", "Up to 32 items.");
	const blocked = items.find((item) =>
		unsandboxedStartupVariables.has(item.toLowerCase()),
	);
	if (blocked !== undefined) {
		return t(
			`${blocked} 影响启动或动态库加载，不可传入。`,
			`${blocked} affects startup or library loading and isn’t allowed.`,
		);
	}
	return listError(
		value,
		(item) => VariableName.safeParse(item).success,
		(item) =>
			t(
				`「${item}」不是有效变量名。`,
				`“${item}” isn’t a valid variable name.`,
			),
	);
};

const FieldError = ({ id, message }: { id: string; message: string | null }) =>
	message === null ? null : (
		<p className="field-error" id={id} role="alert">
			{message}
		</p>
	);

const Risk = ({
	action,
	checked,
	onChange,
}: {
	action: ReactNode;
	checked: boolean;
	onChange: (checked: boolean) => void;
}) => (
	<>
		<div className="perm-risk" role="alert" tabIndex={-1}>
			<p>
				<strong>{t("高风险。", "High risk.")}</strong> {action}
			</p>
		</div>
		<label className="consent-check" data-tone="danger">
			<input
				type="checkbox"
				checked={checked}
				onChange={(event) => onChange(event.target.checked)}
			/>
			<span>
				{t(
					"我信任现有及后续所有成员，并接受此风险",
					"I trust all current and future members and accept this risk.",
				)}
			</span>
		</label>
	</>
);

const initialClaude = (): ClaudeDraft => ({
	permissionMode: defaultClaudePermissions.permissionMode,
	allowRead: "",
	allowDomain: "",
	allowEnv: "",
});

export const AddAgentPermissions = ({
	runner,
	host,
	confirmed,
	onConfirm,
	onChange,
}: {
	runner: RunnerKind;
	host: Host["kind"] | null;
	confirmed: boolean;
	onConfirm: (confirmed: boolean) => void;
	onChange: (gate: PermissionGate) => void;
}) => {
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [claude, setClaude] = useState(initialClaude);
	const [codex, setCodex] = useState<CodexPermissions>(defaultCodexPermissions);
	const [cursor, setCursor] = useState(defaultCursorPermissions);
	const [antigravity, setAntigravity] = useState(defaultAntigravityPermissions);
	const readError = pathError(claude.allowRead);
	const domainProblem = domainError(claude.allowDomain);
	const envProblem = envError(claude.allowEnv);

	const widenFilled =
		splitPermissionList(claude.allowRead).length > 0 ||
		splitPermissionList(claude.allowDomain).length > 0 ||
		splitPermissionList(claude.allowEnv).length > 0;

	const invalid =
		readError !== null || domainProblem !== null || envProblem !== null;
	const claudeRisk =
		claude.permissionMode === "bypassPermissions" || (widenFilled && !invalid);

	const gate = useMemo((): PermissionGate => {
		switch (runner) {
			case "claude-code": {
				if (invalid) {
					return {
						runner,
						highRisk: false,
						permissions: null,
					};
				}
				const permissions: ClaudePermissions = {
					permissionMode: claude.permissionMode,
					permissionPrompts: "none",
					allowRead: splitPermissionList(claude.allowRead).map((item) =>
						StoredPath.parse(item),
					),
					allowDomains: splitPermissionList(claude.allowDomain).map((item) =>
						AllowedDomain.parse(item),
					),
					allowEnv: splitPermissionList(claude.allowEnv).map((item) =>
						VariableName.parse(item),
					),
				};
				return {
					runner,
					highRisk: claudeRisk,
					permissions,
				};
			}
			case "codex":
				return {
					runner,
					highRisk: codex.sandbox === "danger-full-access",
					permissions: codex,
				};
			case "cursor":
				return {
					runner,
					highRisk: cursor.sandbox === "disabled" || cursor.force,
					permissions: cursor,
				};
			case "antigravity":
				return {
					runner,
					highRisk: antigravity.dangerouslySkipPermissions,
					permissions: antigravity,
				};
			default: {
				const _exhaustive: never = runner;
				return _exhaustive;
			}
		}
	}, [antigravity, claude, codex, cursor, claudeRisk, invalid, runner]);

	useLayoutEffect(() => {
		onChange(gate);
	}, [gate, onChange]);

	function row(name: string, title: string) {
		const key = `${runner}:${name}`;
		return {
			name,
			title,
			open: expanded[key] ?? false,
			onToggle: () => setExpanded((prev) => ({ ...prev, [key]: !prev[key] })),
		};
	}
	const body = (() => {
		switch (runner) {
			case "claude-code":
				return (
					<>
						<div className="perm-rows">
							<ChoiceRow
								{...row("--permission-mode", t("权限模式", "Permission mode"))}
								options={claudeModes}
								value={claude.permissionMode}
								onChange={(permissionMode) =>
									setClaude((current) => ({ ...current, permissionMode }))
								}
							/>
							<FlagRow
								{...row(
									"--allow-read / --allow-domain / --allow-env",
									t("额外授权", "Extra access"),
								)}
								value={
									widenFilled && <RowValue text={t("已填写", "Configured")} />
								}
							>
								<div className="perm-widen">
									<WidenField
										flag="--allow-read"
										value={claude.allowRead}
										error={readError}
										placeholder="/opt/datasets"
										onChange={(allowRead) =>
											setClaude((current) => ({ ...current, allowRead }))
										}
									/>
									<WidenField
										flag="--allow-domain"
										value={claude.allowDomain}
										error={domainProblem}
										placeholder="*.example.com"
										onChange={(allowDomain) =>
											setClaude((current) => ({ ...current, allowDomain }))
										}
									/>
									<WidenField
										flag="--allow-env"
										value={claude.allowEnv}
										error={envProblem}
										hint={t("只填变量名，每行一个", "Names only, one per line")}
										placeholder="NPM_TOKEN"
										onChange={(allowEnv) =>
											setClaude((current) => ({ ...current, allowEnv }))
										}
									/>
								</div>
							</FlagRow>
						</div>
						{claudeRisk ? (
							<Risk
								checked={confirmed}
								onChange={onConfirm}
								action={
									<>
										{claude.permissionMode === "bypassPermissions" ? (
											<>
												<code>bypassPermissions</code>
												{t(
													" 关闭沙箱。Agent 可读写当前用户的文件、读取环境变量、自由联网、篡改 Pupa 及其运行的程序，同主机其他 Agent 的限制也不再可靠。",
													" turns the sandbox off. The agent can read and write the current user’s files, read environment variables, use the network freely, and tamper with Pupa and the programs it runs. Limits on other agents on this host no longer hold.",
												)}
												{host === "server" &&
													t(
														"在服务器上，还可访问整个 Pupa 数据库和所有交付。",
														" On the server, it can also access the entire Pupa database and every delivery.",
													)}
												{host === "sandbox" &&
													t(
														"在云端沙箱中，还可读取模型密钥。",
														" In the cloud sandbox, it can also read the model key.",
													)}
											</>
										) : null}
										{widenFilled &&
											t(
												"Claude Code 可访问所填路径、域名或环境变量。",
												" Claude Code can access the listed paths, domains or variables.",
											)}
									</>
								}
							/>
						) : null}
					</>
				);
			case "codex":
				return (
					<>
						<div className="perm-rows">
							<ChoiceRow
								{...row("--sandbox", t("沙箱范围", "Sandbox"))}
								options={codexSandboxes}
								value={codex.sandbox}
								onChange={(sandbox) =>
									setCodex((current) => ({ ...current, sandbox }))
								}
							/>
						</div>
						{codex.sandbox === "danger-full-access" ? (
							<Risk
								checked={confirmed}
								onChange={onConfirm}
								action={
									<>
										<code>danger-full-access</code>
										{t(
											" 取消文件和网络的沙箱限制。",
											" removes sandbox limits on files and the network.",
										)}
									</>
								}
							/>
						) : null}
					</>
				);
			case "cursor": {
				const sandboxRow = row("--sandbox", t("沙箱", "Sandbox"));
				const forceRow = row("--force", t("跳过确认", "Skip confirmation"));
				const action = (
					<>
						{cursor.sandbox === "disabled" && (
							<>
								<code>--sandbox disabled</code>
								{t(
									" 改用允许列表，限制更弱。",
									" switches to a weaker allowlist. ",
								)}
							</>
						)}
						{cursor.force && (
							<>
								<code>--force</code>
								{t(
									" 可能让操作不经批准直接执行。",
									" may run actions without approval.",
								)}
							</>
						)}
					</>
				);
				return (
					<>
						<div className="perm-rows">
							<ChoiceRow
								{...sandboxRow}
								options={cursorSandboxes}
								value={cursor.sandbox}
								onChange={(sandbox) =>
									setCursor((current) => ({ ...current, sandbox }))
								}
							/>
							<ToggleRow
								{...forceRow}
								checked={cursor.force}
								onChange={(force) =>
									setCursor((current) => ({ ...current, force }))
								}
							/>
						</div>
						{(sandboxRow.open || forceRow.open) && (
							<p className="field-hint">
								{t(
									"Grok CLI 不做路径预检。",
									"No pre-call path checks in Grok CLI.",
								)}
							</p>
						)}
						{cursor.sandbox === "disabled" || cursor.force ? (
							<Risk checked={confirmed} onChange={onConfirm} action={action} />
						) : null}
					</>
				);
			}
			case "antigravity":
				return (
					<>
						<div className="perm-rows">
							<ChoiceRow
								{...row("--mode", t("运行模式", "Run mode"))}
								options={antigravityModes}
								value={antigravity.mode}
								onChange={(mode) =>
									setAntigravity((current) => ({ ...current, mode }))
								}
							/>
							<ToggleRow
								{...row(
									"--dangerously-skip-permissions",
									t("跳过权限检查", "Skip permission checks"),
								)}
								checked={antigravity.dangerouslySkipPermissions}
								onChange={(dangerouslySkipPermissions) =>
									setAntigravity((current) => ({
										...current,
										dangerouslySkipPermissions,
									}))
								}
							/>
						</div>
						{antigravity.dangerouslySkipPermissions ? (
							<Risk
								checked={confirmed}
								onChange={onConfirm}
								action={
									<>
										<code>--dangerously-skip-permissions</code>
										{t(
											" 自动批准所有工具调用，包括写文件和执行命令。",
											" approves every tool call, including file writes and commands.",
										)}
									</>
								}
							/>
						) : null}
					</>
				);
			default: {
				const _exhaustive: never = runner;
				return _exhaustive;
			}
		}
	})();

	return (
		<fieldset className="field">
			<legend className="field-label">
				{t("运行权限", "Run permissions")}
			</legend>
			{body}
			{host === "machine" && (
				<p className="field-hint">
					{t(
						"需要机主权限时会在房间里问。",
						"It asks in the room for owner access.",
					)}
				</p>
			)}
		</fieldset>
	);
};

const WidenField = ({
	flag,
	value,
	error,
	hint = t("每行一个", "One per line"),
	placeholder,
	onChange,
}: {
	flag: string;
	value: string;
	error: string | null;
	hint?: string;
	placeholder: string;
	onChange: (value: string) => void;
}) => {
	const id = useId();
	const hintId = `${id}-hint`;
	const errorId = `${id}-error`;
	return (
		<label className="field" htmlFor={id}>
			<span className="field-label">
				<code>{flag}</code>
			</span>
			<textarea
				id={id}
				className="input"
				rows={2}
				value={value}
				placeholder={placeholder}
				spellCheck={false}
				aria-invalid={error !== null}
				aria-describedby={error === null ? hintId : errorId}
				onChange={(event) => onChange(event.target.value)}
			/>
			{error === null && (
				<p className="field-hint" id={hintId}>
					{hint}
				</p>
			)}
			<FieldError id={errorId} message={error} />
		</label>
	);
};
