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
	permissionPrompts: "none" | "host";
	allowRead: string;
	allowDomain: string;
	allowEnv: string;
};

type CodexDraft = {
	askForApproval: "never" | "on-request";
	sandbox: CodexSandboxMode;
};

export function riskSummary(gate: PermissionGate) {
	if (!gate.highRisk || gate.permissions === null) return null;
	switch (gate.runner) {
		case "claude-code": {
			const { permissionMode, allowRead, allowDomains, allowEnv } =
				gate.permissions;
			if (permissionMode !== "bypassPermissions") return "扩大访问范围";
			return allowRead.length || allowDomains.length || allowEnv.length
				? "关闭沙箱并扩大访问范围"
				: "关闭沙箱";
		}
		case "codex":
			return "关闭沙箱";
		case "cursor":
			if (gate.permissions.sandbox !== "disabled") return "跳过操作确认";
			return gate.permissions.force ? "关闭沙箱并跳过确认" : "关闭沙箱";
		case "antigravity":
			return "自动批准工具调用";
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
	{ value: "default", label: "default（也称 Manual）" },
	{ value: "acceptEdits" },
	{ value: "plan" },
	{ value: "dontAsk" },
	{ value: "bypassPermissions", tone: "danger" },
];

const claudePrompts: Choices<ClaudeDraft["permissionPrompts"]> = [
	{ value: "none" },
	{ value: "host", tone: "unavailable" },
];

const codexApprovals: Choices<CodexDraft["askForApproval"]> = [
	{ value: "never" },
	{ value: "on-request", tone: "unavailable" },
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
	if (items.length > 32) return "最多 32 项。";
	const bad = items.find((item) => !accepts(item));
	return bad === undefined ? null : message(bad);
};

const pathError = (value: string) => {
	const home = splitPermissionList(value).find((item) =>
		namesHomeDirectory(item),
	);
	if (home !== undefined) {
		return `「${home}」是整个主目录。这里要写主目录里的一个路径，例如 ~/datasets。`;
	}
	return listError(
		value,
		(item) => StoredPath.safeParse(item).success,
		(item) => `「${item}」不符合规则：要写绝对路径，或以 ~/ 开头。`,
	);
};

const domainError = (value: string) =>
	listError(
		value,
		(item) => AllowedDomain.safeParse(item).success,
		(item) =>
			`请把「${item}」改为主机名，如 registry.example.com 或 *.example.com。`,
	);

const envError = (value: string) => {
	const items = splitPermissionList(value);
	if (items.length > 32) return "最多 32 项。";
	const blocked = items.find((item) =>
		unsandboxedStartupVariables.has(item.toLowerCase()),
	);
	if (blocked !== undefined) {
		return `${blocked} 不能写在这里。NODE_OPTIONS、NODE_PATH、LD_PRELOAD 和动态库加载变量会被拒绝。`;
	}
	return listError(
		value,
		(item) => VariableName.safeParse(item).success,
		(item) => `「${item}」不是可用的环境变量名。`,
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
				<strong>这是高风险选项。</strong> {action}
			</p>
			<p>
				放宽的权限适用于所有成员，包括以后加入的人。仅在信任所有成员时启用。
			</p>
		</div>
		<label className="consent-check" data-tone="danger">
			<input
				type="checkbox"
				checked={checked}
				onChange={(event) => onChange(event.target.checked)}
			/>
			<span>我了解放宽或关闭这些限制的风险，同意对所有成员生效</span>
		</label>
	</>
);

const ApprovalUnavailable = () => (
	<p className="perm-note">房间暂不支持审批，请改选无需审批的选项。</p>
);

const initialClaude = (): ClaudeDraft => ({
	permissionMode: defaultClaudePermissions.permissionMode,
	permissionPrompts: "none",
	allowRead: "",
	allowDomain: "",
	allowEnv: "",
});

export const AddAgentPermissions = ({
	runner,
	onServer,
	confirmed,
	onConfirm,
	onChange,
}: {
	runner: RunnerKind;
	onServer: boolean;
	confirmed: boolean;
	onConfirm: (confirmed: boolean) => void;
	onChange: (gate: PermissionGate) => void;
}) => {
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [claude, setClaude] = useState(initialClaude);
	const [codex, setCodex] = useState<CodexDraft>(defaultCodexPermissions);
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
				if (claude.permissionPrompts === "host" || invalid) {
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
			case "codex": {
				const loosened = codex.sandbox === "danger-full-access";
				if (codex.askForApproval === "on-request") {
					return {
						runner,
						highRisk: false,
						permissions: null,
					};
				}
				const permissions: CodexPermissions = {
					askForApproval: "never",
					sandbox: codex.sandbox,
				};
				return {
					runner,
					highRisk: loosened,
					permissions,
				};
			}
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
								{...row("--permission-mode", "权限模式")}
								options={claudeModes}
								value={claude.permissionMode}
								onChange={(permissionMode) =>
									setClaude((current) => ({ ...current, permissionMode }))
								}
							/>
							<ChoiceRow
								{...row("--permission-prompts", "权限询问")}
								options={claudePrompts}
								value={claude.permissionPrompts}
								onChange={(permissionPrompts) =>
									setClaude((current) => ({ ...current, permissionPrompts }))
								}
							/>
							<FlagRow
								{...row(
									"--allow-read / --allow-domain / --allow-env",
									"额外授权",
								)}
								value={widenFilled && <RowValue text="已填写" />}
							>
								<div className="perm-widen">
									<WidenField
										flag="--allow-read"
										value={claude.allowRead}
										hint="绝对路径或以 ~/ 开头，每行一个。"
										error={readError}
										placeholder="/opt/datasets"
										onChange={(allowRead) =>
											setClaude((current) => ({ ...current, allowRead }))
										}
									/>
									<WidenField
										flag="--allow-domain"
										value={claude.allowDomain}
										hint="主机名，每行一个，可用通配符。"
										error={domainProblem}
										placeholder="*.example.com"
										onChange={(allowDomain) =>
											setClaude((current) => ({ ...current, allowDomain }))
										}
									/>
									<WidenField
										flag="--allow-env"
										value={claude.allowEnv}
										hint="只填变量名，每行一个，禁用启动和动态库加载变量。"
										error={envProblem}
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
												<code>bypassPermissions</code> 让该 Agent 每次运行都关掉
												Pupa 的沙箱。
												文件工具可访问工作目录以外的路径，仍禁止修改检查程序、工作目录下的{" "}
												<code>.git</code>、<code>.claude</code>、
												<code>.vscode</code>、<code>.idea</code> 和 shell、Git
												配置。 没有沙箱的 shell
												不受上述限制，可读写当前用户能访问的文件、读取剩余环境变量、自由联网，也能篡改
												Pupa 及其运行的程序。 该 Agent 存在期间，同一主机上其他
												Agent 的限制就不能保证。
												{onServer ? (
													<>在服务器上可访问整个 Pupa 数据库及每一个交付。</>
												) : null}
											</>
										) : null}
										{widenFilled ? (
											<>
												Claude Code 将获得额外的路径、域名或环境变量访问权限。
											</>
										) : null}
									</>
								}
							/>
						) : null}
						{claude.permissionPrompts === "host" ? (
							<ApprovalUnavailable />
						) : null}
					</>
				);
			case "codex":
				return (
					<>
						<div className="perm-rows">
							<ChoiceRow
								{...row("--ask-for-approval", "何时要求批准")}
								options={codexApprovals}
								value={codex.askForApproval}
								onChange={(askForApproval) =>
									setCodex((current) => ({ ...current, askForApproval }))
								}
							/>
							<ChoiceRow
								{...row("--sandbox", "沙箱范围")}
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
										把 Codex 的 <code>--sandbox</code> 设为{" "}
										<code>danger-full-access</code>{" "}
										后，文件系统和网络将不再有沙箱边界。
									</>
								}
							/>
						) : null}
						{codex.askForApproval === "on-request" ? (
							<ApprovalUnavailable />
						) : null}
					</>
				);
			case "cursor": {
				const sandboxRow = row("--sandbox", "是否启用沙箱");
				const forceRow = row("--force", "跳过确认");
				const action =
					cursor.sandbox === "disabled" && cursor.force ? (
						<>
							关闭 Grok CLI 的沙箱并传入 <code>--force</code>{" "}
							后，限制会明显变弱，本来需要批准的操作也可能被直接执行。
						</>
					) : cursor.sandbox === "disabled" ? (
						<>
							把 Grok CLI 的 <code>--sandbox</code> 设为 <code>disabled</code>{" "}
							后，将改用允许列表模式，限制会变弱。
						</>
					) : (
						<>
							给 Grok CLI 传入 <code>--force</code>{" "}
							后，本来需要批准的操作也可能被直接执行。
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
								Grok CLI 不支持 Pupa 在工具调用前检查路径。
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
								{...row("--mode", "运行模式")}
								options={antigravityModes}
								value={antigravity.mode}
								onChange={(mode) =>
									setAntigravity((current) => ({ ...current, mode }))
								}
							/>
							<ToggleRow
								{...row("--dangerously-skip-permissions", "跳过权限检查")}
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
										传入 <code>--dangerously-skip-permissions</code>{" "}
										会自动批准每一次工具调用，包括写文件和执行命令。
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
			<legend className="field-label">运行权限</legend>
			{body}
		</fieldset>
	);
};

const WidenField = ({
	flag,
	value,
	hint,
	error,
	placeholder,
	onChange,
}: {
	flag: string;
	value: string;
	hint: string;
	error: string | null;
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
