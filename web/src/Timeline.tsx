import type { Member } from "@pupa/contract/events.ts";
import type { MemberId } from "@pupa/contract/ids.ts";
import type { RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDownIcon, BotIcon, PlusIcon } from "./icons.tsx";
import { modelLabels, runsWhere } from "./labels.ts";
import { MessageBody } from "./MessageBody.tsx";
import { MessageRow, Time } from "./MessageRow.tsx";
import { RunGroup } from "./RunCard.tsx";
import { feedEntries, runClockKey, watchLinesByAsker } from "./run-group.ts";

const bottomSlackPx = 32;

const joinText = (member: Member) => {
	switch (member.kind) {
		case "human":
			return `${member.displayName} ${member.role === "owner" ? "创建了交付" : "加入了交付"}`;
		case "agent":
			return `${member.displayName} 加入了交付 · ${modelLabels[member.agent.model]} · ${runsWhere(member.agent.host)}`;
		default: {
			const _exhaustive: never = member;
			return _exhaustive;
		}
	}
};

const JoinLine = ({ member, at }: { member: Member; at: string }) => (
	<p className="join">
		<span>{joinText(member)}</span>
		<Time at={at} />
	</p>
);

export const Timeline = ({
	delivery,
	state,
	memberById,
	followSignal,
	onAddAgent,
}: {
	delivery: Delivery;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	followSignal: number;
	onAddAgent: () => void;
}) => {
	const scroller = useRef<HTMLDivElement>(null);
	const stuck = useRef(true);
	const seenItems = useRef(0);
	const [unseen, setUnseen] = useState(false);

	const jumpToBottom = () => {
		stuck.current = true;
		setUnseen(false);
		scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
	};

	useLayoutEffect(() => {
		const element = scroller.current;
		if (element === null) return;
		const grew = state.items.length > seenItems.current;
		seenItems.current = state.items.length;
		if (stuck.current) element.scrollTop = element.scrollHeight;
		else if (grew) setUnseen(true);
	});

	useEffect(() => {
		const element = scroller.current;
		if (element === null) return;
		const observer = new ResizeObserver(() => {
			if (stuck.current) element.scrollTop = element.scrollHeight;
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (followSignal === 0) return;
		stuck.current = true;
		setUnseen(false);
		scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
	}, [followSignal]);

	const clockKey = runClockKey(state.runs);
	const handleKey = state.members
		.map((member) => `${member.id}\t${member.handle}`)
		.join("\n");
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

	const onScroll = () => {
		const element = scroller.current;
		if (element === null) return;
		stuck.current =
			element.scrollHeight - element.scrollTop - element.clientHeight <
			bottomSlackPx;
		if (stuck.current) setUnseen(false);
	};

	const loaded = state.lastSeq > 0;
	const hasAgent = state.members.some((member) => member.kind === "agent");

	return (
		<div className="timeline-frame">
			<div
				ref={scroller}
				className="timeline"
				onScroll={onScroll}
				role="log"
				aria-label="交付动态"
			>
				<div className="column timeline-column">
					{delivery.brief !== "" && (
						<section className="brief" aria-label="交付说明">
							<h2 className="brief-label">交付说明</h2>
							<MessageBody body={delivery.brief} mentioned={[]} typed />
						</section>
					)}
					{feedEntries(state.items, state.runs).map((entry) => {
						switch (entry.kind) {
							case "joined": {
								const member = memberById.get(entry.memberId);
								return member === undefined ? null : (
									<JoinLine key={entry.seq} member={member} at={entry.at} />
								);
							}
							case "message":
								return (
									<MessageRow
										key={entry.seq}
										item={entry}
										memberById={memberById}
										continued={entry.continued}
									/>
								);
							case "group":
								return (
									<RunGroup
										key={entry.messageId}
										deliveryId={delivery.id}
										runs={entry.runs}
										memberById={memberById}
										watchesByAsker={watchesByAsker}
									/>
								);
							default: {
								const _exhaustive: never = entry;
								return _exhaustive;
							}
						}
					})}
					{loaded && !hasAgent && (
						<section className="callout">
							<span className="empty-glyph" aria-hidden="true">
								<BotIcon />
							</span>
							<h2 className="callout-title">还没有 Agent</h2>
							<p>
								添加后，在消息里写{" "}
								<span className="mention mention-agent">@claude</span>{" "}
								即可交办。
							</p>
							<button
								type="button"
								className="button button-primary"
								onClick={onAddAgent}
							>
								<PlusIcon />
								添加 Agent
							</button>
						</section>
					)}
				</div>
			</div>
			{unseen && (
				<button type="button" className="new-pill" onClick={jumpToBottom}>
					<ArrowDownIcon />
					新消息
				</button>
			)}
		</div>
	);
};
