import { memo, useEffect, useId, useState } from "react";
import type { RunFailure } from "../shared/events.ts";
import type { DeliveryId } from "../shared/ids.ts";
import type { Run, RunStatus } from "../shared/room.ts";
import { api, type ClientError, errorText } from "./api.ts";
import { duration } from "./format.ts";
import {
	CheckIcon,
	ChevronIcon,
	CrossIcon,
	Spinner,
	StopIcon,
} from "./icons.tsx";
import { failureSentence } from "./labels.ts";
import { MessageBody } from "./MessageBody.tsx";
import {
	elapsedMs,
	failedToolCount,
	pairSteps,
	type StepView,
	type ToolState,
} from "./run-view.ts";

const latestStepCount = 3;

type RunState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

const runState = (status: RunStatus): RunState =>
	status.kind === "finished" ? status.outcome.kind : status.kind;

const headline = {
	queued: "排队中",
	running: "正在工作",
	succeeded: "完成",
	failed: "运行失败",
	cancelled: "已停止",
} satisfies Record<RunState, string>;

const useNow = (ticking: boolean) => {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!ticking) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [ticking]);
	return now;
};

const toolStateLabel = {
	running: "进行中",
	succeeded: "成功",
	failed: "失败",
	interrupted: "未完成",
} satisfies Record<ToolState, string>;

const ToolStateIcon = ({ state }: { state: ToolState }) => {
	switch (state) {
		case "running":
			return <Spinner />;
		case "succeeded":
			return <CheckIcon />;
		case "failed":
			return <CrossIcon />;
		case "interrupted":
			return <span className="step-dot" aria-hidden="true" />;
		default: {
			const _exhaustive: never = state;
			return _exhaustive;
		}
	}
};

const Step = ({ step }: { step: StepView }) => {
	switch (step.kind) {
		case "note":
			return (
				<li className="step" data-kind="note">
					<MessageBody body={step.text} mentioned={[]} typed={false} />
				</li>
			);
		case "tool":
			return (
				<li className="step" data-kind="tool" data-state={step.state}>
					<span className="step-icon" title={toolStateLabel[step.state]}>
						<ToolStateIcon state={step.state} />
						<span className="sr-only">{toolStateLabel[step.state]}</span>
					</span>
					<span className="step-tool">{step.tool}</span>
					<span className="step-summary" title={step.summary}>
						{step.summary}
					</span>
				</li>
			);
		default: {
			const _exhaustive: never = step;
			return _exhaustive;
		}
	}
};

const StatusIcon = ({ state }: { state: RunState }) => {
	switch (state) {
		case "queued":
			return <span className="pulse" aria-hidden="true" />;
		case "running":
			return <Spinner />;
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

const FailureNote = ({ failure }: { failure: RunFailure }) => (
	<div className="run-error">
		<p>{failureSentence(failure)}</p>
		{"detail" in failure && (
			<p className="run-error-detail">{failure.detail}</p>
		)}
	</div>
);

const StopButton = ({
	deliveryId,
	run,
}: {
	deliveryId: DeliveryId;
	run: Run;
}) => {
	const [stopping, setStopping] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const stop = async () => {
		setStopping(true);
		setError(null);
		const result = await api.cancelRun(deliveryId, run.id);
		if (!result.ok) {
			setStopping(false);
			setError(result.error);
		}
	};
	return (
		<>
			{error !== null && (
				<span className="run-stop-error" role="alert">
					{errorText(error)}
				</span>
			)}
			<button
				type="button"
				className="button button-small"
				disabled={stopping}
				onClick={stop}
			>
				<StopIcon />
				{stopping ? "正在停止…" : "停止"}
			</button>
		</>
	);
};

export const RunCard = memo(
	({
		deliveryId,
		run,
		agentName,
	}: {
		deliveryId: DeliveryId;
		run: Run;
		agentName: string;
	}) => {
		const stepsId = useId();
		const state = runState(run.status);
		const over = run.status.kind === "finished";
		const now = useNow(state === "running");
		const [expanded, setExpanded] = useState(false);
		const steps = pairSteps(run.steps, over);
		const visibleSteps = expanded
			? steps
			: state === "running"
				? steps.slice(-latestStepCount)
				: [];
		const startedAt =
			run.status.kind === "queued" ? null : run.status.startedAt;
		const meta = [
			steps.length > 0 ? `${steps.length} 步` : null,
			startedAt === null ? null : duration(elapsedMs(run, now)),
		].filter((part) => part !== null);
		const failed = failedToolCount(steps);
		const warning = over && failed > 0 ? `${failed} 步失败` : null;
		const summary = [`${agentName} ${headline[state]}`, ...meta, warning]
			.filter((part) => part !== null)
			.join(" · ");
		const title = (
			<>
				<span className="run-icon">
					<StatusIcon state={state} />
				</span>
				<span className="run-title">
					<strong>{agentName}</strong> {headline[state]}
				</span>
				{meta.map((part) => (
					<span key={part} className="run-meta">
						{part}
					</span>
				))}
				{warning !== null && (
					<span className="run-meta run-meta-warning">{warning}</span>
				)}
			</>
		);
		const toggle = () => setExpanded((open) => !open);

		return (
			<section
				className="run"
				data-state={state}
				data-expanded={expanded}
				aria-label={`${agentName} 的运行：${headline[state]}`}
			>
				<div className="run-header">
					{over && steps.length > 0 ? (
						<button
							type="button"
							className="run-toggle"
							aria-label={summary}
							aria-expanded={expanded}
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
				</div>
				{run.status.kind === "finished" &&
					run.status.outcome.kind === "failed" && (
						<FailureNote failure={run.status.outcome.failure} />
					)}
				{visibleSteps.length > 0 && (
					<ol id={stepsId} className="steps">
						{visibleSteps.map((step) => (
							<Step key={step.key} step={step} />
						))}
					</ol>
				)}
				{state === "running" && steps.length > latestStepCount && (
					<button
						type="button"
						className="run-more"
						aria-expanded={expanded}
						aria-controls={stepsId}
						onClick={toggle}
					>
						{expanded ? "只看最新几步" : `显示全部 ${steps.length} 步`}
					</button>
				)}
			</section>
		);
	},
);
RunCard.displayName = "RunCard";
