import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import type { AgentHost, Member, RunFailure } from "@pupa/contract/events.ts";
import type {
	DeliveryId,
	MachineId,
	MemberId,
	RunId,
} from "@pupa/contract/ids.ts";
import type { Run } from "@pupa/contract/room.ts";
import { memo, useEffect, useId, useState } from "react";
import { agentHostOf } from "../../agent-hosts.ts";
import { api, type ClientError, errorText } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { duration } from "../../format.ts";
import { t, useLocale } from "../../i18n.ts";
import {
	CheckIcon,
	ChevronIcon,
	CrossIcon,
	DotIcon,
	EyeIcon,
	RunLogIcon,
	Spinner,
	StopIcon,
} from "../../icons.tsx";
import {
	failureSentence,
	hostLabel,
	inSandbox,
	retryWarning,
} from "../../labels.ts";
import { pollWhileVisible } from "../../visibility.ts";
import { MessageRow } from "./MessageRow.tsx";
import { OwnerAsk } from "./OwnerAsk.tsx";
import {
	type AnsweredAsk,
	noAsks,
	type RunAsks,
	unpushedLabel,
} from "./owner-asks.ts";
import { StepList, StopButton } from "./RunParts.tsx";
import {
	conclusionPlacement,
	failedStepCount,
	followUpRun,
	type GroupedRun,
	groupAppearance,
	groupExpanded,
	groupHasFailedSteps,
	groupIsActive,
	groupSummary,
	headline,
	latestStepCount,
	moreStepsLabel,
	type RunConclusion,
	type RunState,
	runConclusion,
	runState,
	stepCount,
	stepsToShow,
	type WatchLine,
	watchCopy,
} from "./run-group.ts";
import { elapsedMs, failedToolCount, pairSteps } from "./run-view.ts";

const useNow = (ticking: boolean) => {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!ticking) return;
		return pollWhileVisible(() => setNow(Date.now()), 1000);
	}, [ticking]);
	return now;
};

const StatusIcon = ({
	state,
	animate = false,
}: {
	state: RunState;
	animate?: boolean;
}) => {
	switch (state) {
		case "queued":
		case "waiting":
			return animate ? (
				<span className="pulse" aria-hidden="true" />
			) : (
				<DotIcon />
			);
		case "running":
		case "recovering":
		case "resumed":
			return animate ? <Spinner /> : <DotIcon />;
		case "succeeded":
			return <CheckIcon />;
		case "failed":
			return <CrossIcon />;
		case "cancelled":
			return <StopIcon />;
		default: {
			const _exhaustive: never = state;
			return _exhaustive;
		}
	}
};

const faultFromRunFailure = (
	failure: RunFailure,
	host: AgentHost | undefined,
): DiagnosticFault => {
	const base = {
		visibility: "ui-visible" as const,
		faultClass: "system" as const,
		uiMessageShown: failureSentence(failure, host),
	};
	if (failure.reason === "machine-not-ready") {
		return {
			...base,
			kind: "machine_lease",
			code: "program_not_ready",
			surfaceMessage: failure.hint || failure.reason,
			primarySlice: "machine_runs",
		};
	}
	if (
		failure.reason === "machine-disconnected" ||
		failure.reason === "machine-offline" ||
		failure.reason === "machine-revoked"
	) {
		return {
			...base,
			kind: "machine_lease",
			code:
				failure.reason === "machine-revoked"
					? "machine_replaced"
					: "grace_elapsed",
			surfaceMessage: `${failure.reason}: ${failure.machineName}`,
			primarySlice: "machine_runs",
		};
	}
	return {
		...base,
		kind: "domain",
		domain: "run",
		code: failure.reason,
		surfaceMessage: "detail" in failure ? failure.detail : failure.reason,
		primarySlice: "run",
	};
};

const FailureCopy = ({
	deliveryId,
	runId,
	machineId,
	host,
	failure,
}: {
	deliveryId: DeliveryId;
	runId: RunId;
	machineId: MachineId | null;
	host: AgentHost | undefined;
	failure: RunFailure;
}) => (
	<>
		{(failure.reason !== "agent" || !failure.detail.trim()) && (
			<p>{failureSentence(failure, host)}</p>
		)}
		{"detail" in failure && failure.detail.trim() && (
			<p className="run-error-detail">{failure.detail}</p>
		)}
		<div className="diag-inline-row">
			<CopyDiagnosticsAction
				fault={faultFromRunFailure(failure, host)}
				causal={{
					deliveryId,
					runId,
					...(machineId !== null ? { machineId } : {}),
				}}
			/>
		</div>
	</>
);

