import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { Run } from "@pupa/contract/room.ts";
import { useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { t } from "../../i18n.ts";
import { CheckIcon, CrossIcon, DotIcon, StopIcon } from "../../icons.tsx";
import type { StepView, ToolState } from "../runs/index.ts";
import { stopLabel } from "../runs/index.ts";
import { MessageBody } from "./MessageBody.tsx";
import { useStepPage } from "./message-pages.ts";
import { focusSummary } from "./RunActions.tsx";

const toolStateLabel = {
	get running() {
		return t("进行中", "In progress");
	},
	get succeeded() {
		return t("成功", "Succeeded");
	},
	get failed() {
		return t("失败", "Failed");
	},
	get interrupted() {
		return t("未完成", "Incomplete");
	},
} satisfies Record<ToolState, string>;

function ToolStateIcon({ state }: { state: ToolState }) {
	switch (state) {
		case "running":
			return <DotIcon />;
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
}

function Step({ step }: { step: StepView }) {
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
						{step.state !== "running" && (
							<span className="sr-only">{toolStateLabel[step.state]}</span>
						)}
					</span>
					<span className="step-tool">{step.tool}</span>
					{step.state === "running" && (
						<span className="step-progress">{toolStateLabel[step.state]}</span>
					)}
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
}

function PagedStep({
	run,
	step,
	seq,
}: {
	run: Run;
	step: StepView;
	seq: number;
}) {
	const { value, retry } = useStepPage(seq);
	if (value === undefined) {
		return (
			<li className="step">
				<span role="status">{t("正在加载步骤…", "Loading steps…")}</span>
			</li>
		);
	}
	if (value?.runId === run.id) {
		const loaded = value.step;
		if (step.kind === "note" && loaded.kind === "note") {
			return <Step step={{ ...step, text: loaded.text }} />;
		}
		const source = run.steps[step.key];
		if (
			step.kind === "tool" &&
			source?.kind === "tool" &&
			loaded.kind === "tool" &&
			source.callId === loaded.callId &&
			step.tool === loaded.tool
		) {
			return <Step step={{ ...step, summary: loaded.summary }} />;
		}
	}
	return (
		<li className="step">
			<button type="button" className="link-button" onClick={retry}>
				{t("步骤加载失败，重试", "Retry loading steps")}
			</button>
		</li>
	);
}

export function StepList({
	run,
	steps,
}: {
	run: Run;
	steps: readonly StepView[];
}) {
	return (
		<ol className="steps">
			{steps.map((step) => {
				const source = run.steps[step.key];
				return source &&
					"pageSeq" in source &&
					typeof source.pageSeq === "number" ? (
					<PagedStep
						key={step.key}
						run={run}
						step={step}
						seq={source.pageSeq}
					/>
				) : (
					<Step key={step.key} step={step} />
				);
			})}
		</ol>
	);
}

export function StopButton({
	deliveryId,
	run,
	agentName,
	multiple,
	label,
}: {
	deliveryId: DeliveryId;
	run: Run;
	label?: string;
	agentName?: string;
	multiple?: boolean;
}) {
	const [stopping, setStopping] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	async function stop() {
		if (stopping) return;
		setStopping(true);
		setError(null);
		const result = await api.cancelRun(deliveryId, run.id);
		if (!result.ok) {
			setStopping(false);
			setError(result.error);
		}
	}
	return (
		<>
			{error !== null && (
				<span className="run-stop-error" role="alert">
					{errorText(error)}
					<CopyDiagnosticsAction
						clientError={error}
						causal={{ deliveryId, runId: run.id }}
					/>
				</span>
			)}
			<button
				type="button"
				className="button button-small"
				// A disabled button drops the focus to the top of the page.
				aria-disabled={stopping}
				aria-label={
					multiple ? `${stopLabel(stopping)} ${agentName}` : undefined
				}
				aria-description={agentName}
				onClick={(event) => {
					if (stopping) return;
					if (!label) focusSummary(event.currentTarget);
					void stop();
				}}
			>
				{label === undefined && <StopIcon />}
				{stopping ? stopLabel(true) : (label ?? stopLabel(false))}
			</button>
		</>
	);
}
