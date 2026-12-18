import { runnerOrder } from "@pupa/contract/events.ts";
import type { MachineId } from "@pupa/contract/ids.ts";
import type {
	CreatedMachine,
	Machine,
	ProgramStatus,
} from "@pupa/contract/web-api.ts";
import { type FormEvent, useId, useState } from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyBlock, CopyField } from "../../CopyField.tsx";
import { Dialog } from "../../Dialog.tsx";
import { listDate } from "../../format.ts";
import { locale, t } from "../../i18n.ts";
import {
	AlertIcon,
	CheckIcon,
	DotIcon,
	DownloadIcon,
	FolderIcon,
	InfoIcon,
	LaptopIcon,
	Spinner,
	UserCheckIcon,
} from "../../icons.tsx";
import {
	onlineLabel,
	type ProgramFact,
	programFactMarks,
	programProblemText,
	programStateLabel,
	programStateShort,
	runnerLabels,
} from "../../labels.ts";
import { machineLabel } from "./agent-host.ts";
import { type MachinesState, useMachines } from "./machines.ts";

const machineCommand = (origin: string) =>
	t(
		`pnpm -C <Pupa 的代码目录> machine --server ${origin}`,
		`pnpm -C <path-to-Pupa> machine --server ${origin}`,
	);

export const Presence = ({ online }: { online: boolean }) => (
	<span className="presence" data-online={online}>
		<span className="presence-dot" aria-hidden="true" />
		{onlineLabel(online)}
	</span>
);