const FailureNote = (props: {
	deliveryId: DeliveryId;
	runId: RunId;
	machineId: MachineId | null;
	host: AgentHost | undefined;
	failure: RunFailure;
}) => (
	<div className="run-error">
		<FailureCopy {...props} />
	</div>
);

const FailureConclusion = ({
	agentName,
	...props
}: {
	deliveryId: DeliveryId;
	runId: RunId;
	machineId: MachineId | null;
	host: AgentHost | undefined;
	agentName: string;
	failure: RunFailure;
}) => (
	<div className="run-conclusion">
		<p className="run-conclusion-who">
			<span className="run-conclusion-mark" aria-hidden="true">
				<CrossIcon />
			</span>
			<span>
				<strong>{agentName}</strong>{" "}
				<span className="run-conclusion-state">{headline("failed")}</span>
			</span>
		</p>
		<FailureCopy {...props} />
	</div>
);

const machineIdOf = (run: Run, memberById: ReadonlyMap<MemberId, Member>) => {
	const host = agentHostOf(memberById, run.agentId);
	return host?.kind === "machine" ? host.machineId : null;
};

const ownsOf = (
	run: Run,
	memberById: ReadonlyMap<MemberId, Member>,
	ownsMachine: (machineId: MachineId) => boolean,
) => {
	const machineId = machineIdOf(run, memberById);
	return machineId !== null && ownsMachine(machineId);
};

const recoverable = (run: Run) => {
	if (run.status.kind !== "finished" || run.status.outcome.kind !== "failed") {
		return null;
	}
	const { failure } = run.status.outcome;
	if (
		failure.reason === "machine-disconnected" ||
		failure.reason === "machine-offline" ||
		failure.reason === "machine-revoked"
	) {
		return failure;
	}
	return null;
};

const RecoveryActions = ({
	deliveryId,
	run,
	memberById,
	owns,
	blockedHint,
	followedUp,
}: {
	deliveryId: DeliveryId;
	run: Run;
	memberById: ReadonlyMap<MemberId, Member>;
	owns: boolean;
	blockedHint: string | null;
	followedUp: boolean;
}) => {
	const failure = recoverable(run);
	const host = agentHostOf(memberById, run.agentId);
	const machineId = host?.kind === "machine" ? host.machineId : null;
	const sandbox = inSandbox(host);
	const revoked = failure?.reason === "machine-revoked";
	const [error, setError] = useState<ClientError | null>(null);
	if (failure === null || machineId === null || followedUp) return null;
	const retry = async () => {
		setError(null);
		const result = await api.retryRun(deliveryId, run.id);
		if (!result.ok) setError(result.error);
	};
	const reconnect = async () => {
		setError(null);
		const result = await api.reconnectMachine(machineId);
		if (!result.ok) setError(result.error);
	};
	const retryHint = revoked
		? failureSentence(failure, host)
		: (blockedHint ?? retryWarning());
	const notes =
		!revoked && !owns && !sandbox
			? [
					t(
						"只有这台电脑的主人能重试连接。",
						"Only the machine owner can reconnect.",
					),
					retryHint,
				]
			: [retryHint];
	return (
		<div className="run-recovery">
			{error !== null && (
				<span className="run-stop-error" role="alert">
					{errorText(error)}
					<CopyDiagnosticsAction
						clientError={error}
						causal={{ deliveryId, runId: run.id, machineId }}
					/>
				</span>
			)}
			{!revoked && !sandbox && (
				<button
					type="button"
					className="button button-small"
					title={
						owns
							? undefined
							: t(
									"只有这台电脑的主人能重试连接。",
									"Only the machine owner can reconnect.",
								)
					}
					disabled={!owns}
					onClick={() => void reconnect()}
				>
					{t("重连机器", "Reconnect machine")}
				</button>
			)}
			<button
				type="button"
				className="button button-small"
				title={retryHint}
				disabled={revoked || blockedHint !== null}
				onClick={() => void retry()}
			>
				{t("重新发起这条任务", "Retry this task")}
			</button>
			{notes.map((note) => (
				<p key={note} className="run-recovery-note">
					{note}
				</p>
			))}
		</div>
	);
};

