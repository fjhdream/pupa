import { connectCommand } from "@pupa/contract/connect.ts";
import { runnerOrder } from "@pupa/contract/events.ts";
import type { MachineId } from "@pupa/contract/ids.ts";
import type {
	CreatedMachine,
	Machine,
	ProgramStatus,
} from "@pupa/contract/web-api.ts";
import {
	type FormEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyBlock, CopyField } from "../../CopyField.tsx";
import { Dialog } from "../../Dialog.tsx";
import { listDate } from "../../format.ts";
import { t } from "../../i18n.ts";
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

// Lets the server allow every command this computer's agents ask its owner
// to run. Turning it on is confirmed first; turning it off is not.
function AutoApprove({
	label,
	machine,
	onChanged,
}: {
	label: string;
	machine: Machine;
	onChanged: () => void;
}) {
	const [confirming, setConfirming] = useState(false);
	const [saving, setSaving] = useState(false);
	// What the server just saved, shown until the list catches up with it.
	const [saved, setSaved] = useState<boolean | null>(null);
	const [listed, setListed] = useState(machine.autoApprove);
	if (listed !== machine.autoApprove) {
		setListed(machine.autoApprove);
		setSaved(null);
	}
	const [error, setError] = useState<ClientError | null>(null);
	const enabled = saved ?? machine.autoApprove;
	async function save(next: boolean) {
		if (saving) return;
		setSaving(true);
		setError(null);
		const result = await api.setMachineAutoApprove(machine.id, {
			enabled: next,
		});
		setSaving(false);
		if (!result.ok) {
			setError(result.error);
			return;
		}
		setSaved(next);
		setConfirming(false);
		onChanged();
	}
	return (
		<div className="machine-auto">
			<label className="consent-check">
				<input
					type="checkbox"
					checked={enabled || confirming}
					disabled={saving}
					onChange={(event) => {
						if (saving) return;
						if (event.target.checked) {
							setConfirming(true);
						} else if (confirming) {
							setConfirming(false);
						} else {
							void save(false);
						}
					}}
				/>
				<span>
					{t(
						`自动允许「${label}」上的命令请求`,
						`Allow command requests on “${label}” automatically`,
					)}
				</span>
			</label>
			{enabled && !confirming && (
				<p className="field-hint" data-copy="permission">
					{t(
						"Agent 请你代跑的命令会直接用你的文件和登录运行，不再等你点允许。房间里仍会记录每一条。",
						"Commands agents ask you to run now run with your files and logins without waiting for you. The room still records each one.",
					)}
				</p>
			)}
			{confirming && (
				<div className="machine-confirm">
					<p data-copy="permission">
						{t(
							"开启后，能 @ 这台机器上 Agent 的每个人都能让它用你的文件和登录运行任意命令，例如推送代码、删除文件或花你的额度，不再经过你确认。正在等你回答的请求也会被允许。随时可以关掉。",
							"Once on, anyone who can mention an agent on this machine can have it run any command with your files and logins, such as pushing code, deleting files or spending your quota, without asking you. Requests waiting for you now are allowed too. You can turn it off at any time.",
						)}
					</p>
					<div className="machine-confirm-actions">
						<button
							type="button"
							className="button button-small"
							// The request cannot be taken back once it is sent.
							disabled={saving}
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
							disabled={saving}
							onClick={() => void save(true)}
						>
							{saving
								? t("正在开启…", "Turning on…")
								: t("确认开启", "Turn on")}
						</button>
					</div>
				</div>
			)}
			{error !== null && (
				<p className="form-error" role="alert">
					{revokeErrorText(error)}
				</p>
			)}
		</div>
	);
}

const MachineRow = ({
	label,
	machine,
	onRevoked,
	onChanged,
}: {
	machine: Machine;
	label: string;
	onRevoked: (id: MachineId) => void;
	onChanged: () => void;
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
			<AutoApprove label={label} machine={machine} onChanged={onChanged} />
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

export function MachinesStatus({ state }: { state: MachinesState }) {
	if (state.kind === "loading") {
		return (
			<p className="field-hint" role="status">
				{t("正在载入你的机器…", "Loading your machines…")}
			</p>
		);
	}
	const error = state.kind === "failed" ? state.error : state.refreshError;
	if (error) {
		return (
			<p className="form-error" role="alert">
				{state.kind === "failed"
					? t(
							"没能载入机器，将自动重试。",
							"Couldn’t load machines. Retrying automatically. ",
						)
					: t(
							"机器状态未更新，显示上次结果，将自动重试。",
							"Showing previous machine status. Retrying automatically. ",
						)}
				{errorText(error)}
			</p>
		);
	}
	return state.kind === "ready" && state.recovered ? (
		<p className="field-hint" role="status">
			{t("机器状态已更新", "Machine status updated")}
		</p>
	) : null;
}

const MachineList = ({
	state,
	onRevoked,
	onChanged,
}: {
	state: MachinesState;
	onRevoked: (id: MachineId) => void;
	onChanged: () => void;
}) => {
	if (state.kind !== "ready") return null;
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
					onChanged={onChanged}
				/>
			))}
		</ul>
	);
};

