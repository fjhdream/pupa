import {
	type AgentModel,
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	defaultModel,
	Handle,
	type Member,
	modelsFor,
	type RunnerKind,
	runnerOrder,
} from "@pupa/contract/events.ts";
import type { DeliveryId, MachineId } from "@pupa/contract/ids.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import { admissionOf } from "@pupa/contract/programs.ts";
import {
	type Effort,
	initialThinking,
	retargetThinking,
	shownEffort,
	type Thinking,
} from "@pupa/contract/thinking.ts";
import type { MountName, SyncMode } from "@pupa/contract/workspaces.ts";
import {
	type FormEvent,
	type ReactNode,
	useCallback,
	useId,
	useRef,
	useState,
} from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { locale, t } from "../../i18n.ts";
import {
	FolderIcon,
	LaptopIcon,
	LayersIcon,
	ServerIcon,
} from "../../icons.tsx";
import {
	blockedText,
	defaultNames,
	modelLabel,
	quotaLabels,
	runnerLabels,
} from "../../labels.ts";
import { ThinkingControls } from "../../ThinkingControls.tsx";
import {
	AddAgentPermissions,
	type PermissionGate,
	riskSummary,
} from "./AddAgentPermissions.tsx";
import { agentHandle } from "./agent-handle.ts";
import {
	chooseHost,
	type HostKey,
	hostKey,
	machineLabel,
	placementOf,
	resolveWorkspaceBacking,
} from "./agent-host.ts";
import { Presence, ProgramMarks } from "./MachinesDialog.tsx";
import { type MachinesState, useMachines } from "./machines.ts";
import { Tag } from "./permission-row.tsx";

const addErrorText = (error: ClientError) =>
	isApiError(error, "forbidden")
		? t(
				"你没有在服务器上运行 Agent 的权限，请选择自己的机器。",
				"You can’t use the server. Choose your own machine.",
			)
		: errorText(error);

const Choice = ({
	name,
	checked,
	onChoose,
	icon,
	title,
	detail,
}: {
	name: string;
	checked: boolean;
	onChoose: () => void;
	icon?: ReactNode;
	title: string;
	detail?: ReactNode;
}) => {
	const id = useId();
	return (
		<label className="choice">
			<input
				type="radio"
				name={name}
				checked={checked}
				aria-labelledby={`${id}-title`}
				aria-describedby={detail === undefined ? undefined : `${id}-detail`}
				onChange={onChoose}
			/>
			{icon && (
				<span className="choice-icon" aria-hidden="true">
					{icon}
				</span>
			)}
			<span className="choice-text">
				<span id={`${id}-title`} className="choice-title">
					{title}
				</span>
				{detail !== undefined && (
					<span id={`${id}-detail`} className="choice-detail">
						{detail}
					</span>
				)}
			</span>
		</label>
	);
};

const MachineConsent = ({
	label,
	quota,
	consented,
	onConsent,
}: {
	label: string;
	quota: string;
	consented: boolean;
	onConsent: (consented: boolean) => void;
}) => (
	<div className="consent">
		<p data-copy="permission">
			{t(
				`所有成员（含以后加入者）都能在此机执行命令，消耗你的 ${quota} 额度。`,
				`All current and future members can run commands on this machine and use your ${quota} quota.`,
			)}
		</p>
		<label className="consent-check">
			<input
				type="checkbox"
				checked={consented}
				onChange={(event) => onConsent(event.target.checked)}
			/>
			<span>
				{t(
					`我同意交付里的所有人让它在「${label}」上运行命令`,
					`I allow everyone in this delivery to have the agent run commands on “${label}”.`,
				)}
			</span>
		</label>
	</div>
);

