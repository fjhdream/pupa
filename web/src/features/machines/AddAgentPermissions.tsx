import type { RunnerKind } from "@pupa/contract/events.ts";
import {
	AllowedDomain,
	type AntigravityMode,
	AntigravityMode as AntigravityModeSchema,
	type AntigravityPermissions,
	type ClaudePermissionMode,
	ClaudePermissionMode as ClaudePermissionModeSchema,
	type ClaudePermissions,
	type CodexPermissions,
	type CodexSandboxMode,
	CodexSandboxMode as CodexSandboxModeSchema,
	type CursorPermissions,
	type CursorSandboxMode,
	CursorSandboxMode as CursorSandboxModeSchema,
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
	type Choice,
	FlagRow,
	Options,
	RowValue,
	Tag,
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
	open: { mode: boolean; prompts: boolean; widen: boolean };
};

type CodexDraft = {
	askForApproval: "never" | "on-request";
	sandbox: CodexSandboxMode;
	open: { approval: boolean; sandbox: boolean };
};

type CursorDraft = {
	sandbox: CursorSandboxMode;
	force: boolean;
	open: { sandbox: boolean; force: boolean };
};

type AntigravityDraft = {
	mode: AntigravityMode;
	dangerouslySkipPermissions: boolean;
	open: { mode: boolean; skip: boolean };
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

const antigravityModes: readonly Choice[] = [
	{ value: "auto", label: "auto" },
	{ value: "accept-edits", label: "accept-edits" },
];

const claudeModes: readonly Choice[] = [
	{ value: "auto", label: "auto" },
	{ value: "default", label: "default（也称 Manual）" },
	{ value: "acceptEdits", label: "acceptEdits" },
	{ value: "plan", label: "plan" },
	{ value: "dontAsk", label: "dontAsk" },
	{
		value: "bypassPermissions",
		label: "bypassPermissions",
		badge: "高风险",
		tone: "danger",
	},
];

const claudePrompts: readonly Choice[] = [
	{ value: "none", label: "none" },
	{ value: "host", label: "host", badge: "暂不可用", tone: "unavailable" },
];

const codexApprovals: readonly Choice[] = [
	{ value: "never", label: "never" },
	{
		value: "on-request",
		label: "on-request",
		badge: "暂不可用",
		tone: "unavailable",
	},
];

const codexSandboxes: readonly Choice[] = [
	{
		value: "workspace-write",
		label: "workspace-write",
	},
	{ value: "read-only", label: "read-only" },
	{
		value: "danger-full-access",
		label: "danger-full-access",
		badge: "高风险",
		tone: "danger",
	},
];

const cursorSandboxes: readonly Choice[] = [
	{ value: "enabled", label: "enabled" },
	{ value: "disabled", label: "disabled", badge: "高风险", tone: "danger" },
];

const badgeOf = (options: readonly Choice[], value: string) =>
	options.find((option) => option.value === value);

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
	open: { mode: false, prompts: false, widen: false },
});

const initialCodex = (): CodexDraft => ({
	askForApproval: "never",
	sandbox: defaultCodexPermissions.sandbox,
	open: { approval: false, sandbox: false },
});

const initialCursor = (): CursorDraft => ({
	sandbox: defaultCursorPermissions.sandbox,
	force: false,
	open: { sandbox: false, force: false },
});

