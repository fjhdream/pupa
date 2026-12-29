import type { MachineId } from "@pupa/contract/ids.ts";
import { awaitsOwner } from "@pupa/contract/owner-commands.ts";
import { type CSSProperties, useCallback, useMemo } from "react";
import { t } from "../../i18n.ts";
import { ArrowDownIcon } from "../../icons.tsx";
import { memberDisplayName } from "../../labels.ts";
import { useMachines } from "../machines/index.ts";
import {
	asksByRun,
	memberHandleKey,
	runClockKey,
	watchLinesByAsker,
} from "../runs/index.ts";
import { MessageBody } from "./MessageBody.tsx";
import { offersReconnect } from "./recoverable.ts";
import { type RoomTimeline, TimelineEntry } from "./timeline-entry.tsx";
import { useTimelineScroll } from "./use-timeline-scroll.ts";

export const Timeline = (room: RoomTimeline) => {
	const { delivery, state, memberById, blocked } = room;
	const scroll = useTimelineScroll(state);
	const { entries, unseen } = scroll;
	const reconnects = useMemo(() => offersReconnect(entries), [entries]);
	const { machines } = useMachines(reconnects);
	const ownsMachine = useCallback(
		(id: MachineId) =>
			machines.kind === "ready" &&
			machines.machines.some((machine) => machine.id === id),
		[machines],
	);

	const clockKey = runClockKey(state.runs);
	const handleKey = memberHandleKey(state.members);
	// clockKey omits step text, so a progress event reuses this index.
	// biome-ignore lint/correctness/useExhaustiveDependencies: clockKey and handleKey stand in for state.runs and memberById
	const watchesByAsker = useMemo(
		() =>
			watchLinesByAsker(
				state.runs,
				(id) => memberById.get(id)?.handle ?? "unknown",
			),
		[clockKey, handleKey],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: clockKey stands in for state.runs
	const asks = useMemo(
		() =>
			asksByRun(
				state.commands,
				state.runs,
				(agentId) => blocked.get(agentId)?.state === "offline",
			),
		[state.commands, clockKey, blocked],
	);

	return (
		<div className="timeline-frame">
			{/* Rows leave the timeline and come back. This announces a request once. */}
			<div className="sr-only" aria-live="polite" aria-relevant="additions">
				{[...state.commands.values()].filter(awaitsOwner).map((command) => {
					const agent = memberDisplayName(memberById, command.agentId);
					const owner = memberDisplayName(memberById, command.ownerId);
					return (
						<p key={command.id}>
							{t(
								`${agent} 等 ${owner} 批准命令`,
								`${agent} awaits ${owner}’s approval`,
							)}
						</p>
					);
				})}
			</div>
			<div
				ref={scroll.scroller}
				className="timeline"
				data-last-seq={state.lastSeq}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Keep keyboard scrolling available even when the visible rows have no controls.
				tabIndex={0}
				onScroll={scroll.onScroll}
				onKeyDown={scroll.onKeyDown}
				role="log"
				aria-label={t("交付动态", "Delivery activity")}
			>
				<div className="column timeline-column">
					{delivery.brief !== "" && (
						<section
							className="brief"
							aria-label={t("交付说明", "Delivery brief")}
						>
							<h2 className="brief-label">{t("交付说明", "Delivery brief")}</h2>
							<MessageBody body={delivery.brief} mentioned={[]} typed />
						</section>
					)}
					<div
						className="timeline-feed"
						ref={scroll.feed}
						style={{ paddingBottom: scroll.after }}
					>
						{scroll.rows.map(({ entry, key, before }) => (
							<div
								key={key}
								className="timeline-row"
								tabIndex={-1}
								data-row={key}
								data-trigger-id={
									entry.kind === "group" ? entry.messageId : undefined
								}
								style={
									{
										marginTop: before,
										"--row-height": `${scroll.heights.get(key) ?? 72}px`,
									} as CSSProperties
								}
							>
								<TimelineEntry
									{...room}
									entry={entry}
									watchesByAsker={watchesByAsker}
									asks={asks}
									ownsMachine={ownsMachine}
								/>
							</div>
						))}
					</div>
				</div>
			</div>
			{unseen !== null && (
				<button type="button" className="new-pill" onClick={scroll.showUnseen}>
					{unseen !== "result" && <ArrowDownIcon />}
					{unseen === "result"
						? t("查看结果", "View result")
						: unseen === "message"
							? t("新消息", "New messages")
							: t("新动态", "New activity")}
				</button>
			)}
		</div>
	);
};