function AddMachineForm({
	pending,
	setPending,
	onCreated,
}: {
	pending: boolean;
	setPending: (pending: boolean) => void;
	onCreated: (created: CreatedMachine) => void;
}) {
	const inputId = useId();
	const [name, setName] = useState("");
	const [error, setError] = useState<ClientError | null>(null);
	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (pending || !name.trim()) return;
		setPending(true);
		setError(null);
		const result = await api.createMachine({ name });
		setPending(false);
		if (result.ok) onCreated(result.value);
		else setError(result.error);
	};
	return (
		<form className="field" onSubmit={submit}>
			<span className="sr-only" role="status">
				{pending && t("正在添加机器…", "Adding machine…")}
			</span>
			<label className="field-label" htmlFor={inputId}>
				{t("机器名称", "Machine name")}
			</label>
			<div className="inline-form">
				<input
					id={inputId}
					className="input"
					value={name}
					readOnly={pending}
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
}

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
			{t("在目标电脑的终端运行。", "Run in a terminal on that computer.")}
		</p>
		<CopyBlock
			label={t("启动命令", "Start command")}
			value={connectCommand(window.location.origin)}
			copyLabel={t("复制命令", "Copy command")}
		/>
		<CopyField
			label={t("令牌", "Token")}
			value={created.token}
			copyLabel={t("复制令牌", "Copy token")}
		/>
		<p className="new-machine-warning">
			{t(
				"终端询问时粘贴。连上后它在后台运行，关掉终端或重启电脑后也会自动连上，不用再输令牌。令牌只在这里显示一次，丢失后需撤销并重新添加机器。",
				"Paste it when the terminal asks. Once connected, that computer stays connected in the background, also after you close the terminal or restart it, and does not need the token again. Pupa shows it only once. If you lose it before then, revoke the machine and add it again.",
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
	const [pending, setPending] = useState(false);
	const [leaving, setLeaving] = useState<"close" | "another" | null>(null);
	const form = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (!leaving) {
			form.current
				?.querySelector<HTMLInputElement>(
					created ? ".new-machine input" : ".inline-form input",
				)
				?.focus();
		}
	}, [created, leaving]);
	function finish(action: "close" | "another") {
		if (action === "close") return onClose();
		setLeaving(null);
		setCreated(null);
	}
	function requestLeave(action: "close" | "another") {
		if (pending) return;
		const connected =
			machines.kind === "ready" &&
			machines.machines.some(
				(machine) => machine.id === created?.machine.id && machine.online,
			);
		if (created && !connected) {
			setLeaving(action);
		} else {
			finish(action);
		}
	}
	return (
		<Dialog
			title={t("我的机器", "My machines")}
			busy={pending}
			onClose={onClose}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) return;
				event.preventDefault();
				requestLeave("close");
			}}
		>
			<div className="form" ref={form}>
				<MachinesStatus state={machines} />
				<MachineList
					state={machines}
					onRevoked={(id) => {
						if (created?.machine.id === id) setCreated(null);
						void refresh();
					}}
					onChanged={() => void refresh()}
				/>
				{created === null ? (
					<AddMachineForm
						pending={pending}
						setPending={setPending}
						onCreated={(next) => {
							setCreated(next);
							void refresh();
						}}
					/>
				) : (
					<NewMachine
						created={created}
						onDone={() => requestLeave("another")}
					/>
				)}
				<div className="dialog-actions">
					<button
						type="button"
						className="button"
						disabled={pending}
						onClick={() => requestLeave("close")}
					>
						{t("完成", "Done")}
					</button>
				</div>
			</div>
			{leaving && (
				<Dialog
					title={t("已保存令牌？", "Saved your token?")}
					onClose={() => setLeaving(null)}
				>
					<div className="form">
						<p className="dialog-lead" data-copy="permission">
							{t(
								"离开后无法再查看令牌。若未保存，需撤销后重新添加机器。",
								"You won’t see this token again. If you lose it, revoke the machine and add it again.",
							)}
						</p>
						<div className="dialog-actions">
							<button
								type="button"
								className="button"
								onClick={() => setLeaving(null)}
							>
								{t("返回复制", "Go back and copy")}
							</button>
							<button
								type="button"
								className="button button-danger"
								onClick={(event) => {
									event.currentTarget.closest("dialog")?.close();
									finish(leaving);
								}}
							>
								{leaving === "close"
									? t("仍然关闭", "Close anyway")
									: t("继续添加", "Add another")}
							</button>
						</div>
					</div>
				</Dialog>
			)}
		</Dialog>
	);
};
