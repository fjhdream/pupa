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
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { ArrowDownIcon } from "../../icons.tsx";
import { useOffers } from "../../mode.ts";

export type PermissionGate =
	| {
			runner: "claude-code";
			blocked: boolean;
			acceptsRisk: boolean;
			permissions: ClaudePermissions | null;
	  }
	| {
			runner: "codex";
			blocked: boolean;
			acceptsRisk: boolean;
			permissions: CodexPermissions | null;
	  }
	| {
			runner: "cursor";
			blocked: boolean;
			acceptsRisk: boolean;
			permissions: CursorPermissions | null;
	  }
	| {
			runner: "antigravity";
			blocked: boolean;
			acceptsRisk: boolean;
			permissions: AntigravityPermissions | null;
	  };

type Tone = "ok" | "danger" | "new";

type Choice = {
	value: string;
	label: string;
	badge?: string;
	tone?: Tone;
};

type ClaudeDraft = {
	permissionMode: ClaudePermissionMode;
	permissionPrompts: "none" | "host";
	allowRead: string;
	allowDomain: string;
	allowEnv: string;
	open: { mode: boolean; prompts: boolean; widen: boolean };
	acceptsRisk: boolean;
};

type CodexDraft = {
	askForApproval: "never" | "on-request";
	sandbox: CodexSandboxMode;
	open: { approval: boolean; sandbox: boolean };
	acceptsRisk: boolean;
};

type CursorDraft = {
	sandbox: CursorSandboxMode;
	force: boolean;
	open: { sandbox: boolean; force: boolean };
	acceptsRisk: boolean;
};

type AntigravityDraft = {
	mode: AntigravityMode;
	dangerouslySkipPermissions: boolean;
	open: { mode: boolean; skip: boolean };
	acceptsRisk: boolean;
};

const antigravityModes: readonly Choice[] = [
	{ value: "auto", label: "auto", badge: "今天", tone: "ok" },
	{ value: "accept-edits", label: "accept-edits" },
];

const claudeModes: readonly Choice[] = [
	{ value: "auto", label: "auto", badge: "今天", tone: "ok" },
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
	{ value: "none", label: "none", badge: "今天", tone: "ok" },
	{ value: "host", label: "host", badge: "新能力", tone: "new" },
];

const codexApprovals: readonly Choice[] = [
	{ value: "never", label: "never", badge: "今天", tone: "ok" },
	{ value: "on-request", label: "on-request", badge: "新能力", tone: "new" },
];

const codexSandboxes: readonly Choice[] = [
	{
		value: "workspace-write",
		label: "workspace-write",
		badge: "今天",
		tone: "ok",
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
	{ value: "enabled", label: "enabled", badge: "今天", tone: "ok" },
	{ value: "disabled", label: "disabled", badge: "高风险", tone: "danger" },
];

const roomRisk = {
	blast:
		"放宽或关闭这些限制，会影响到这个交付里所有能 @ 这个 Agent 的人，包括以后加入的人。他们派给它的任务也会按这个更宽松的权限运行。请只在你信任这个交付里的每一个人时再选。",
	accept:
		"我了解放宽或关闭这些限制，会让这个交付里的所有人，包括以后加入的人，都按更宽松的权限使用这个 Agent",
};

const ownRisk = {
	blast:
		"放宽或关闭这些限制后，这个 Agent 在这台电脑上能做的事更多。请只在你清楚它要做什么时再选。",
	accept: "我了解放宽或关闭这些限制，会让这个 Agent 按更宽松的权限运行",
};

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

const claudeStillLoose = (draft: ClaudeDraft) =>
	draft.permissionMode === "bypassPermissions" ||
	splitPermissionList(draft.allowRead).length > 0 ||
	splitPermissionList(draft.allowDomain).length > 0 ||
	splitPermissionList(draft.allowEnv).length > 0;

const domainError = (value: string) =>
	listError(
		value,
		(item) => AllowedDomain.safeParse(item).success,
		(item) =>
			`「${item}」不符合规则：写主机名，例如 registry.example.com 或 *.example.com，不要写成网址。`,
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

const Tag = ({ label, tone }: { label: string; tone: Tone }) => (
	<span className={`perm-tag perm-tag-${tone}`}>{label}</span>
);

const RowValue = ({
	badge,
	tone,
	text,
}: {
	badge?: string;
	tone?: Tone;
	text: string;
}) => (
	<span className="perm-row-value">
		{badge !== undefined && tone !== undefined ? (
			<Tag label={badge} tone={tone} />
		) : null}
		<span>{text}</span>
	</span>
);

const FlagRow = ({
	name,
	title,
	value,
	open,
	onToggle,
	children,
}: {
	name: string;
	title: string;
	value: ReactNode;
	open: boolean;
	onToggle: () => void;
	children: ReactNode;
}) => (
	<>
		<button
			type="button"
			className="perm-row"
			aria-expanded={open}
			title={title}
			onClick={onToggle}
		>
			<span className="perm-row-name">
				<code>{name}</code>
			</span>
			{value}
			<ArrowDownIcon />
		</button>
		{open ? <div className="perm-row-panel">{children}</div> : null}
	</>
);

const Options = ({
	legend,
	name,
	options,
	value,
	onChange,
}: {
	legend: string;
	name: string;
	options: readonly Choice[];
	value: string;
	onChange: (value: string) => void;
}) => (
	<fieldset className="perm-options">
		<legend className="sr-only">{legend}</legend>
		{options.map((option) => (
			<label key={option.value} className="perm-option" data-tone={option.tone}>
				<input
					type="radio"
					name={name}
					value={option.value}
					checked={value === option.value}
					onChange={() => onChange(option.value)}
				/>
				<span>{option.label}</span>
				{option.badge !== undefined && option.tone !== undefined ? (
					<Tag label={option.badge} tone={option.tone} />
				) : null}
			</label>
		))}
	</fieldset>
);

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
}) => {
	const risk = useOffers().otherPeople ? roomRisk : ownRisk;
	return (
		<>
			<div className="perm-risk" role="alert">
				<p>
					<strong>这是高风险选项。</strong> {action}
				</p>
				<p>{risk.blast}</p>
			</div>
			<label className="consent-check" data-tone="danger">
				<input
					type="checkbox"
					checked={checked}
					onChange={(event) => onChange(event.target.checked)}
				/>
				<span>{risk.accept}</span>
			</label>
		</>
	);
};

