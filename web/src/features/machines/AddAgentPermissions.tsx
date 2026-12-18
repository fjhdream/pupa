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
			if (permissionMode !== "bypassPermissions") {
				return t("扩大访问范围", "Broader access");
			}
			return allowRead.length || allowDomains.length || allowEnv.length
				? t("关闭沙箱并扩大访问范围", "Sandbox off, broader access")
				: t("关闭沙箱", "Sandbox off");
		}
		case "codex":
			return t("关闭沙箱", "Sandbox off");
		case "cursor":
			if (gate.permissions.sandbox !== "disabled") {
				return t("跳过操作确认", "Confirmations skipped");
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
	if (items.length > 32) return t("最多 32 项。", "Enter up to 32 items.");
	const bad = items.find((item) => !accepts(item));
	return bad === undefined ? null : message(bad);
};

const pathError = (value: string) => {
	const home = splitPermissionList(value).find((item) =>
		namesHomeDirectory(item),
	);
	if (home !== undefined) {
		return t(
			`「${home}」是整个主目录。这里要写主目录里的一个路径，例如 ~/datasets。`,
			`“${home}” is your entire home directory. Enter a path inside it, such as ~/datasets.`,
		);
	}
	return listError(
		value,
		(item) => StoredPath.safeParse(item).success,
		(item) =>
			t(
				`「${item}」不符合规则：要写绝对路径，或以 ~/ 开头。`,
				`“${item}” is invalid. Use an absolute path or start with ~/.`,
			),
	);
};

const domainError = (value: string) =>
	listError(
		value,
		(item) => AllowedDomain.safeParse(item).success,
		(item) =>
			t(
				`请把「${item}」改为主机名，如 registry.example.com 或 *.example.com。`,
				`Replace “${item}” with a hostname such as registry.example.com or *.example.com.`,
			),
	);

const envError = (value: string) => {
	const items = splitPermissionList(value);
	if (items.length > 32) return t("最多 32 项。", "Enter up to 32 items.");
	const blocked = items.find((item) =>
		unsandboxedStartupVariables.has(item.toLowerCase()),
	);
	if (blocked !== undefined) {
		return t(
			`${blocked} 不能写在这里。NODE_OPTIONS、NODE_PATH、LD_PRELOAD 和动态库加载变量会被拒绝。`,
			`${blocked} isn’t allowed here. Pupa rejects NODE_OPTIONS, NODE_PATH, LD_PRELOAD and dynamic library loader variables.`,
		);
	}
	return listError(
		value,
		(item) => VariableName.safeParse(item).success,
		(item) =>
			t(
				`「${item}」不是可用的环境变量名。`,
				`“${item}” isn’t a valid environment variable name.`,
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
				<strong>{t("这是高风险选项。", "High risk.")}</strong> {action}
			</p>
			<p>
				{t(
					"放宽的权限适用于所有成员，包括以后加入的人。仅在信任所有成员时启用。",
					"These permissions apply to all current and future members. Enable them only if you trust everyone.",
				)}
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
					"我了解放宽或关闭这些限制的风险，同意对所有成员生效",
					"I understand the risks of relaxing or removing these limits and agree to apply this change to all members.",
				)}
			</span>
		</label>
	</>
);