const WatchRow = ({ line }: { line: WatchLine }) => {
	const copy = watchCopy(line);
	const detailId = useId();
	return (
		<p className="run-watch" data-reading={line.reading ? "true" : "false"}>
			{line.reading && copy.title !== null ? (
				<>
					<button
						type="button"
						className="run-watch-control"
						aria-describedby={detailId}
					>
						<span className="run-watch-icon">
							<EyeIcon />
						</span>
						<span className="run-watch-label">{copy.label}</span>
					</button>
					<span id={detailId} className="run-watch-detail">
						{copy.title}
					</span>
				</>
			) : (
				<>
					<span className="run-watch-icon">
						<EyeIcon />
					</span>
					<span className="run-watch-done">{copy.label}</span>
				</>
			)}
		</p>
	);
};

function AnsweredLine({
	ask,
	memberById,
}: {
	ask: AnsweredAsk;
	memberById: ReadonlyMap<MemberId, Member>;
}) {
	const who =
		memberById.get(ask.by)?.displayName ?? t("未知成员", "Unknown member");
	return (
		<li>
			<bdi>{who}</bdi>{" "}
			{ask.allowed ? t("允许了", "allowed") : t("拒绝了", "refused")}{" "}
			<code className="run-code">{ask.command}</code>
		</li>
	);
}

const RunRow = memo(
	({
		deliveryId,
		row,
		agentName,
		memberById,
		watches,
		answered,
		nestOutcome,
		owns,
		blockedHint,
		followedUp,
	}: {
		deliveryId: DeliveryId;
		row: GroupedRun;
		agentName: string;
		memberById: ReadonlyMap<MemberId, Member>;
		watches: readonly WatchLine[];
		answered: readonly AnsweredAsk[];
		nestOutcome: boolean;
		owns: boolean;
		blockedHint: string | null;
		followedUp: boolean;
	}) => {
		useLocale();
		const { run, reply } = row;
		const stepsId = useId();
		const state = runState(run.status);
		const over = run.status.kind === "finished";
		const now = useNow(state === "running" || state === "resumed");
		const [stepsExpanded, setStepsExpanded] = useState(false);
		const steps = pairSteps(run.steps, over);
		const visibleSteps = stepsToShow(steps, state, stepsExpanded);
		const startedAt =
			run.status.kind === "queued" ? null : run.status.startedAt;
		const meta = [
			steps.length > 0 ? stepCount(steps.length) : null,
			startedAt === null ? null : duration(elapsedMs(run, now)),
		].filter((part) => part !== null);
		const failed = failedToolCount(steps);
		const unpushed = unpushedLabel(run.unpushed);
		const warnings = [
			over && failed > 0 ? failedStepCount(failed) : null,
			unpushed,
		].filter((part) => part !== null);
		const host = agentHostOf(memberById, run.agentId);
		const said = headline(state, host);
		const summary = [`${agentName} ${said}`, ...meta, ...warnings].join(" · ");
		const title = (
			<>
				<span className="run-icon">
					<StatusIcon state={state} />
				</span>
				<span className="run-title">
					<strong>{agentName}</strong> {said}
				</span>
				{meta.map((part) => (
					<span key={part} className="run-meta">
						{part}
					</span>
				))}
				{warnings.map((warning) => (
					<span key={warning} className="run-meta run-meta-warning">
						{warning}
					</span>
				))}
			</>
		);
		const hasNotes = answered.length > 0 || unpushed !== null;
		const showNotes = hasNotes && (!over || stepsExpanded);
		const canToggle = over && (steps.length > 0 || hasNotes);
		const toggle = () => setStepsExpanded((open) => !open);

		return (
			<section
				className="run-agent"
				data-state={state}
				data-expanded={stepsExpanded}
				aria-label={t(
					`${agentName} 的运行：${said}`,
					`${agentName} run · ${said}`,
				)}
			>
				<div className="run-header">
					{canToggle ? (
						<button
							type="button"
							className="run-toggle"
							aria-label={summary}
							aria-expanded={stepsExpanded}
							aria-controls={stepsId}
							onClick={toggle}
						>
							{title}
							<span className="run-chevron">
								<ChevronIcon />
							</span>
						</button>
					) : (
						<div className="run-toggle">{title}</div>
					)}
					{!over && <StopButton deliveryId={deliveryId} run={run} />}
					{over && recoverable(run) !== null && (
						<RecoveryActions
							deliveryId={deliveryId}
							run={run}
							memberById={memberById}
							owns={owns}
							blockedHint={blockedHint}
							followedUp={followedUp}
						/>
					)}
				</div>
				{watches.map((line) => (
					<WatchRow key={line.runId} line={line} />
				))}
				{nestOutcome &&
					run.status.kind === "finished" &&
					run.status.outcome.kind === "failed" && (
						<FailureNote
							deliveryId={deliveryId}
							runId={run.id}
							machineId={machineIdOf(run, memberById)}
							host={host}
							failure={run.status.outcome.failure}
						/>
					)}
				{(visibleSteps.length > 0 || showNotes) && (
					<div id={stepsId}>
						{visibleSteps.length > 0 && (
							<StepList run={run} steps={visibleSteps} />
						)}
						{showNotes && (
							<ul className="run-notes">
								{answered.map((ask) => (
									<AnsweredLine
										key={ask.id}
										ask={ask}
										memberById={memberById}
									/>
								))}
								{run.unpushed?.map((work) => (
									<li key={`${work.path}\t${work.branch}`}>
										<code className="run-code">{work.path}</code> ·{" "}
										<code className="run-code">{work.branch}</code> ·{" "}
										{unpushedLabel([work])}
									</li>
								))}
							</ul>
						)}
					</div>
				)}
				{state === "running" && steps.length > latestStepCount && (
					<button
						type="button"
						className="run-more"
						aria-expanded={stepsExpanded}
						aria-controls={stepsId}
						onClick={toggle}
					>
						{moreStepsLabel(stepsExpanded, steps.length)}
					</button>
				)}
				{nestOutcome && reply !== null && (
					<MessageRow
						message={reply.message}
						at={reply.at}
						memberById={memberById}
						continued={false}
					/>
				)}
			</section>
		);
	},
);
RunRow.displayName = "RunRow";

