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
	`pnpm -C <Pupa 的代码目录> machine --server ${origin}`;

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
		<ul className="machine-programs" aria-label="连接状态">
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
			<span aria-hidden="true">连上后会检查程序</span>
			<span className="sr-only">
				连上后会检查 Claude Code、Codex、Grok CLI 和 Antigravity CLI。
			</span>
		</p>
	);

const revokeErrorText = (error: ClientError) =>
	isApiError(error, "not_found")
		? "这台机器已经不在了，可能刚被撤销。"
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
						<span>添加于 {listDate(machine.createdAt, new Date())}</span>
					</span>
				</span>
				{!confirming && (
					<button
						type="button"
						className="button button-small"
						aria-label={`撤销「${label}」`}
						onClick={() => setConfirming(true)}
					>
						撤销
					</button>
				)}
			</div>
			<ProgramStatusList machine={machine} />
			{machine.mounts.length > 0 && (
				<div className="machine-mounts">
					<span className="machine-mounts-label">挂载目录</span>
					<ul className="mount-badges" aria-label="已授权的本机挂载目录">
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
					<p>撤销不可恢复，令牌立即失效，机器上的 Agent 将无法运行。</p>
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
							取消
						</button>
						<button
							type="button"
							className="button button-small button-danger"
							disabled={revoking}
							onClick={revoke}
						>
							{revoking ? "正在撤销…" : "确认撤销"}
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
			return <p className="field-hint">正在载入你的机器…</p>;
		case "failed":
			return (
				<p className="form-error" role="alert">
					没能载入机器：{errorText(state.error)}
				</p>
			);
		case "ready":
			return state.machines.length === 0 ? (
				<p className="machines-empty">还没有机器</p>
			) : (
				<ul className="machines" aria-label="机器">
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
				机器名称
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
					{pending ? "正在添加…" : "添加机器"}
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
	<section className="new-machine" aria-label="新机器的令牌">
		<h3 className="new-machine-title">「{created.machine.name}」已添加</h3>
		<p className="field-hint">
			在目标电脑的 Pupa 目录先运行 <code>pnpm install</code>
			，再替换命令中的目录。
		</p>
		<CopyBlock
			label="启动命令"
			value={machineCommand(window.location.origin)}
			copyLabel="复制命令"
		/>
		<p className="field-hint">
			默认使用远程工作桌，附加 <code>--mount 名称=路径</code> 可授权本机目录。
		</p>
		<p className="field-hint">
			看到 <code>Machine token</code> 时粘贴令牌并回车，输入不会显示。
		</p>
		<CopyField label="令牌" value={created.token} copyLabel="复制令牌" />
		<p className="new-machine-warning">
			令牌只显示这一次，丢失后需撤销并重新添加机器。
		</p>
		<button type="button" className="link-button" onClick={onDone}>
			再添加一台机器
		</button>
	</section>
);

export const MachinesDialog = ({ onClose }: { onClose: () => void }) => {
	const { machines, refresh } = useMachines();
	const [created, setCreated] = useState<CreatedMachine | null>(null);
	return (
		<Dialog title="我的机器" onClose={onClose}>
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
						完成
					</button>
				</div>
			</div>
		</Dialog>
	);
};