const NoPlacement = ({
	canUseServer,
	machines,
	onOpenMachines,
}: {
	canUseServer: boolean;
	machines: MachinesState;
	onOpenMachines: () => void;
}) => {
	switch (machines.kind) {
		case "loading":
			return (
				<p className="field-hint">
					{t("正在载入你的机器…", "Loading your machines…")}
				</p>
			);
		case "failed":
			return (
				<p className="field-error" role="alert">
					{t("没能载入你的机器：", "Couldn’t load your machines. ")}
					{errorText(machines.error)}
				</p>
			);
		case "ready":
			return (
				<div className="choice-empty">
					<p data-copy="permission">
						{canUseServer
							? t(
									"仅 Claude Code 可用服务器，此程序需使用自己的机器。",
									"Only Claude Code runs on the server. Use your machine for this program.",
								)
							: t(
									"你没有在服务器上运行 Agent 的权限，请添加自己的机器。",
									"You can’t run agents on the server. Add your own machine.",
								)}
					</p>
					<button
						type="button"
						className="button button-small"
						onClick={onOpenMachines}
					>
						<LaptopIcon />
						{t("打开我的机器", "Open My machines")}
					</button>
				</div>
			);
		default: {
			const _exhaustive: never = machines;
			return _exhaustive;
		}
	}
};

function focusNameOnOpen(input: HTMLInputElement | null) {
	if (input) input.autofocus = true;
}

