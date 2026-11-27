import {
	type FormEvent,
	type ReactNode,
	useCallback,
	useId,
	useState,
} from "react";
import type { AgentPlacement, Machine } from "../shared/api.ts";
import {
	type AgentModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	defaultModel,
	Handle,
	handleFromName,
	modelsFor,
	type RunnerKind,
	runnerOrder,
} from "../shared/events.ts";
import type { DeliveryId, MachineId } from "../shared/ids.ts";
import { defaultClaudePermissions } from "../shared/permissions.ts";
import { admissionOf } from "../shared/programs.ts";
import {
	AddAgentPermissions,
	type PermissionGate,
} from "./AddAgentPermissions.tsx";
import { api, type ClientError, errorText, isApiError } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { LaptopIcon, ServerIcon, TerminalIcon } from "./icons.tsx";
import {
	defaultNames,
	modelLabels,
	programFacts,
	programStateLabel,
	quotaLabels,
	runnerLabels,
} from "./labels.ts";
import { Presence } from "./MachinesDialog.tsx";
import { type MachinesState, useMachines } from "./machines.ts";

const runnerIcon = {
	"claude-code": <TerminalIcon />,
	codex: <TerminalIcon />,
	cursor: <TerminalIcon />,
} satisfies Record<RunnerKind, ReactNode>;

const runnerDetail = {
	"claude-code": "用这台电脑上登录的 Claude Code。服务器和你的机器都可以。",
	codex: "用这台电脑上登录的 Codex CLI。只能放在你的机器上。",
	cursor: "用这台电脑上登录的 Cursor CLI。只能放在你的机器上。",
} satisfies Record<RunnerKind, string>;

type HostKey = "server" | MachineId;

type Host = { kind: "server" } | { kind: "machine"; machine: Machine };

const hostKey = (host: Host): HostKey => {
	switch (host.kind) {
		case "server":
			return "server";
		case "machine":
			return host.machine.id;
		default: {
			const _exhaustive: never = host;
			return _exhaustive;
		}
	}
};

const readyMachines = (state: MachinesState): readonly Machine[] =>
	state.kind === "ready" ? state.machines : [];

const chooseHost = ({
	picked,
	canUseServer,
	machines,
}: {
	picked: HostKey | null;
	canUseServer: boolean;
	machines: readonly Machine[];
}): Host | null => {
	if (picked === "server" && canUseServer) return { kind: "server" };
	const pickedMachine = machines.find((machine) => machine.id === picked);
	if (pickedMachine !== undefined) {
		return { kind: "machine", machine: pickedMachine };
	}
	if (canUseServer) return { kind: "server" };
	const fallback = machines.find((machine) => machine.online) ?? machines[0];
	return fallback === undefined ? null : { kind: "machine", machine: fallback };
};

