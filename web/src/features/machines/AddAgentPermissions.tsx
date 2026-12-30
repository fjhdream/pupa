import type { RunnerKind } from "@pupa/contract/events.ts";
import type {
	AntigravityMode,
	ClaudePermissionMode,
	CodexSandboxMode,
	CursorSandboxMode,
} from "@pupa/contract/permissions.ts";
import { Fragment, type ReactNode, useId, useState } from "react";
import { t } from "../../i18n.ts";
import type { Host } from "./agent-host.ts";
import {
	claudeProblems,
	type PermissionDrafts,
	type PermissionGate,
	widensClaude,
} from "./permission-gate.ts";
import {
	ChoiceRow,
	type Choices,
	FlagRow,
	RowValue,
	ToggleRow,
} from "./permission-row.tsx";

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

export const AddAgentPermissions = ({
	runner,
	host,
	drafts,
	gate,
	confirmed,
	onConfirm,
	onChange,
}: {
	runner: RunnerKind;
	host: Host["kind"] | null;
	drafts: PermissionDrafts;
	gate: PermissionGate;
	confirmed: boolean;
	onConfirm: (confirmed: boolean) => void;
	onChange: (drafts: PermissionDrafts) => void;
}) => {
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});

	function change<R extends RunnerKind>(
		program: R,
		changes: Partial<PermissionDrafts[R]>,
	) {
		onChange({ ...drafts, [program]: { ...drafts[program], ...changes } });
	}

	function row(name: string, title: string) {
		const key = `${runner}:${name}`;
		return {
			name,
			title,
			open: expanded[key] ?? false,
			onToggle: () => setExpanded((prev) => ({ ...prev, [key]: !prev[key] })),
		};
	}
	// The fields of a program, and what its settings put at risk.
	const [fields, risk] = ((): [ReactNode, ReactNode] => {
		switch (runner) {
			case "claude-code": {
				const claude = drafts[runner];
				const problems = claudeProblems(claude);
				const widened = widensClaude(claude);
				const unsandboxed = claude.permissionMode === "bypassPermissions";
				return [
					<div key={runner} className="perm-rows">
						<ChoiceRow
							{...row("--permission-mode", t("权限模式", "Permission mode"))}
							options={claudeModes}
							value={claude.permissionMode}
							onChange={(permissionMode) => change(runner, { permissionMode })}
						/>
						<FlagRow
							{...row(
								"--allow-read / --allow-domain / --allow-env",
								t("额外授权", "Extra access"),
							)}
							value={widened && <RowValue text={t("已填写", "Configured")} />}
						>
							<div className="perm-widen">
								<WidenField
									flag="--allow-read"
									value={claude.allowRead}
									error={problems.read}
									placeholder="/opt/datasets"
									onChange={(allowRead) => change(runner, { allowRead })}
								/>
								<WidenField
									flag="--allow-domain"
									value={claude.allowDomain}
									error={problems.domain}
									placeholder="*.example.com"
									onChange={(allowDomain) => change(runner, { allowDomain })}
								/>
								<WidenField
									flag="--allow-env"
									value={claude.allowEnv}
									hint={t("只填变量名，每行一个", "Names only, one per line")}
									error={problems.env}
									placeholder="NPM_TOKEN"
									onChange={(allowEnv) => change(runner, { allowEnv })}
								/>
							</div>
						</FlagRow>
					</div>,
					<>
						{unsandboxed ? (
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
						{widened &&
							t(
								"Claude Code 可访问所填路径、域名或环境变量。",
								" Claude Code can access the listed paths, domains or variables.",
							)}
					</>,
				];
			}
			case "codex": {
				const codex = drafts[runner];
				return [
					<div key={runner} className="perm-rows">
						<ChoiceRow
							{...row("--sandbox", t("沙箱范围", "Sandbox"))}
							options={codexSandboxes}
							value={codex.sandbox}
							onChange={(sandbox) => change(runner, { sandbox })}
						/>
					</div>,
					<>
						<code>danger-full-access</code>
						{t(
							" 取消文件和网络的沙箱限制。",
							" removes sandbox limits on files and the network.",
						)}
					</>,
				];
			}
			case "cursor": {
				const cursor = drafts[runner];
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
				return [
					<Fragment key={runner}>
						<div className="perm-rows">
							<ChoiceRow
								{...sandboxRow}
								options={cursorSandboxes}
								value={cursor.sandbox}
								onChange={(sandbox) => change(runner, { sandbox })}
							/>
							<ToggleRow
								{...forceRow}
								checked={cursor.force}
								onChange={(force) => change(runner, { force })}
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
					</Fragment>,
					action,
				];
			}
			case "antigravity": {
				const antigravity = drafts[runner];
				return [
					<div key={runner} className="perm-rows">
						<ChoiceRow
							{...row("--mode", t("运行模式", "Run mode"))}
							options={antigravityModes}
							value={antigravity.mode}
							onChange={(mode) => change(runner, { mode })}
						/>
						<ToggleRow
							{...row(
								"--dangerously-skip-permissions",
								t("跳过权限检查", "Skip permission checks"),
							)}
							checked={antigravity.dangerouslySkipPermissions}
							onChange={(dangerouslySkipPermissions) =>
								change(runner, { dangerouslySkipPermissions })
							}
						/>
					</div>,
					<>
						<code>--dangerously-skip-permissions</code>
						{t(
							" 自动批准所有工具调用，包括写文件和执行命令。",
							" approves every tool call, including file writes and commands.",
						)}
					</>,
				];
			}
			default: {
				const exhaustive: never = runner;
				return exhaustive;
			}
		}
	})();

	return (
		<fieldset className="field">
			<legend className="field-label">
				{t("运行权限", "Run permissions")}
			</legend>
			{fields}
			{gate.highRisk && (
				<Risk
					key={runner}
					checked={confirmed}
					onChange={onConfirm}
					action={risk}
				/>
			)}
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