const NewCapability = ({ which }: { which: ReactNode }) => (
	<p className="perm-note">
		<strong>这是新能力，不是今天已经存在的开关。</strong>
		{which}
		之后，需要有人在群里回答批准请求才能成立。群里目前没有审批入口，所以现在还不能真正启用，也就不能添加。
	</p>
);

const CannotWiden = ({ runner }: { runner: "codex" | "cursor" }) => (
	<p className="perm-cannot">
		<code>--allow-read</code> / <code>--allow-domain</code> /{" "}
		<code>--allow-env</code> 只对 Claude Code 生效，给{" "}
		{runner === "codex" ? "Codex" : "Cursor"} 配不了。
		{runner === "cursor"
			? "Pupa 也加不上 Claude Code 那种调用前的路径钩子。"
			: null}
	</p>
);

const initialClaude = (): ClaudeDraft => ({
	permissionMode: defaultClaudePermissions.permissionMode,
	permissionPrompts: "none",
	allowRead: "",
	allowDomain: "",
	allowEnv: "",
	open: { mode: false, prompts: false, widen: false },
	acceptsRisk: false,
});

const initialCodex = (): CodexDraft => ({
	askForApproval: "never",
	sandbox: defaultCodexPermissions.sandbox,
	open: { approval: false, sandbox: false },
	acceptsRisk: false,
});

const initialCursor = (): CursorDraft => ({
	sandbox: defaultCursorPermissions.sandbox,
	force: false,
	open: { sandbox: false, force: false },
	acceptsRisk: false,
});

const initialAntigravity = (): AntigravityDraft => ({
	mode: defaultAntigravityPermissions.mode,
	dangerouslySkipPermissions: false,
	open: { mode: false, skip: false },
	acceptsRisk: false,
});