const RunConclusionView = ({
	deliveryId,
	runId,
	machineId,
	host,
	conclusion,
	agentName,
	memberById,
}: {
	deliveryId: DeliveryId;
	runId: RunId;
	machineId: MachineId | null;
	host: AgentHost | undefined;
	conclusion: RunConclusion;
	agentName: string;
	memberById: ReadonlyMap<MemberId, Member>;
}) => {
	switch (conclusion.kind) {
		case "reply":
			return (
				<MessageRow
					message={conclusion.message.message}
					at={conclusion.message.at}
					memberById={memberById}
					continued={false}
				/>
			);
		case "failure":
			return (
				<FailureConclusion
					deliveryId={deliveryId}
					runId={runId}
					machineId={machineId}
					host={host}
					agentName={agentName}
					failure={conclusion.failure}
				/>
			);
		default: {
			const _exhaustive: never = conclusion;
			return _exhaustive;
		}
	}
};

export const RunGroup = memo(
	({
		deliveryId,
		runs,
		memberById,
		watchesByAsker,
		asks,
		selfId,
		ownsMachine,
		blocked,
	}: {
		deliveryId: DeliveryId;
		runs: readonly GroupedRun[];
		memberById: ReadonlyMap<MemberId, Member>;
		watchesByAsker: ReadonlyMap<RunId, readonly WatchLine[]>;
		asks: ReadonlyMap<RunId, RunAsks>;
		selfId: MemberId | undefined;
		ownsMachine: (machineId: MachineId) => boolean;
		blocked: ReadonlyMap<MemberId, { hint: string }>;
	}) => {
		useLocale();
		const plain = runs.map((row) => row.run);
		const active = groupIsActive(plain);
		const [override, setOverride] = useState<boolean | null>(null);
		const hasFailedSteps = groupHasFailedSteps(plain);
		const expanded = groupExpanded(active, hasFailedSteps, override);
		const summary = groupSummary(plain, false, (agentId) =>
			agentHostOf(memberById, agentId),
		);
		const appearance = groupAppearance(plain);
		const compact =
			runs.length === 1 && !hasFailedSteps && appearance.state === "succeeded";
		const title = compact
			? expanded
				? t("收起执行记录", "Collapse run history")
				: groupSummary(plain, true)
			: summary;
		const outside = conclusionPlacement(active) === "before-summary";
		const rowsId = useId();
		const agentName = (row: GroupedRun) =>
			memberById.get(row.run.agentId)?.displayName ?? "Agent";
		const conclusions = outside
			? runs.flatMap((row) => {
					const conclusion = runConclusion(row);
					return conclusion === null ? [] : [{ row, conclusion }];
				})
			: [];
		const asksOf = (row: GroupedRun) => asks.get(row.run.id) ?? noAsks;
		const computerOf = (row: GroupedRun) => {
			const host = agentHostOf(memberById, row.run.agentId);
			return host === undefined ? undefined : hostLabel(host);
		};
		// The request already names the only agent there is to report on.
		const bare = runs.every((row) => asksOf(row).holding);
		const asking = runs.some(
			(row) => asksOf(row).open.length > 0 || asksOf(row).owed.length > 0,
		);
		return (
			<>
				{conclusions.map(({ row, conclusion }) => (
					<RunConclusionView
						key={row.run.id}
						deliveryId={deliveryId}
						runId={row.run.id}
						machineId={machineIdOf(row.run, memberById)}
						host={agentHostOf(memberById, row.run.agentId)}
						conclusion={conclusion}
						agentName={agentName(row)}
						memberById={memberById}
					/>
				))}
				<section
					className="run"
					data-state={appearance.state}
					data-override={override ?? undefined}
					data-expanded={expanded}
					data-has-conclusion={conclusions.length > 0}
					data-bare={bare || undefined}
					aria-label={summary}
					tabIndex={-1}
				>
					{!bare && (
						<div className="run-header">
							<button
								type="button"
								className="run-toggle"
								aria-label={
									compact
										? t(`1 个 Agent · ${title}`, `1 agent · ${title}`)
										: summary
								}
								aria-expanded={expanded}
								aria-controls={rowsId}
								onClick={() => setOverride(!expanded)}
							>
								<span className="run-icon">
									{compact ? (
										<RunLogIcon />
									) : (
										<StatusIcon state={appearance.icon} animate />
									)}
								</span>
								<span className="run-title">{title}</span>
								<span className="run-chevron">
									<ChevronIcon />
								</span>
							</button>
						</div>
					)}
					{(expanded || asking) && (
						<div id={rowsId}>
							{runs.flatMap((row) => {
								const { holding, open, answered, owed } = asksOf(row);
								return [
									expanded && !holding && (
										<RunRow
											key={row.run.id}
											deliveryId={deliveryId}
											row={row}
											agentName={agentName(row)}
											memberById={memberById}
											watches={watchesByAsker.get(row.run.id) ?? []}
											answered={answered}
											nestOutcome={!outside}
											owns={ownsOf(row.run, memberById, ownsMachine)}
											blockedHint={blocked.get(row.run.agentId)?.hint ?? null}
											followedUp={followUpRun(plain, row.run) !== undefined}
										/>
									),
									...open.map((command) => (
										<OwnerAsk
											key={command.id}
											deliveryId={deliveryId}
											command={command}
											run={row.run}
											agentName={agentName(row)}
											ownerName={
												memberById.get(command.ownerId)?.displayName ??
												t("未知成员", "Unknown member")
											}
											mine={command.ownerId === selfId}
											computer={computerOf(row)}
										/>
									)),
									...owed.map((commandId) => (
										<p
											key={commandId}
											className="ask-owed"
											data-copy="permission"
										>
											{t(
												`已允许。「${computerOf(row)}」上线后继续。`,
												`Allowed. Continues when “${computerOf(row)}” is online.`,
											)}
										</p>
									)),
								];
							})}
						</div>
					)}
				</section>
			</>
		);
	},
);
RunGroup.displayName = "RunGroup";