const initialAntigravity = (): AntigravityDraft => ({
	mode: defaultAntigravityPermissions.mode,
	dangerouslySkipPermissions: false,
	open: { mode: false, skip: false },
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
	const name = useId();
	const [claude, setClaude] = useState(initialClaude);
	const [codex, setCodex] = useState(initialCodex);
	const [cursor, setCursor] = useState(initialCursor);
	const [antigravity, setAntigravity] = useState(initialAntigravity);
	const readError = pathError(claude.allowRead);
	const domainProblem = domainError(claude.allowDomain);
	const envProblem = envError(claude.allowEnv);

	const gate = useMemo((): PermissionGate => {
		switch (runner) {
			case "claude-code": {
				const errors =
					readError !== null || domainProblem !== null || envProblem !== null;
				const loosened =
					claude.permissionMode === "bypassPermissions" ||
					(!errors &&
						(splitPermissionList(claude.allowRead).length > 0 ||
							splitPermissionList(claude.allowDomain).length > 0 ||
							splitPermissionList(claude.allowEnv).length > 0));
				if (claude.permissionPrompts === "host" || errors) {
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
					highRisk: loosened,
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
			case "cursor": {
				const loosened = cursor.sandbox === "disabled" || cursor.force;
				const permissions: CursorPermissions = {
					sandbox: cursor.sandbox,
					force: cursor.force,
				};
				return {
					runner,
					highRisk: loosened,
					permissions,
				};
			}
			case "antigravity": {
				const loosened = antigravity.dangerouslySkipPermissions;
				const permissions: AntigravityPermissions = {
					mode: antigravity.mode,
					dangerouslySkipPermissions: antigravity.dangerouslySkipPermissions,
				};
				return {
					runner,
					highRisk: loosened,
					permissions,
				};
			}
			default: {
				const _exhaustive: never = runner;
				return _exhaustive;
			}
		}
	}, [
		antigravity,
		claude,
		codex,
		cursor,
		domainProblem,
		envProblem,
		readError,
		runner,
	]);

	useLayoutEffect(() => {
		onChange(gate);
	}, [gate, onChange]);

	const modeBadge = badgeOf(claudeModes, claude.permissionMode);
	const promptBadge = badgeOf(claudePrompts, claude.permissionPrompts);
	const approvalBadge = badgeOf(codexApprovals, codex.askForApproval);
	const codexSandboxBadge = badgeOf(codexSandboxes, codex.sandbox);
	const cursorSandboxBadge = badgeOf(cursorSandboxes, cursor.sandbox);
	const widenFilled =
		splitPermissionList(claude.allowRead).length > 0 ||
		splitPermissionList(claude.allowDomain).length > 0 ||
		splitPermissionList(claude.allowEnv).length > 0;

	const body = (() => {
		switch (runner) {
			case "claude-code":
				return (
					<>
						<div className="perm-rows">
							<FlagRow
								name="--permission-mode"
								title="权限模式"
								open={claude.open.mode}
								onToggle={() =>
									setClaude((current) => ({
										...current,
										open: { ...current.open, mode: !current.open.mode },
									}))
								}
								value={
									<RowValue
										badge={modeBadge?.badge}
										tone={modeBadge?.tone}
										text={claude.permissionMode}
									/>
								}
							>
								<Options
									legend="--permission-mode"
									name={`${name}-mode`}
									options={claudeModes}
									value={claude.permissionMode}
									onChange={(value) => {
										const parsed = ClaudePermissionModeSchema.safeParse(value);
										if (!parsed.success) return;
										setClaude((current) => ({
											...current,
											permissionMode: parsed.data,
										}));
									}}
								/>
							</FlagRow>
							<FlagRow
								name="--permission-prompts"
								title="权限询问"
								open={claude.open.prompts}
								onToggle={() =>
									setClaude((current) => ({
										...current,
										open: {
											...current.open,
											prompts: !current.open.prompts,
										},
									}))
								}
								value={
									<RowValue
										badge={promptBadge?.badge}
										tone={promptBadge?.tone}
										text={claude.permissionPrompts}
									/>
								}
							>
								<Options
									legend="--permission-prompts"
									name={`${name}-prompts`}
									options={claudePrompts}
									value={claude.permissionPrompts}
									onChange={(value) => {
										if (value !== "none" && value !== "host") return;
										setClaude((current) => ({
											...current,
											permissionPrompts: value,
										}));
									}}
								/>
							</FlagRow>
							<FlagRow
								name="--allow-read / --allow-domain / --allow-env"
								title="额外授权"
								open={claude.open.widen}
								onToggle={() =>
									setClaude((current) => ({
										...current,
										open: { ...current.open, widen: !current.open.widen },
									}))
								}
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
						{claude.permissionMode === "bypassPermissions" ||
						(widenFilled &&
							readError === null &&
							domainProblem === null &&
							envProblem === null) ? (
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
							<FlagRow
								name="--ask-for-approval"
								title="何时要求批准"
								open={codex.open.approval}
								onToggle={() =>
									setCodex((current) => ({
										...current,
										open: {
											...current.open,
											approval: !current.open.approval,
										},
									}))
								}
								value={
									<RowValue
										badge={approvalBadge?.badge}
										tone={approvalBadge?.tone}
										text={codex.askForApproval}
									/>
								}
							>
								<Options
									legend="--ask-for-approval"
									name={`${name}-approval`}
									options={codexApprovals}
									value={codex.askForApproval}
									onChange={(value) => {
										if (value !== "never" && value !== "on-request") return;
										setCodex((current) => ({
											...current,
											askForApproval: value,
										}));
									}}
								/>
							</FlagRow>
							<FlagRow
								name="--sandbox"
								title="沙箱范围"
								open={codex.open.sandbox}
								onToggle={() =>
									setCodex((current) => ({
										...current,
										open: {
											...current.open,
											sandbox: !current.open.sandbox,
										},
									}))
								}
								value={
									<RowValue
										badge={codexSandboxBadge?.badge}
										tone={codexSandboxBadge?.tone}
										text={codex.sandbox}
									/>
								}
							>
								<Options
									legend="--sandbox"
									name={`${name}-sandbox`}
									options={codexSandboxes}
									value={codex.sandbox}
									onChange={(value) => {
										const parsed = CodexSandboxModeSchema.safeParse(value);
										if (!parsed.success) return;
										setCodex((current) => ({
											...current,
											sandbox: parsed.data,
										}));
									}}
								/>
							</FlagRow>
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
							<FlagRow
								name="--sandbox"
								title="是否启用沙箱"
								open={cursor.open.sandbox}
								onToggle={() =>
									setCursor((current) => ({
										...current,
										open: {
											...current.open,
											sandbox: !current.open.sandbox,
										},
									}))
								}
								value={
									<RowValue
										badge={cursorSandboxBadge?.badge}
										tone={cursorSandboxBadge?.tone}
										text={cursor.sandbox}
									/>
								}
							>
								<Options
									legend="--sandbox"
									name={`${name}-cursor-sandbox`}
									options={cursorSandboxes}
									value={cursor.sandbox}
									onChange={(value) => {
										const parsed = CursorSandboxModeSchema.safeParse(value);
										if (!parsed.success) return;
										setCursor((current) => ({
											...current,
											sandbox: parsed.data,
										}));
									}}
								/>
							</FlagRow>
							<FlagRow
								name="--force"
								title="跳过确认"
								open={cursor.open.force}
								onToggle={() =>
									setCursor((current) => ({
										...current,
										open: { ...current.open, force: !current.open.force },
									}))
								}
								value={
									<RowValue
										badge={cursor.force ? "高风险" : undefined}
										tone={cursor.force ? "danger" : undefined}
										text={cursor.force ? "传入" : "不传"}
									/>
								}
							>
								<fieldset className="perm-options">
									<legend className="sr-only">--force</legend>
									<label
										className="perm-option"
										data-tone={cursor.force ? "danger" : undefined}
									>
										<input
											type="checkbox"
											checked={cursor.force}
											onChange={(event) => {
												const force = event.target.checked;
												setCursor((current) => ({
													...current,
													force,
												}));
											}}
										/>
										<span>
											{cursor.force ? "传入 --force" : "不传 --force"}
										</span>
										{cursor.force && <Tag label="高风险" tone="danger" />}
									</label>
								</fieldset>
							</FlagRow>
						</div>
						{(cursor.open.sandbox || cursor.open.force) && (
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
							<FlagRow
								name="--mode"
								title="运行模式"
								open={antigravity.open.mode}
								onToggle={() =>
									setAntigravity((current) => ({
										...current,
										open: { ...current.open, mode: !current.open.mode },
									}))
								}
								value={<RowValue text={antigravity.mode} />}
							>
								<Options
									legend="--mode"
									name={`${name}-agy-mode`}
									options={antigravityModes}
									value={antigravity.mode}
									onChange={(value) => {
										const parsed = AntigravityModeSchema.safeParse(value);
										if (!parsed.success) return;
										setAntigravity((current) => ({
											...current,
											mode: parsed.data,
										}));
									}}
								/>
							</FlagRow>
							<FlagRow
								name="--dangerously-skip-permissions"
								title="跳过权限检查"
								open={antigravity.open.skip}
								onToggle={() =>
									setAntigravity((current) => ({
										...current,
										open: { ...current.open, skip: !current.open.skip },
									}))
								}
								value={
									<RowValue
										badge={
											antigravity.dangerouslySkipPermissions
												? "高风险"
												: undefined
										}
										tone={
											antigravity.dangerouslySkipPermissions
												? "danger"
												: undefined
										}
										text={
											antigravity.dangerouslySkipPermissions ? "传入" : "不传"
										}
									/>
								}
							>
								<fieldset className="perm-options">
									<legend className="sr-only">
										--dangerously-skip-permissions
									</legend>
									<label
										className="perm-option"
										data-tone={
											antigravity.dangerouslySkipPermissions
												? "danger"
												: undefined
										}
									>
										<input
											type="checkbox"
											checked={antigravity.dangerouslySkipPermissions}
											onChange={(event) => {
												const dangerouslySkipPermissions = event.target.checked;
												setAntigravity((current) => ({
													...current,
													dangerouslySkipPermissions,
												}));
											}}
										/>
										<span>
											{antigravity.dangerouslySkipPermissions
												? "传入 --dangerously-skip-permissions"
												: "不传 --dangerously-skip-permissions"}
										</span>
										{antigravity.dangerouslySkipPermissions ? (
											<Tag label="高风险" tone="danger" />
										) : null}
									</label>
								</fieldset>
							</FlagRow>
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
