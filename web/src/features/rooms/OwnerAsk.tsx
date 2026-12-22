import type { DeliveryId } from "@pupa/contract/ids.ts";
import {
	type RoomCommand,
	visibleCommand,
} from "@pupa/contract/owner-commands.ts";
import type { Run } from "@pupa/contract/room.ts";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { t } from "../../i18n.ts";
import { ChevronIcon } from "../../icons.tsx";
import { FormError } from "../accounts/index.ts";
import { StepList, StopButton } from "./RunParts.tsx";
import { stepCount } from "./run-group.ts";
import { pairSteps } from "./run-view.ts";

function Toggle({
	label,
	open,
	controls,
	onToggle,
}: {
	label: string;
	open: boolean;
	controls: string;
	onToggle: () => void;
}) {
	return (
		<button
			type="button"
			className="ask-toggle"
			aria-expanded={open}
			aria-controls={controls}
			onClick={onToggle}
		>
			{label}
			<ChevronIcon />
		</button>
	);
}

// One command an agent wants to run with the rights of its computer's owner.
export function OwnerAsk({
	deliveryId,
	command,
	run,
	agentName,
	ownerName,
	mine,
	computer,
}: {
	deliveryId: DeliveryId;
	command: RoomCommand;
	run: Run;
	agentName: string;
	ownerName: string;
	mine: boolean;
	computer: string | undefined;
}) {
	const block = useRef<HTMLElement>(null);
	const id = useId();
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [stepsOpen, setStepsOpen] = useState(false);
	const over = run.status.kind === "finished";
	const steps = pairSteps(run.steps, over);

	// The answer removes the button that was pressed. Its run takes the focus.
	useLayoutEffect(() => {
		const element = block.current;
		return () => {
			if (!element?.contains(document.activeElement)) return;
			element.closest<HTMLElement>(".run")?.focus({ preventScroll: true });
		};
	}, []);

	async function answer(allowed: boolean) {
		if (sending) return;
		setSending(true);
		setError(null);
		const result = await api.decideCommand(deliveryId, command.id, {
			allowed,
		});
		if (result.ok) return;
		setSending(false);
		setError(result.error);
	}

	return (
		<section
			ref={block}
			className="ask"
			// The timeline announces a new request once, outside this block.
			aria-live="off"
			aria-label={t(
				`${agentName} 申请运行命令`,
				`${agentName} asks to run a command`,
			)}
		>
			<div className="ask-top">
				<div className="ask-what">
					<p className="ask-title">
						<span>
							{mine
								? t(
										`${agentName} 想用你的权限运行`,
										`${agentName} wants to run this as you`,
									)
								: t(
										`${agentName} 想用 ${ownerName} 的权限运行`,
										`${agentName} wants to run this as ${ownerName}`,
									)}
						</span>
						<Toggle
							label={t("详情", "Details")}
							open={detailsOpen}
							controls={`${id}-details`}
							onToggle={() => setDetailsOpen(!detailsOpen)}
						/>
					</p>
					<code id={`${id}-command`} className="ask-command">
						{visibleCommand(command.command)}
					</code>
				</div>
				{mine ? (
					<div className="ask-actions">
						<button
							type="button"
							className="button"
							aria-describedby={`${id}-command`}
							// A disabled button drops the focus to the top of the page.
							aria-disabled={sending}
							onClick={() => void answer(false)}
						>
							{t("拒绝", "Refuse")}
						</button>
						<button
							type="button"
							className="button"
							aria-describedby={`${id}-command`}
							aria-disabled={sending}
							onClick={() => void answer(true)}
						>
							{t("允许", "Allow")}
						</button>
					</div>
				) : (
					<p className="ask-wait">
						{t(`等 ${ownerName} 批准`, `Waiting for ${ownerName}`)}
					</p>
				)}
			</div>
			<FormError
				text={error === null ? null : errorText(error)}
				error={error}
			/>
			{detailsOpen && (
				<div className="ask-detail" id={`${id}-details`}>
					<dl>
						<dt>{t("理由", "Reason")}</dt>
						<dd>{command.reason}</dd>
						<dt>{t("影响", "Effect")}</dt>
						<dd data-copy="permission">
							{mine
								? t(
										"能用你这台电脑上的文件和登录，只限这一次。",
										"It can use the files and logins on your computer, this one time.",
									)
								: t(
										`能用 ${ownerName} 这台电脑上的文件和登录，只限这一次。`,
										`It can use the files and logins on ${ownerName}’s computer, this one time.`,
									)}
						</dd>
						{command.cwd !== undefined && (
							<>
								<dt>{t("目录", "Folder")}</dt>
								<dd>
									<code className="run-code">
										{visibleCommand(command.cwd)}
									</code>
								</dd>
							</>
						)}
						{computer !== undefined && (
							<>
								<dt>{t("电脑", "Computer")}</dt>
								<dd>{computer}</dd>
							</>
						)}
					</dl>
					{(steps.length > 0 || !over) && (
						<div className="ask-foot">
							{steps.length > 0 && (
								<Toggle
									label={`${t("执行记录", "Run history")} · ${stepCount(steps.length)}`}
									open={stepsOpen}
									controls={`${id}-steps`}
									onToggle={() => setStepsOpen(!stepsOpen)}
								/>
							)}
							{!over && (
								<StopButton
									deliveryId={deliveryId}
									run={run}
									label={t("停止运行", "Stop run")}
								/>
							)}
						</div>
					)}
					{stepsOpen && (
						<div id={`${id}-steps`}>
							<StepList run={run} steps={steps} />
						</div>
					)}
				</div>
			)}
		</section>
	);
}
