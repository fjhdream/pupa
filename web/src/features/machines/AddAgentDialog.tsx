import {
	type AgentModel,
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	defaultModel,
	Handle,
	handleFromName,
	modelsFor,
	type RunnerKind,
	runnerOrder,
} from "@pupa/contract/events.ts";
import type { DeliveryId, MachineId } from "@pupa/contract/ids.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import { admissionOf } from "@pupa/contract/programs.ts";
import {
	initialThinking,
	retargetThinking,
	type Thinking,
} from "@pupa/contract/thinking.ts";
import type { Machine } from "@pupa/contract/web-api.ts";
import type { MountName, SyncMode } from "@pupa/contract/workspaces.ts";
import {
	type FormEvent,
	type ReactNode,
	useCallback,
	useId,
	useState,
} from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import {
	FolderIcon,
	LaptopIcon,
	LayersIcon,
	ServerIcon,
	TerminalIcon,
} from "../../icons.tsx";
import {
	blockedText,
	defaultNames,
	modelLabel,
	quotaLabels,
	runnerLabels,
} from "../../labels.ts";
import { useOffers } from "../../mode.ts";
import { ThinkingControls } from "../../ThinkingControls.tsx";
import {
	AddAgentPermissions,
	type PermissionGate,
} from "./AddAgentPermissions.tsx";
import {
	chooseHost,
	type HostKey,
	hostKey,
	placementOf,
	resolveWorkspaceBacking,
} from "./agent-host.ts";
import { Presence, ProgramMarks } from "./MachinesDialog.tsx";
import { type MachinesState, useMachines } from "./machines.ts";

const runnerIcon = {
	"claude-code": <TerminalIcon />,
	codex: <TerminalIcon />,
	cursor: <TerminalIcon />,
	antigravity: <TerminalIcon />,
} satisfies Record<RunnerKind, ReactNode>;

const runnerDetail = {
	"claude-code": "服务器或你的机器都可以",
	codex: "只能放在你的机器上",
	cursor: "只能放在你的机器上",
	antigravity: "只能放在你的机器上",
} satisfies Record<RunnerKind, string>;

const readyMachines = (state: MachinesState): readonly Machine[] =>
	state.kind === "ready" ? state.machines : [];

const addErrorText = (error: ClientError) =>
	isApiError(error, "forbidden")
		? "不能把 Agent 放在这里：只有管理员能用服务器，其他人只能用自己的机器。"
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
	icon: ReactNode;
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
			<span className="choice-icon" aria-hidden="true">
				{icon}
			</span>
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
	machine,
	quota,
	consented,
	onConsent,
}: {
	machine: Machine;
	quota: string;
	consented: boolean;
	onConsent: (consented: boolean) => void;
}) => (
	<div className="consent">
		<p>
			放在「{machine.name}」上后，这个 Agent
			归整个交付使用。交付里的每个人，包括以后加入的人，都能 @
			它在这台电脑上运行命令，花的是你的 {quota} 额度。
		</p>
		<label className="consent-check">
			<input
				type="checkbox"
				checked={consented}
				onChange={(event) => onConsent(event.target.checked)}
			/>
			<span>我同意交付里的所有人让它在「{machine.name}」上运行命令</span>
		</label>
	</div>
);

const NoPlacement = ({
	machines,
	onOpenMachines,
}: {
	machines: MachinesState;
	onOpenMachines: () => void;
}) => {
	const offers = useOffers();
	switch (machines.kind) {
		case "loading":
			return <p className="field-hint">正在载入你的机器…</p>;
		case "failed":
			return (
				<p className="field-error" role="alert">
					没能载入你的机器：{errorText(machines.error)}
				</p>
			);
		case "ready":
			return (
				<div className="choice-empty">
					<p className="hint-inline">
						<LaptopIcon />
						<span>
							{offers.otherComputers
								? "你还没有可以运行 Agent 的机器。只有管理员能把 Agent 放在服务器上，其他人要先在「我的机器」里添加自己的电脑。"
								: "这台电脑还没有连上，连上后才能添加 Agent。"}
						</span>
					</p>
					<button
						type="button"
						className="button button-small"
						onClick={onOpenMachines}
					>
						<LaptopIcon />
						打开我的机器
					</button>
				</div>
			);
		default: {
			const _exhaustive: never = machines;
			return _exhaustive;
		}
	}
};