const ProgramStateIcon = ({ status }: { status: ProgramStatus }) => {
	switch (status.state) {
		case "ready":
			return <CheckIcon />;
		case "not-ready":
			return <AlertIcon />;
		case "checking":
			return <Spinner />;
		case "offline":
			return <DotIcon />;
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

const FactIcon = ({ kind }: { kind: ProgramFact["kind"] }) =>
	kind === "installed" ? <DownloadIcon /> : <UserCheckIcon />;

export const ProgramMarks = ({ status }: { status: ProgramStatus }) => {
	const facts = programFactMarks(status);
	return (
		<>
			<span className="program-state" title={programStateLabel(status)}>
				<ProgramStateIcon status={status} />
				<span aria-hidden="true">{programStateShort(status)}</span>
				<span className="sr-only">{programStateLabel(status)}</span>
			</span>
			{facts !== null && (
				<span className="fact-badges">
					{facts.map((fact) => (
						<span
							key={fact.kind}
							className="fact-badge"
							data-on={fact.on ? "true" : "false"}
						>
							<FactIcon kind={fact.kind} />
							<span>{fact.label}</span>
						</span>
					))}
				</span>
			)}
		</>
	);
};

const ProgramStatusList = ({ machine }: { machine: Machine }) =>
	machine.online ? (
		<ul
			className="machine-programs"
			aria-label={t("连接状态", "Connection status")}
		>
			{runnerOrder.map((runner) => {
				const status: ProgramStatus = machine.programs[runner];
				return (
					<li key={runner} className="program" data-state={status.state}>
						<span className="program-line">
							<span className="program-name">{runnerLabels[runner]}</span>
							<ProgramMarks status={status} />
						</span>
						{status.state === "not-ready" && (
							<span className="program-hint">
								{programProblemText(runner, status)}
							</span>
						)}
					</li>
				);
			})}
		</ul>
	) : (
		<p className="hint-inline machine-wait">
			<InfoIcon />
			<span aria-hidden="true">
				{t("连上后会检查程序", "Checks start on connection")}
			</span>
			<span className="sr-only">
				{t(
					"连上后会检查 Claude Code、Codex、Grok CLI 和 Antigravity CLI。",
					"Once connected, Pupa checks Claude Code, Codex, Grok CLI and Antigravity CLI.",
				)}
			</span>
		</p>
	);

const revokeErrorText = (error: ClientError) =>
	isApiError(error, "not_found")
		? t(
				"这台机器已经不在了，可能刚被撤销。",
				"Machine not found. It may have just been revoked.",
			)
		: errorText(error);

const MachineRow = ({
	label,
	machine,
	onRevoked,
}: {
	machine: Machine;
	label: string;
	onRevoked: (id: MachineId) => void;
}) => {
	const [confirming, setConfirming] = useState(false);
	const [revoking, setRevoking] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const revoke = async () => {
		setRevoking(true);
		setError(null);
		const result = await api.revokeMachine(machine.id);
		setRevoking(false);
		if (result.ok) onRevoked(machine.id);
		else setError(result.error);
	};
	return (
		<li className="machine" data-confirming={confirming}>
			<div className="machine-main">
				<span className="machine-icon" aria-hidden="true">
					<LaptopIcon />
				</span>
				<span className="machine-text">
					<span className="machine-name">{label}</span>
					<span className="machine-meta">
						<Presence online={machine.online} />
						<span>
							{t("添加于 ", "Added ")}
							{listDate(machine.createdAt, new Date())}
						</span>
					</span>
				</span>
				{!confirming && (
					<button
						type="button"
						className="button button-small"
						aria-label={t(`撤销「${label}」`, `Revoke “${label}”`)}
						onClick={() => setConfirming(true)}
					>
						{t("撤销", "Revoke")}
					</button>
				)}
			</div>
			<ProgramStatusList machine={machine} />
			{machine.mounts.length > 0 && (
				<div className="machine-mounts">
					<span className="machine-mounts-label">
						{t("挂载目录", "Mounts")}
					</span>
					<ul
						className="mount-badges"
						aria-label={t("已授权的本机挂载目录", "Authorized local mounts")}
					>
						{machine.mounts.map((mount) => (
							<li key={mount.name} className="mount-badge" title={mount.label}>
								<FolderIcon />
								<span>{mount.label}</span>
								{mount.label !== mount.name && (
									<code className="mount-badge-name">{mount.name}</code>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
			{confirming && (
				<div className="machine-confirm">
					<p data-copy="permission">
						{t(
							"撤销不可恢复，令牌立即失效，机器上的 Agent 将无法运行。",
							"Revoking this machine immediately invalidates its token and prevents its agents from running. This cannot be undone.",
						)}
					</p>
					{error !== null && (
						<p className="form-error" role="alert">
							{revokeErrorText(error)}
						</p>
					)}
					<div className="machine-confirm-actions">
						<button
							type="button"
							className="button button-small"
							onClick={() => {
								setConfirming(false);
								setError(null);
							}}
						>
							{t("取消", "Cancel")}
						</button>
						<button
							type="button"
							className="button button-small button-danger"
							disabled={revoking}
							onClick={revoke}
						>
							{revoking
								? t("正在撤销…", "Revoking…")
								: t("确认撤销", "Confirm revocation")}
						</button>
					</div>
				</div>
			)}
		</li>
	);
};

const MachineList = ({
	state,
	onRevoked,
}: {
	state: MachinesState;
	onRevoked: (id: MachineId) => void;
}) => {
	switch (state.kind) {
		case "loading":
			return (
				<p className="field-hint">
					{t("正在载入你的机器…", "Loading your machines…")}
				</p>
			);
		case "failed":
			return (
				<p className="form-error" role="alert">
					{t("没能载入机器：", "Couldn’t load machines. ")}
					{errorText(state.error)}
				</p>
			);
		case "ready":
			return state.machines.length === 0 ? (
				<p className="machines-empty">{t("还没有机器", "No machines yet")}</p>
			) : (
				<ul className="machines" aria-label={t("机器", "Machines")}>
					{state.machines.map((machine) => (
						<MachineRow
							label={machineLabel(machine, state.machines)}
							key={machine.id}
							machine={machine}
							onRevoked={onRevoked}
						/>
					))}
				</ul>
			);
		default: {
			const _exhaustive: never = state;
			return _exhaustive;
		}
	}
};

const AddMachineForm = ({
	onCreated,
}: {
	onCreated: (created: CreatedMachine) => void;
}) => {
	const inputId = useId();
	const [name, setName] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setPending(true);
		setError(null);
		const result = await api.createMachine({ name });
		setPending(false);
		if (result.ok) onCreated(result.value);
		else setError(result.error);
	};
	return (
		<form className="field" onSubmit={submit}>
			<label className="field-label" htmlFor={inputId}>
				{t("机器名称", "Machine name")}
			</label>
			<div className="inline-form">
				<input
					id={inputId}
					className="input"
					value={name}
					maxLength={60}
					onChange={(event) => setName(event.target.value)}
				/>
				<button
					type="submit"
					className="button button-primary"
					disabled={name.trim() === "" || pending}
				>
					{pending ? t("正在添加…", "Adding…") : t("添加机器", "Add machine")}
				</button>
			</div>
			{error !== null && (
				<p className="form-error" role="alert">
					{errorText(error)}
				</p>
			)}
		</form>
	);
};

const NewMachine = ({
	created,
	onDone,
}: {
	created: CreatedMachine;
	onDone: () => void;
}) => (
	<section
		className="new-machine"
		aria-label={t("新机器的令牌", "New machine token")}
	>
		<h3 className="new-machine-title">
			{t(
				`「${created.machine.name}」已添加`,
				`Added “${created.machine.name}”`,
			)}
		</h3>
		<p className="field-hint">
			{locale() === "zh-CN" ? (
				<>
					在目标电脑的 Pupa 目录先运行 <code>pnpm install</code>
					，再替换命令中的目录。
				</>
			) : (
				<>
					Run <code>pnpm install</code> in Pupa, then replace the path.
				</>
			)}
		</p>
		<CopyBlock
			label={t("启动命令", "Start command")}
			value={machineCommand(window.location.origin)}
			copyLabel={t("复制命令", "Copy command")}
		/>
		<p className="field-hint" data-copy="permission">
			{locale() === "zh-CN" ? (
				<>
					默认使用远程工作桌，附加 <code>--mount 名称=路径</code>{" "}
					可授权本机目录。
				</>
			) : (
				<>
					Pupa uses a remote desk by default. Add <code>--mount name=path</code>{" "}
					to share a local folder.
				</>
			)}
		</p>
		<p className="field-hint" data-copy="permission">
			{locale() === "zh-CN" ? (
				<>
					看到 <code>Machine token</code> 时粘贴令牌并回车，输入不会显示。
				</>
			) : (
				<>
					At <code>Machine token</code>, paste your token and press Enter. What
					you type stays hidden.
				</>
			)}
		</p>
		<CopyField
			label={t("令牌", "Token")}
			value={created.token}
			copyLabel={t("复制令牌", "Copy token")}
		/>
		<p className="new-machine-warning">
			{t(
				"令牌只显示这一次，丢失后需撤销并重新添加机器。",
				"Pupa shows this token only once. If you lose it, revoke the machine and add it again.",
			)}
		</p>
		<button type="button" className="link-button" onClick={onDone}>
			{t("再添加一台机器", "Add another machine")}
		</button>
	</section>
);

export const MachinesDialog = ({ onClose }: { onClose: () => void }) => {
	const { machines, refresh } = useMachines();
	const [created, setCreated] = useState<CreatedMachine | null>(null);
	return (
		<Dialog title={t("我的机器", "My machines")} onClose={onClose}>
			<div className="form">
				<MachineList
					state={machines}
					onRevoked={(id) => {
						if (created?.machine.id === id) setCreated(null);
						void refresh();
					}}
				/>
				{created === null ? (
					<AddMachineForm
						onCreated={(next) => {
							setCreated(next);
							void refresh();
						}}
					/>
				) : (
					<NewMachine created={created} onDone={() => setCreated(null)} />
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						{t("完成", "Done")}
					</button>
				</div>
			</div>
		</Dialog>
	);
};