const ApprovalUnavailable = () => (
	<p className="perm-note" data-copy="permission">
		{t(
			"房间暂不支持审批，请改选无需审批的选项。",
			"Approvals aren’t available here. Choose an option that doesn’t require approval.",
		)}
	</p>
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
								{...row("--permission-mode", t("权限模式", "Permission mode"))}
								options={claudeModes}
								value={claude.permissionMode}
								onChange={(permissionMode) =>
									setClaude((current) => ({ ...current, permissionMode }))
								}
							/>
							<ChoiceRow
								{...row(
									"--permission-prompts",
									t("权限询问", "Permission prompts"),
								)}
								options={claudePrompts}
								value={claude.permissionPrompts}
								onChange={(permissionPrompts) =>
									setClaude((current) => ({ ...current, permissionPrompts }))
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
										hint={t(
											"绝对路径或以 ~/ 开头，每行一个。",
											"One path per line, absolute or ~/.",
										)}
										error={readError}
										placeholder="/opt/datasets"
										onChange={(allowRead) =>
											setClaude((current) => ({ ...current, allowRead }))
										}
									/>
									<WidenField
										flag="--allow-domain"
										value={claude.allowDomain}
										hint={t(
											"主机名，每行一个，可用通配符。",
											"One host per line, wildcards OK.",
										)}
										error={domainProblem}
										placeholder="*.example.com"
										onChange={(allowDomain) =>
											setClaude((current) => ({ ...current, allowDomain }))
										}
									/>
									<WidenField
										flag="--allow-env"
										data-copy="permission"
										value={claude.allowEnv}
										hint={t(
											"只填变量名，每行一个，禁用启动和动态库加载变量。",
											"One name per line. Startup and dynamic library loader variables are blocked.",
										)}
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
												<code>bypassPermissions</code>
												{t(
													" 让该 Agent 每次运行都关掉 Pupa 的沙箱。文件工具可访问工作目录以外的路径，仍禁止修改检查程序、工作目录下的 ",
													" disables Pupa’s sandbox every time this agent runs. Its file tools can access paths outside the working directory but can’t modify the checker, the working directory’s ",
												)}
												<code>.git</code>
												{t("、", ", ")}
												<code>.claude</code>
												{t("、", ", ")}
												<code>.vscode</code>
												{t("、", " or ")}
												<code>.idea</code>
												{t(
													" 和 shell、Git 配置。 没有沙箱的 shell 不受上述限制，可读写当前用户能访问的文件、读取剩余环境变量、自由联网，也能篡改 Pupa 及其运行的程序。 该 Agent 存在期间，同一主机上其他 Agent 的限制就不能保证。",
													" folders, or shell and Git settings. An unsandboxed shell can bypass those restrictions. It can read and write files accessible to the current user, read the remaining environment variables, access the network freely, and tamper with Pupa and the programs it runs. While this agent exists, Pupa can’t guarantee the restrictions on other agents on the same host.",
												)}
												{host === "server" &&
													t(
														"在服务器上可访问整个 Pupa 数据库及每一个交付。",
														" On the server, it can access the entire Pupa database and every delivery.",
													)}
												{host === "sandbox" &&
													t(
														"关闭沙箱后，它能读到云端沙箱里的模型密钥，联网也不再受限。",
														" With the sandbox off, it can read the model key in the cloud sandbox, and its network access is unrestricted.",
													)}
											</>
										) : null}
										{widenFilled &&
											t(
												"Claude Code 将获得额外的路径、域名或环境变量访问权限。",
												" Claude Code gains access to extra paths, domains or environment variables.",
											)}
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
								{...row(
									"--ask-for-approval",
									t("何时要求批准", "Ask for approval"),
								)}
								options={codexApprovals}
								value={codex.askForApproval}
								onChange={(askForApproval) =>
									setCodex((current) => ({ ...current, askForApproval }))
								}
							/>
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
										{t("把 Codex 的 ", "Setting Codex’s ")}
										<code>--sandbox</code>
										{t(" 设为 ", " to ")}
										<code>danger-full-access</code>
										{t(
											" 后，文件系统和网络将不再有沙箱边界。",
											" removes sandbox restrictions on the file system and network.",
										)}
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
				const sandboxRow = row("--sandbox", t("是否启用沙箱", "Sandbox"));
				const forceRow = row("--force", t("跳过确认", "Skip confirmation"));
				const action =
					cursor.sandbox === "disabled" && cursor.force ? (
						<>
							{t(
								"关闭 Grok CLI 的沙箱并传入 ",
								"Disabling the Grok CLI sandbox and passing ",
							)}
							<code>--force</code>
							{t(
								" 后，限制会明显变弱，本来需要批准的操作也可能被直接执行。",
								" weakens protections and may allow actions to run without the usual approval.",
							)}
						</>
					) : cursor.sandbox === "disabled" ? (
						<>
							{t("把 Grok CLI 的 ", "Setting Grok CLI’s ")}
							<code>--sandbox</code>
							{t(" 设为 ", " to ")}
							<code>disabled</code>
							{t(
								" 后，将改用允许列表模式，限制会变弱。",
								" switches to a less restrictive allowlist.",
							)}
						</>
					) : (
						<>
							{t("给 Grok CLI 传入 ", "Passing ")}
							<code>--force</code>
							{t(
								" 后，本来需要批准的操作也可能被直接执行。",
								" to Grok CLI may allow actions to run without the usual approval.",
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
									"Grok CLI 不支持 Pupa 在工具调用前检查路径。",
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
										{t("传入 ", "Passing ")}
										<code>--dangerously-skip-permissions</code>
										{t(
											" 会自动批准每一次工具调用，包括写文件和执行命令。",
											" automatically approves every tool call, including writing files and running commands.",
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