export const AddAgentPermissions = ({
	runner,
	onServer,
	onChange,
}: {
	runner: RunnerKind;
	onServer: boolean;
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
				const blocked =
					claude.permissionPrompts === "host" ||
					errors ||
					(loosened && !claude.acceptsRisk);
				if (claude.permissionPrompts === "host" || errors) {
					return {
						runner,
						blocked: true,
						acceptsRisk: false,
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
					blocked,
					acceptsRisk: loosened,
					permissions,
				};
			}
			case "codex": {
				const loosened = codex.sandbox === "danger-full-access";
				if (codex.askForApproval === "on-request") {
					return {
						runner,
						blocked: true,
						acceptsRisk: false,
						permissions: null,
					};
				}
				const permissions: CodexPermissions = {
					askForApproval: "never",
					sandbox: codex.sandbox,
				};
				return {
					runner,
					blocked: loosened && !codex.acceptsRisk,
					acceptsRisk: loosened,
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
					blocked: loosened && !cursor.acceptsRisk,
					acceptsRisk: loosened,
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
					blocked: loosened && !antigravity.acceptsRisk,
					acceptsRisk: loosened,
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

	useEffect(() => {
		onChange(gate);
	}, [gate, onChange]);

	const modeBadge = badgeOf(claudeModes, claude.permissionMode);
	const promptBadge = badgeOf(claudePrompts, claude.permissionPrompts);
	const approvalBadge = badgeOf(codexApprovals, codex.askForApproval);
	const codexSandboxBadge = badgeOf(codexSandboxes, codex.sandbox);
	const cursorSandboxBadge = badgeOf(cursorSandboxes, cursor.sandbox);
	const antigravityModeBadge = badgeOf(antigravityModes, antigravity.mode);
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
										setClaude((current) => {
											const next = {
												...current,
												permissionMode: parsed.data,
											};
											return {
												...next,
												acceptsRisk: claudeStillLoose(next)
													? current.acceptsRisk
													: false,
											};
										});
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
								title="额外放宽路径、域名和变量"
								open={claude.open.widen}
								onToggle={() =>
									setClaude((current) => ({
										...current,
										open: { ...current.open, widen: !current.open.widen },
									}))
								}
								value={
									<span className="perm-row-value">
										<Tag label="仅 Claude Code" tone="ok" />
										{widenFilled ? (
											<span className="perm-row-text">已填写</span>
										) : null}
									</span>
								}
							>
								<div className="perm-widen">
									<p className="perm-help">
										只对 Claude Code 生效。环境变量只填名字，不填值。
									</p>
									<WidenField
										flag="--allow-read"
										value={claude.allowRead}
										hint="绝对路径或以 ~/ 开头，每行一个。"
										error={readError}
										placeholder="例如 /opt/datasets"
										onChange={(allowRead) =>
											setClaude((current) => {
												const next = { ...current, allowRead };
												return {
													...next,
													acceptsRisk: claudeStillLoose(next)
														? current.acceptsRisk
														: false,
												};
											})
										}
									/>
									<WidenField
										flag="--allow-domain"
										value={claude.allowDomain}
										hint="主机名，例如 registry.example.com 或 *.example.com。"
										error={domainProblem}
										placeholder="例如 registry.example.com"
										onChange={(allowDomain) =>
											setClaude((current) => {
												const next = { ...current, allowDomain };
												return {
													...next,
													acceptsRisk: claudeStillLoose(next)
														? current.acceptsRisk
														: false,
												};
											})
										}
									/>
									<WidenField
										flag="--allow-env"
										value={claude.allowEnv}
										hint="NODE_OPTIONS、NODE_PATH、LD_PRELOAD 和动态库加载变量不能写在这里。"
										error={envProblem}
										placeholder="例如 NPM_TOKEN"
										onChange={(allowEnv) =>
											setClaude((current) => {
												const next = { ...current, allowEnv };
												return {
													...next,
													acceptsRisk: claudeStillLoose(next)
														? current.acceptsRisk
														: false,
												};
											})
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
								checked={claude.acceptsRisk}
								onChange={(acceptsRisk) =>
									setClaude((current) => ({ ...current, acceptsRisk }))
								}
								action={
									<>
										{claude.permissionMode === "bypassPermissions" ? (
											<>
												把 Claude Code 的 <code>--permission-mode</code> 设为{" "}
												<code>bypassPermissions</code> 后，这个 Agent
												的每次运行都关掉 Pupa
												的沙箱。文件工具可以使用工作目录以外的路径，但仍然不能改检查文件工具的程序，也不能改工作目录里的{" "}
												<code>.git</code>、<code>.claude</code>、
												<code>.vscode</code>、<code>.idea</code> 以及 shell 和
												git 的配置文件。没有沙箱的 shell
												不受这些限制，它能读、能写这个操作系统用户能碰到的路径，命令能读到剩下的环境变量，网络也不再限制。没有沙箱的
												shell 也能改 Pupa 自己和 Pupa 运行的程序，所以只要这个
												Agent 还在，这台电脑或这台服务器上其他 Agent
												的限制就不能保证，包括其他 Claude 权限模式、Codex 和
												Cursor。
												{onServer ? (
													<>
														放在服务器上时，这能碰到整个 Pupa
														数据库和这台服务器上的每一个交付。这个交付里的所有人，包括以后加入的人，都能
														@ 它。
													</>
												) : null}
											</>
										) : null}
										{widenFilled ? (
											<>
												这些放宽只对 Claude Code
												生效。多出来的可读路径、可连域名或可读取的环境变量，会作用于这个交付里所有能
												@ 这个 Agent 的人，包括以后加入的人。
											</>
										) : null}
									</>
								}
							/>
						) : null}
						{claude.permissionPrompts === "host" ? (
							<NewCapability
								which={
									<>
										把 <code>--permission-prompts</code> 设为 <code>
											host
										</code>{" "}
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
											acceptsRisk:
												parsed.data === "danger-full-access"
													? current.acceptsRisk
													: false,
										}));
									}}
								/>
							</FlagRow>
						</div>
						{codex.open.approval || codex.open.sandbox ? (
							<CannotWiden runner="codex" />
						) : null}
						{codex.sandbox === "danger-full-access" ? (
							<Risk
								checked={codex.acceptsRisk}
								onChange={(acceptsRisk) =>
									setCodex((current) => ({ ...current, acceptsRisk }))
								}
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
							<NewCapability
								which={
									<>
										把 <code>--ask-for-approval</code> 设为{" "}
										<code>on-request</code>{" "}
									</>
								}
							/>
						) : null}
					</>
				);
			case "cursor": {
				const action =
					cursor.sandbox === "disabled" && cursor.force ? (
						<>
							关闭 Cursor 的沙箱并传入 <code>--force</code>{" "}
							后，限制会明显变弱，本来需要批准的操作也可能被直接执行。
						</>
					) : cursor.sandbox === "disabled" ? (
						<>
							把 Cursor 的 <code>--sandbox</code> 设为 <code>disabled</code>{" "}
							后，将改用允许列表模式，限制会变弱。
						</>
					) : (
						<>
							给 Cursor 传入 <code>--force</code>{" "}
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
											acceptsRisk:
												parsed.data === "disabled" || current.force
													? current.acceptsRisk
													: false,
										}));
									}}
								/>
							</FlagRow>
							<FlagRow
								name="--force"
								title="是否跳过确认"
								open={cursor.open.force}
								onToggle={() =>
									setCursor((current) => ({
										...current,
										open: { ...current.open, force: !current.open.force },
									}))
								}
								value={
									<RowValue
										badge={cursor.force ? "高风险" : "今天"}
										tone={cursor.force ? "danger" : "ok"}
										text={cursor.force ? "传入" : "不传"}
									/>
								}
							>
								<fieldset className="perm-options">
									<legend className="sr-only">--force</legend>
									<label
										className="perm-option"
										data-tone={cursor.force ? "danger" : "ok"}
									>
										<input
											type="checkbox"
											checked={cursor.force}
											onChange={(event) => {
												const force = event.target.checked;
												setCursor((current) => ({
													...current,
													force,
													acceptsRisk:
														force || current.sandbox === "disabled"
															? current.acceptsRisk
															: false,
												}));
											}}
										/>
										<span>
											{cursor.force ? "传入 --force" : "不传 --force"}
										</span>
										<Tag
											label={cursor.force ? "高风险" : "今天"}
											tone={cursor.force ? "danger" : "ok"}
										/>
									</label>
									<p className="perm-help">
										今天 Pupa 不传这个参数。这不是群里审批。
									</p>
								</fieldset>
							</FlagRow>
						</div>
						{cursor.open.sandbox || cursor.open.force ? (
							<CannotWiden runner="cursor" />
						) : null}
						{cursor.sandbox === "disabled" || cursor.force ? (
							<Risk
								checked={cursor.acceptsRisk}
								onChange={(acceptsRisk) =>
									setCursor((current) => ({ ...current, acceptsRisk }))
								}
								action={action}
							/>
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
								value={
									<RowValue
										badge={antigravityModeBadge?.badge}
										tone={antigravityModeBadge?.tone}
										text={antigravity.mode}
									/>
								}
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
								title="是否跳过权限检查"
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
													acceptsRisk: dangerouslySkipPermissions
														? current.acceptsRisk
														: false,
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
								checked={antigravity.acceptsRisk}
								onChange={(acceptsRisk) =>
									setAntigravity((current) => ({ ...current, acceptsRisk }))
								}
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
				aria-describedby={error === null ? hintId : `${hintId} ${errorId}`}
				onChange={(event) => onChange(event.target.value)}
			/>
			<p className="field-hint" id={hintId}>
				{hint}
			</p>
			<FieldError id={errorId} message={error} />
		</label>
	);
};