const placementOf = (
	host: Host,
	consentedTo: MachineId | null,
): AgentPlacement | null => {
	switch (host.kind) {
		case "server":
			return { kind: "server" };
		case "machine":
			return consentedTo === host.machine.id
				? {
						kind: "machine",
						machineId: host.machine.id,
						acceptsRoomCommands: true,
					}
				: null;
		default: {
			const _exhaustive: never = host;
			return _exhaustive;
		}
	}
};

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
	detail: ReactNode;
}) => {
	const id = useId();
	return (
		<label className="choice">
			<input
				type="radio"
				name={name}
				checked={checked}
				aria-labelledby={`${id}-title`}
				aria-describedby={`${id}-detail`}
				onChange={onChoose}
			/>
			<span className="choice-icon" aria-hidden="true">
				{icon}
			</span>
			<span className="choice-text">
				<span id={`${id}-title`} className="choice-title">
					{title}
				</span>
				<span id={`${id}-detail`} className="choice-detail">
					{detail}
				</span>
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
					<p>
						你还没有可以运行 Agent 的机器。只有管理员能把 Agent
						放在服务器上，其他人要先在「我的机器」里添加自己的电脑。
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
	const { machines } = useMachines();
	const [runner, setRunner] = useState<RunnerKind>("claude-code");
	const [name, setName] = useState(defaultNames["claude-code"]);
	const [nameEdited, setNameEdited] = useState(false);
	const [typedHandle, setTypedHandle] = useState<string | null>(null);
	const [model, setModel] = useState<AgentModel>(defaultModel["claude-code"]);
	const [picked, setPicked] = useState<HostKey | null>(null);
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
	const placement = host === null ? null : placementOf(host, consentedTo);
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
		admission !== null && admission.kind !== "ready" ? admission.hint : null;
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
			permissions.blocked ||
			permissions.permissions === null ||
			permissions.runner !== runner
		) {
			return null;
		}
		const displayName = name;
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
						permissions: permissions.permissions,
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
						permissions: permissions.permissions,
						...acceptsRisk,
					}
				: null;
		}
		if (runner !== "cursor" || permissions.runner !== "cursor") return null;
		const chosen = CursorModel.safeParse(model);
		return chosen.success
			? {
					handle,
					displayName,
					runner,
					model: chosen.data,
					host: placement,
					permissions: permissions.permissions,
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
			<form className="form" onSubmit={submit}>
				<p className="dialog-lead">
					Agent 会自己运行命令。选 Claude Code、Codex 或
					Cursor，再选模型和它在哪台电脑上工作。它在工作目录里改文件；需要人工批准的操作会被拒绝。
				</p>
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
					{handleProblem ??
						`在消息里写 @${handle || "提及名"} 就能把工作交给它。`}
				</p>
				<fieldset className="field choices">
					<legend className="field-label">程序</legend>
					{runnerOrder.map((option) => (
						<Choice
							key={option}
							name={`${id}-runner`}
							checked={runner === option}
							onChoose={() => {
								setRunner(option);
								setModel(defaultModel[option]);
								if (!nameEdited) setName(defaultNames[option]);
								if (option !== "claude-code" && picked === "server") {
									setPicked(null);
								}
							}}
							icon={runnerIcon[option]}
							title={runnerLabels[option]}
							detail={runnerDetail[option]}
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
							if (chosen !== undefined) setModel(chosen);
						}}
					>
						{modelsFor(runner).map((option) => (
							<option key={option} value={option}>
								{option === defaultModel[runner]
									? `${modelLabels[option]}（默认）`
									: modelLabels[option]}
							</option>
						))}
					</select>
				</label>
				<fieldset className="field choices">
					<legend className="field-label">运行位置</legend>
					{serverAllowed && (
						<Choice
							name={`${id}-host`}
							checked={chosenKey === "server"}
							onChoose={() => setPicked("server")}
							icon={<ServerIcon />}
							title="服务器"
							detail="用服务器上的 Claude Code，在这个交付的工作目录里工作。"
						/>
					)}
					{canUseServer && !serverAllowed && (
						<p className="field-hint">
							Codex 和 Cursor 只能放在你自己的机器上，不能放在服务器上。
						</p>
					)}
					{myMachines.map((machine) => (
						<Choice
							key={machine.id}
							name={`${id}-host`}
							checked={chosenKey === machine.id}
							onChoose={() => setPicked(machine.id)}
							icon={<LaptopIcon />}
							title={machine.name}
							detail={
								<>
									<Presence online={machine.online} />
									<span>{programStateLabel(machine.programs[runner])}</span>
									{programFacts(machine.programs[runner]) !== null && (
										<span>{programFacts(machine.programs[runner])}</span>
									)}
									<span>你的机器，在这个交付的工作目录里工作</span>
								</>
							}
						/>
					))}
					{host === null ? (
						<NoPlacement machines={machines} onOpenMachines={onOpenMachines} />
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
						machine={host.machine}
						quota={quotaLabels[runner]}
						consented={consentedTo === host.machine.id}
						onConsent={(consented) =>
							setConsentedTo(consented ? host.machine.id : null)
						}
					/>
				)}
				<AddAgentPermissions runner={runner} onChange={onPermissions} />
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