export const AddAgentDialog = ({
	members,
	deliveryId,
	canUseServer,
	onOpenMachines,
	onClose,
}: {
	members: readonly Member[];
	deliveryId: DeliveryId;
	canUseServer: boolean;
	onOpenMachines: () => void;
	onClose: () => void;
}) => {
	const id = useId();
	const handleInput = useRef<HTMLInputElement>(null);
	const settings = useRef<HTMLDetailsElement>(null);
	const { machines } = useMachines();
	const [runner, setRunner] = useState<RunnerKind>("claude-code");
	const [name, setName] = useState(defaultNames["claude-code"]);
	const [nameEdited, setNameEdited] = useState(false);
	const [typedHandle, setTypedHandle] = useState<string | null>(null);
	const [pickedModel, setPickedModel] = useState<AgentModel | null>(null);
	const [thinking, setThinking] = useState<Thinking>(() =>
		initialThinking("claude-code", defaultModel["claude-code"]),
	);
	const [thinkingOpen, setThinkingOpen] = useState<string | null>(null);
	const [missingEffort, setMissingEffort] = useState<Effort | null>(null);
	const [picked, setPicked] = useState<HostKey | null>(null);
	const [selectedMount, setSelectedMount] = useState<MountName | null>(null);
	const [syncMode, setSyncMode] = useState<SyncMode>("auto");
	const [consentedTo, setConsentedTo] = useState<MachineId | null>(null);
	const [pending, setPending] = useState(false);
	const [failure, setError] = useState<{
		handle: string;
		error: ClientError;
	} | null>(null);
	const [permissions, setPermissions] = useState<PermissionGate>({
		runner: "claude-code",
		highRisk: false,
		permissions: defaultClaudePermissions,
	});
	const [confirmed, setConfirmed] = useState<PermissionGate | null>(null);
	const needsConfirmation = permissions.highRisk && confirmed !== permissions;
	const risk = riskSummary(permissions);
	function reviewRisk() {
		const section = settings.current;
		if (!section) return;
		section.open = true;
		const warning = section.querySelector<HTMLElement>(".perm-risk");
		warning?.focus({ preventScroll: true });
		warning?.scrollIntoView({ block: "start" });
	}
	const onPermissions = useCallback((gate: PermissionGate) => {
		setPermissions((current) =>
			JSON.stringify(current) === JSON.stringify(gate) ? current : gate,
		);
	}, []);

	const myMachines = machines.kind === "ready" ? machines.machines : [];
	const serverAllowed = canUseServer && runner === "claude-code";
	const host = chooseHost({
		picked,
		canUseServer: serverAllowed,
		machines: myMachines,
	});
	const chosenKey = host === null ? null : hostKey(host);
	const [trackedHost, setTrackedHost] = useState<HostKey | null>(chosenKey);
	if (chosenKey !== trackedHost) {
		setTrackedHost(chosenKey);
		setConfirmed(null);
		setSelectedMount(null);
	}
	const backing =
		host === null ? null : resolveWorkspaceBacking(host, selectedMount);
	const placement = host === null ? null : placementOf(host, consentedTo);
	const admission =
		host?.kind === "machine"
			? admissionOf(
					machineLabel(host.machine, myMachines),
					runner,
					host.machine.online ? "online" : "offline",
					host.machine.programs[runner],
				)
			: null;
	const models = modelsFor(
		runner,
		admission?.kind === "ready" ? admission.models : undefined,
	);
	const preferred = models[0] ?? defaultModel[runner];
	const model = pickedModel ?? preferred;
	if (pickedModel !== null && !models.includes(pickedModel)) {
		setPickedModel(null);
		setConsentedTo(null);
		setThinking(initialThinking(runner, preferred));
		setThinkingOpen(null);
		setMissingEffort(null);
	}
	const programHint =
		admission !== null && admission.kind !== "ready"
			? blockedText({ ...admission, state: admission.kind })
			: null;
	const handle = agentHandle(name, typedHandle, members);
	const handleMalformed = !Handle.safeParse(handle).success;
	const error = failure?.error ?? null;
	const handleTaken = error !== null && isApiError(error, "handle_taken");
	const handleProblem =
		handleTaken && failure?.handle === handle
			? t(
					`@${handle} 已经被这个交付的成员占用了，换一个提及名。`,
					`@${handle} is taken in this delivery. Choose another handle.`,
				)
			: !handle.trim()
				? t("请填写提及名。", "Enter a handle.")
				: handleMalformed
					? t(
							"提及名以小写字母或数字开头，只能包含小写字母、数字、- 和 _，最多 32 个字符。",
							"Start with a lowercase letter or digit. Use up to 32 lowercase letters, digits, hyphens or underscores.",
						)
					: null;

	const requestBody = () => {
		if (
			placement === null ||
			backing === null ||
			needsConfirmation ||
			permissions.permissions === null ||
			permissions.runner !== runner
		) {
			return null;
		}
		const displayName = name;
		const workspace = { backing, syncMode };
		const acceptsRisk = permissions.highRisk
			? ({ acceptsRisk: true } as const)
			: {};
		if (runner === "claude-code" && permissions.runner === "claude-code") {
			const chosen = ClaudeModel.safeParse(model);
			return chosen.success
				? {
						handle,
						displayName,
						runner,
						model: chosen.data,
						host: placement,
						workspace,
						permissions: permissions.permissions,
						...(thinking.runner === "claude-code" ? { thinking } : {}),
						...acceptsRisk,
					}
				: null;
		}
		if (placement.kind !== "machine") return null;
		if (runner === "codex" && permissions.runner === "codex") {
			const chosen = CodexModel.safeParse(model);
			return chosen.success
				? {
						handle,
						displayName,
						runner,
						model: chosen.data,
						host: placement,
						workspace,
						permissions: permissions.permissions,
						...(thinking.runner === "codex" ? { thinking } : {}),
						...acceptsRisk,
					}
				: null;
		}
		if (runner === "cursor" && permissions.runner === "cursor") {
			const chosen = CursorModel.safeParse(model);
			return chosen.success
				? {
						handle,
						displayName,
						runner,
						model: chosen.data,
						host: placement,
						workspace,
						permissions: permissions.permissions,
						...acceptsRisk,
					}
				: null;
		}
		if (runner !== "antigravity" || permissions.runner !== "antigravity") {
			return null;
		}
		const chosen = AntigravityModel.safeParse(model);
		return chosen.success
			? {
					handle,
					displayName,
					runner,
					model: chosen.data,
					host: placement,
					workspace,
					permissions: permissions.permissions,
					...(thinking.runner === "antigravity" ? { thinking } : {}),
					...acceptsRisk,
				}
			: null;
	};

	const disabledReason = () => {
		if (host === null) {
			return machines.kind === "loading"
				? t("正在载入运行位置…", "Loading run locations…")
				: t("暂无可用的运行位置。", "No run locations available.");
		}
		if (programHint !== null) {
			return admission?.kind === "checking"
				? t("请等待程序检查完成。", "Wait for the program check.")
				: t("请检查所选机器上的程序。", "Check the program on this machine.");
		}
		if (permissions.runner !== runner) {
			return t("正在更新运行权限…", "Updating permissions…");
		}
		if (permissions.permissions === null) {
			return t("请检查运行权限设置。", "Check the run permissions.");
		}
		if (needsConfirmation) {
			return t(
				"请在「高级设置」中确认运行权限风险。",
				"Confirm risks in Advanced settings.",
			);
		}
		if (placement === null) {
			return t(
				"请先同意在所选机器上运行命令。",
				"Allow commands on this machine.",
			);
		}
		return null;
	};
	const deskTitle = t("Pupa 远程工作桌", "Pupa remote desk");
	const deskDetail = t(
		"独立工作区，与交付文件同步",
		"Isolated, synced with delivery files",
	);
	const reason = disabledReason();
	const blockedBy = !name.trim()
		? `${id}-name`
		: handleProblem
			? `${id}-handle`
			: reason
				? `${id}-reason`
				: undefined;

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const body = requestBody();
		if (pending || blockedBy || body === null) return;
		setPending(true);
		setError(null);
		const result = await api.addAgent(deliveryId, body);
		setPending(false);
		if (result.ok) onClose();
		else {
			setError({ handle, error: result.error });
			if (
				isApiError(result.error, "handle_taken") &&
				handleInput.current?.value === handle
			) {
				handleInput.current.focus();
			}
		}
	};

	return (
		<Dialog title={t("添加 Agent", "Add agent")} onClose={onClose}>
			<form className="form add-agent-form" onSubmit={submit}>
				<div className="add-agent-scroll">
					<div className="field-row">
						<div className="field">
							<label htmlFor={`${id}-name-input`} className="field-label">
								{t("名称", "Name")}
							</label>
							<input
								ref={focusNameOnOpen}
								id={`${id}-name-input`}
								className="input"
								value={name}
								onFocus={(event) =>
									event.currentTarget
										.closest(".field")
										?.scrollIntoView({ block: "start" })
								}
								aria-invalid={!name.trim()}
								aria-describedby={!name.trim() ? `${id}-name` : undefined}
								maxLength={60}
								required
								onChange={(event) => {
									setName(event.target.value);
									setNameEdited(true);
									if (typedHandle === null) setError(null);
								}}
							/>
							{!name.trim() && (
								<p className="field-error" role="alert" id={`${id}-name`}>
									{t("请填写名称。", "Enter a name.")}
								</p>
							)}
						</div>
						<div className="field">
							<label className="field-label" htmlFor={`${id}-handle-input`}>
								{t("提及名", "Handle")}
							</label>
							<span className="input-affix">
								<span className="input-prefix" aria-hidden="true">
									@
								</span>
								<input
									className="input input-mono"
									id={`${id}-handle-input`}
									ref={handleInput}
									value={handle}
									onFocus={(event) =>
										event.currentTarget
											.closest(".field")
											?.scrollIntoView({ block: "nearest" })
									}
									maxLength={32}
									required
									spellCheck={false}
									autoCapitalize="off"
									autoComplete="off"
									aria-invalid={handleProblem !== null}
									aria-describedby={handleProblem ? `${id}-handle` : undefined}
									onChange={(event) => {
										setTypedHandle(event.target.value.toLowerCase());
										setError(null);
									}}
								/>
							</span>
							{handleProblem && (
								<p id={`${id}-handle`} className="field-error" role="alert">
									{handleProblem}
								</p>
							)}
						</div>
					</div>
					<fieldset className="field choices agent-runners">
						<legend className="field-label">{t("程序", "Program")}</legend>
						{runnerOrder.map((option) => (
							<Choice
								key={option}
								name={`${id}-runner`}
								checked={runner === option}
								onChoose={() => {
									setRunner(option);
									setPickedModel(null);
									setThinking(initialThinking(option, defaultModel[option]));
									setThinkingOpen(null);
									setMissingEffort(null);
									if (!nameEdited) {
										setName(defaultNames[option]);
										if (typedHandle === null) setError(null);
									}
									if (option !== "claude-code" && picked === "server") {
										setPicked(null);
									}
								}}
								title={runnerLabels[option]}
							/>
						))}
					</fieldset>
					<label className="field">
						<span className="field-label">{t("模型", "Model")}</span>
						<select
							className="input"
							value={model}
							onChange={(event) => {
								const chosen = models.find(
									(option) => option === event.target.value,
								);
								if (chosen === undefined) return;
								const next = retargetThinking(thinking, model, chosen);
								setError(null);
								setPickedModel(chosen);
								setThinking(next.thinking);
								setMissingEffort(
									next.notice === null ? null : shownEffort(model, thinking),
								);
							}}
						>
							{models.map((option) => (
								<option key={option} value={option}>
									{modelLabel(runner, option)}
									{option === preferred && t("（默认）", " (default)")}
								</option>
							))}
						</select>
					</label>
					<fieldset className="field choices">
						<legend className="field-label">{t("运行位置", "Run on")}</legend>
						{serverAllowed && (
							<Choice
								name={`${id}-host`}
								checked={chosenKey === "server"}
								onChoose={() => {
									setPicked("server");
									setSelectedMount(null);
								}}
								icon={<ServerIcon />}
								title={t("服务器", "Server")}
							/>
						)}
						{myMachines.map((machine) => (
							<Choice
								key={machine.id}
								name={`${id}-host`}
								checked={chosenKey === machine.id}
								onChoose={() => {
									setPicked(machine.id);
									setSelectedMount(null);
								}}
								icon={<LaptopIcon />}
								title={machineLabel(machine, myMachines)}
								detail={
									<>
										<Presence online={machine.online} />
										{machine.online && (
											<ProgramMarks status={machine.programs[runner]} />
										)}
									</>
								}
							/>
						))}
						{host === null ? (
							<NoPlacement
								canUseServer={canUseServer}
								machines={machines}
								onOpenMachines={onOpenMachines}
							/>
						) : (
							<button
								type="button"
								className="link-button"
								onClick={onOpenMachines}
							>
								{t("管理我的机器", "Manage my machines")}
							</button>
						)}
					</fieldset>
					<details className="agent-settings" ref={settings}>
						<summary className="field-label">
							{t("高级设置", "Advanced settings")}
							{backing && (
								<span className="settings-current">
									{backing.kind === "host-mount"
										? t(
												`本机 · ${backing.mountName}`,
												`Local · ${backing.mountName}`,
											)
										: t("远程工作桌", "Remote desk")}
									{" · "}
									{syncMode === "auto"
										? t("自动同步", "Auto sync")
										: t("手动同步", "Manual sync")}
								</span>
							)}
							{permissions.highRisk ? (
								<Tag tone="danger" />
							) : (
								permissions.permissions === null && (
									<Tag
										label={t("请检查权限", "Check permissions")}
										tone="unavailable"
									/>
								)
							)}
						</summary>
						<div className="form">
							<ThinkingControls
								model={model}
								thinking={thinking}
								notice={missingEffort}
								open={thinkingOpen}
								onOpen={setThinkingOpen}
								onChange={(next) => {
									setPickedModel(model);
									setThinking(next);
									setMissingEffort(null);
								}}
							/>
							<AddAgentPermissions
								runner={runner}
								onServer={host?.kind === "server"}
								confirmed={confirmed === permissions}
								onConfirm={(checked) =>
									setConfirmed(checked ? permissions : null)
								}
								onChange={onPermissions}
							/>
							{host !== null && backing !== null && (
								<fieldset className="field choices">
									<legend className="field-label">
										{t("工作区与同步", "Workspace and sync")}
									</legend>
									{host.kind === "server" ? (
										<div className="workspace-fixed">
											<span className="choice-icon" aria-hidden="true">
												<LayersIcon />
											</span>
											<span className="choice-text">
												<span className="choice-title">{deskTitle}</span>
												<span className="choice-detail">{deskDetail}</span>
											</span>
										</div>
									) : (
										<>
											<Choice
												name={`${id}-backing`}
												checked={backing.kind === "remote-desk"}
												onChoose={() => setSelectedMount(null)}
												icon={<LayersIcon />}
												title={deskTitle}
												detail={deskDetail}
											/>
											{host.machine.mounts.map((mount) => (
												<Choice
													key={mount.name}
													name={`${id}-backing`}
													checked={
														backing.kind === "host-mount" &&
														backing.mountName === mount.name
													}
													onChoose={() => setSelectedMount(mount.name)}
													icon={<FolderIcon />}
													title={mount.label}
													detail={
														<span>
															{t("本机挂载目录 · ", "Local mount · ")}
															<code>{mount.name}</code>
														</span>
													}
												/>
											))}
											{host.machine.mounts.length === 0 && (
												<p className="field-hint">
													{locale() === "zh-CN" ? (
														<>
															授权本机目录时，启动命令需加{" "}
															<code>--mount 名称=目录</code>。
														</>
													) : (
														<>
															To share a folder, start with{" "}
															<code>--mount name=path</code>.
														</>
													)}
												</p>
											)}
										</>
									)}
									<div
										className="sync-mode-group"
										role="radiogroup"
										aria-label={t("同步方式", "Sync mode")}
									>
										<Choice
											name={`${id}-sync-mode`}
											checked={syncMode === "auto"}
											onChoose={() => setSyncMode("auto")}
											title={t("自动同步", "Auto sync")}
											detail={t("每轮运行时同步", "Sync on every run")}
										/>
										<Choice
											name={`${id}-sync-mode`}
											checked={syncMode === "manual"}
											onChoose={() => setSyncMode("manual")}
											title={t("手动同步", "Manual sync")}
											detail={t(
												"由成员或 Agent 触发",
												"Started by a member or agent",
											)}
										/>
									</div>
								</fieldset>
							)}
						</div>
					</details>
					{risk && (
						<div className="settings-risk">
							<span>
								{t(
									`${risk}，对当前及后续成员生效`,
									`${risk} for all current and future members`,
								)}
							</span>
							<button
								type="button"
								className="link-button"
								onClick={reviewRisk}
							>
								{t("核对权限", "Review permissions")}
							</button>
						</div>
					)}
					{programHint !== null && (
						<p
							className={
								admission?.kind === "checking" ? "field-hint" : "field-error"
							}
							role="status"
						>
							{programHint}
						</p>
					)}
					{host?.kind === "machine" && (
						<MachineConsent
							label={machineLabel(host.machine, myMachines)}
							quota={quotaLabels[runner]}
							consented={consentedTo === host.machine.id}
							onConsent={(consented) =>
								setConsentedTo(consented ? host.machine.id : null)
							}
						/>
					)}
				</div>
				{error !== null && !handleTaken && (
					<p className="form-error" role="alert">
						{addErrorText(error)}
					</p>
				)}
				{reason !== null && !pending && (
					<p
						className={
							host === null || programHint !== null || placement === null
								? "sr-only"
								: "form-status"
						}
						id={`${id}-reason`}
						role="status"
					>
						{reason}
					</p>
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						{t("取消", "Cancel")}
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={pending || blockedBy !== undefined}
						aria-describedby={pending ? undefined : blockedBy}
					>
						{pending ? t("正在添加…", "Adding…") : t("添加 Agent", "Add agent")}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
