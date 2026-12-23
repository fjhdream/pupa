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
import { pairSteps, stepCount } from "../runs/index.ts";
import { StepList, StopButton } from "./RunParts.tsx";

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
			aria-labelledby={`${id}-title`}
		>
			<div className="ask-top">
				<div className="ask-what">
					<p className="ask-title">
						<span id={`${id}-title`}>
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
					<div id={`${id}-command`}>
						<code className="ask-command">
							{visibleCommand(command.command)}
						</code>
						{command.cwd !== undefined && (
							<p className="ask-where">
								{t("在", "Runs in the")}{" "}
								<code className="ask-folder">
									{visibleCommand(command.cwd)}
								</code>{" "}
								{t("目录运行", "folder")}
							</p>
						)}
					</div>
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
										"能用主人这台电脑上的文件和登录，只限这一次。",
										"It can use the files and logins on the owner’s computer, this one time.",
									)}
						</dd>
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