export const AddAgentDialog = ({
	deliveryId,
	canUseServer,
	onOpenMachines,
	onClose,
}: {
	deliveryId: DeliveryId;
	canUseServer: boolean;
	onOpenMachines: () => void;
	onClose: () => void;
}) => {
	const id = useId();
	const offers = useOffers();
	const { machines } = useMachines();
	const [runner, setRunner] = useState<RunnerKind>("claude-code");
	const [name, setName] = useState(defaultNames["claude-code"]);
	const [nameEdited, setNameEdited] = useState(false);
	const [typedHandle, setTypedHandle] = useState<string | null>(null);
	const [model, setModel] = useState<AgentModel>(defaultModel["claude-code"]);
	const [thinking, setThinking] = useState<Thinking>(() =>
		initialThinking("claude-code", defaultModel["claude-code"]),
	);
	const [thinkingOpen, setThinkingOpen] = useState<string | null>(null);
	const [thinkingNotice, setThinkingNotice] = useState<string | null>(null);
	const [picked, setPicked] = useState<HostKey | null>(null);
	const [selectedMount, setSelectedMount] = useState<MountName | null>(null);
	const [syncMode, setSyncMode] = useState<SyncMode>("auto");
	const [consentedTo, setConsentedTo] = useState<MachineId | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const [permissions, setPermissions] = useState<PermissionGate>({
		runner: "claude-code",
		blocked: false,
		acceptsRisk: false,
		permissions: defaultClaudePermissions,
	});
	const onPermissions = useCallback((gate: PermissionGate) => {
		setPermissions((current) =>
			JSON.stringify(current) === JSON.stringify(gate) ? current : gate,
		);
	}, []);

	const myMachines = readyMachines(machines);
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
		setSelectedMount(null);
	}
	const backing =
		host === null ? null : resolveWorkspaceBacking(host, selectedMount);
	const placement =
		host === null ? null : placementOf(host, offers, consentedTo);
	const admission =
		host?.kind === "machine"
			? admissionOf(
					host.machine.name,
					runner,
					host.machine.online ? "online" : "offline",
					host.machine.programs[runner],
				)
			: null;
	const programHint =
		admission !== null && admission.kind !== "ready"
			? blockedText({ ...admission, state: admission.kind })
			: null;
	const handle = typedHandle ?? handleFromName(name) ?? "";
	const handleMalformed = handle !== "" && !Handle.safeParse(handle).success;
	const handleTaken = error !== null && isApiError(error, "handle_taken");
	const handleProblem = handleTaken
		? `@${handle} 已经被这个交付的成员占用了，换一个提及名。`
		: handleMalformed
			? "提及名以小写字母或数字开头，只能包含小写字母、数字、- 和 _，最多 32 个字符。"
			: null;

	const requestBody = () => {
		if (
			placement === null ||
			backing === null ||
			permissions.blocked ||
			permissions.permissions === null ||
			permissions.runner !== runner
		) {
			return null;
		}
		const displayName = name;
		const workspace = { backing, syncMode };
		const acceptsRisk = permissions.acceptsRisk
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

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const body = requestBody();
		if (body === null) return;
		setPending(true);
		setError(null);
		const result = await api.addAgent(deliveryId, body);
		setPending(false);
		if (result.ok) onClose();
		else setError(result.error);
	};

	return (
		<Dialog title="添加 Agent" onClose={onClose}>
			<form className="form add-agent-form" onSubmit={submit}>
				<div className="add-agent-scroll">
					<div className="field-row">
						<label className="field">
							<span className="field-label">名称</span>
							<input
								className="input"
								value={name}
								maxLength={60}
								required
								onChange={(event) => {
									setName(event.target.value);
									setNameEdited(true);
								}}
							/>
						</label>
						<label className="field">
							<span className="field-label">提及名</span>
							<span className="input-affix">
								<span className="input-prefix" aria-hidden="true">
									@
								</span>
								<input
									className="input input-mono"
									value={handle}
									maxLength={32}
									required
									spellCheck={false}
									autoCapitalize="off"
									autoComplete="off"
									aria-invalid={handleProblem !== null}
									aria-describedby={`${id}-handle`}
									onChange={(event) => {
										setTypedHandle(event.target.value.toLowerCase());
										setError(null);
									}}
								/>
							</span>
						</label>
					</div>
					<p
						id={`${id}-handle`}
						className={handleProblem === null ? "field-hint" : "field-error"}
					>
						{handleProblem ?? `消息里写 @${handle || "提及名"} 即可交办`}
					</p>
					<fieldset className="field choices">
						<legend className="field-label">程序</legend>
						{runnerOrder.map((option) => (
							<Choice
								key={option}
								name={`${id}-runner`}
								checked={runner === option}
								onChoose={() => {
									const nextModel = defaultModel[option];
									setRunner(option);
									setModel(nextModel);
									setThinking(initialThinking(option, nextModel));
									setThinkingOpen(null);
									setThinkingNotice(null);
									if (!nameEdited) setName(defaultNames[option]);
									if (option !== "claude-code" && picked === "server") {
										setPicked(null);
									}
								}}
								icon={runnerIcon[option]}
								title={runnerLabels[option]}
								detail={offers.serverAgents ? runnerDetail[option] : undefined}
							/>
						))}
					</fieldset>
					<label className="field">
						<span className="field-label">模型</span>
						<select
							className="input"
							value={model}
							onChange={(event) => {
								const chosen = modelsFor(runner).find(
									(option) => option === event.target.value,
								);
								if (chosen === undefined) return;
								const next = retargetThinking(thinking, model, chosen);
								setModel(chosen);
								setThinking(next.thinking);
								setThinkingNotice(next.notice);
							}}
						>
							{modelsFor(runner).map((option) => (
								<option key={option} value={option}>
									{option === defaultModel[runner]
										? `${modelLabel(runner, option)}（默认）`
										: modelLabel(runner, option)}
								</option>
							))}
						</select>
					</label>
					<ThinkingControls
						model={model}
						thinking={thinking}
						notice={thinkingNotice}
						open={thinkingOpen}
						onOpen={setThinkingOpen}
						onChange={(next) => {
							setThinking(next);
							setThinkingNotice(null);
						}}
					/>
					<fieldset className="field choices">
						<legend className="field-label">运行位置</legend>
						{serverAllowed && (
							<Choice
								name={`${id}-host`}
								checked={chosenKey === "server"}
								onChoose={() => {
									setPicked("server");
									setSelectedMount(null);
								}}
								icon={<ServerIcon />}
								title="服务器"
								detail="使用 Pupa 远程工作桌，文件与房间产物隔离存放"
							/>
						)}
						{canUseServer && !serverAllowed && (
							<p className="field-hint">
								Codex、Grok CLI 和 Antigravity CLI
								只能放在你自己的机器上，不能放在服务器上。
							</p>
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
								title={machine.name}
								detail={
									<>
										<Presence online={machine.online} />
										<ProgramMarks status={machine.programs[runner]} />
										<span>
											在你的机器上运行，可使用 Pupa 远程工作桌或授权的本机目录
										</span>
									</>
								}
							/>
						))}
						{host === null ? (
							<NoPlacement
								machines={machines}
								onOpenMachines={onOpenMachines}
							/>
						) : (
							<button
								type="button"
								className="link-button"
								onClick={onOpenMachines}
							>
								管理我的机器
							</button>
						)}
					</fieldset>
					<AddAgentPermissions
						runner={runner}
						onServer={host?.kind === "server"}
						onChange={onPermissions}
					/>
					{host !== null && backing !== null && (
						<fieldset className="field choices">
							<legend className="field-label">工作区与同步</legend>
							{host.kind === "server" ? (
								<div className="workspace-fixed">
									<span className="choice-icon" aria-hidden="true">
										<LayersIcon />
									</span>
									<span className="choice-text">
										<span className="choice-title">Pupa 远程工作桌</span>
										<span className="choice-detail">
											服务器上的 Agent
											固定使用隔离的远程工作桌，并与房间产物同步
										</span>
									</span>
								</div>
							) : (
								<>
									<Choice
										name={`${id}-backing`}
										checked={backing.kind === "remote-desk"}
										onChoose={() => setSelectedMount(null)}
										icon={<LayersIcon />}
										title="Pupa 远程工作桌"
										detail="默认隔离工作区，与 Pupa 远程工作桌及房间产物同步，可自主控制同步时机"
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
													本机挂载目录 · <code>{mount.name}</code>
												</span>
											}
										/>
									))}
									{host.machine.mounts.length === 0 && (
										<p className="field-hint">
											这台机器尚未声明本机挂载目录。如需授权本机目录，请在启动机器时添加{" "}
											<code>--mount 名称=目录</code>。
										</p>
									)}
								</>
							)}
							<div
								className="sync-mode-group"
								role="radiogroup"
								aria-label="同步方式"
							>
								<label className="sync-mode-option">
									<input
										type="radio"
										name={`${id}-sync-mode`}
										checked={syncMode === "auto"}
										onChange={() => setSyncMode("auto")}
									/>
									<span className="sync-mode-text">
										<span className="sync-mode-title">自动同步</span>
										<span className="sync-mode-detail">
											每轮自动同步工作桌与产物
										</span>
									</span>
								</label>
								<label className="sync-mode-option">
									<input
										type="radio"
										name={`${id}-sync-mode`}
										checked={syncMode === "manual"}
										onChange={() => setSyncMode("manual")}
									/>
									<span className="sync-mode-text">
										<span className="sync-mode-title">手动按需同步</span>
										<span className="sync-mode-detail">
											手动按需同步，或由 Agent 自主触发
										</span>
									</span>
								</label>
							</div>
						</fieldset>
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
					{offers.otherPeople && host?.kind === "machine" && (
						<MachineConsent
							machine={host.machine}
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
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						取消
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={
							name.trim() === "" ||
							handle === "" ||
							handleMalformed ||
							placement === null ||
							programHint !== null ||
							permissions.blocked ||
							permissions.runner !== runner ||
							pending
						}
					>
						{pending ? "正在添加…" : "添加 Agent"}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
