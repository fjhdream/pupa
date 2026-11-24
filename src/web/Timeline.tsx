import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Delivery } from "../shared/api.ts";
import type { Member } from "../shared/events.ts";
import type { MemberId } from "../shared/ids.ts";
import type { RoomState, TimelineItem } from "../shared/room.ts";
import { Avatar } from "./Avatar.tsx";
import { clockTime, fullTimestamp } from "./format.ts";
import { ArrowDownIcon, PlusIcon } from "./icons.tsx";
import { modelLabels, runsWhere } from "./labels.ts";
import { MessageBody } from "./MessageBody.tsx";
import { RunCard } from "./RunCard.tsx";

type MessageItem = Extract<TimelineItem, { kind: "message" }>;

const groupWindowMs = 5 * 60_000;
const bottomSlackPx = 32;

const continues = (previous: TimelineItem | undefined, item: MessageItem) =>
	previous?.kind === "message" &&
	previous.message.authorId === item.message.authorId &&
	Date.parse(item.at) - Date.parse(previous.at) < groupWindowMs;

const Time = ({ at }: { at: string }) => (
	<time className="time" dateTime={at} title={fullTimestamp(at)}>
		{clockTime(at)}
	</time>
);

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

const MessageRow = memo(
	({
		item,
		memberById,
		continued,
	}: {
		item: MessageItem;
		memberById: ReadonlyMap<MemberId, Member>;
		continued: boolean;
	}) => {
		const author = memberById.get(item.message.authorId);
		const mentioned = item.message.mentions.flatMap((id) => {
			const member = memberById.get(id);
			return member === undefined ? [] : [member];
		});
		return (
			<article
				className="message"
				data-author={author?.kind ?? "human"}
				data-continued={continued}
			>
				<div className="message-gutter">
					{continued || author === undefined ? (
						<Time at={item.at} />
					) : (
						<Avatar member={author} />
					)}
				</div>
				<div className="message-main">
					{!continued && (
						<header className="message-header">
							<span className="author">
								{author?.displayName ?? "未知成员"}
							</span>
							{author?.kind === "agent" && <span className="badge">Agent</span>}
							<Time at={item.at} />
						</header>
					)}
					<MessageBody
						body={item.message.body}
						mentioned={mentioned}
						typed={author?.kind !== "agent"}
					/>
				</div>
			</article>
		);
	},
);
MessageRow.displayName = "MessageRow";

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
					{state.items.map((item, index) => {
						switch (item.kind) {
							case "joined": {
								const member = memberById.get(item.memberId);
								return member === undefined ? null : (
									<JoinLine key={item.seq} member={member} at={item.at} />
								);
							}
							case "message":
								return (
									<MessageRow
										key={item.seq}
										item={item}
										memberById={memberById}
										continued={continues(state.items[index - 1], item)}
									/>
								);
							case "run": {
								const run = state.runs.get(item.runId);
								return run === undefined ? null : (
									<RunCard
										key={item.seq}
										deliveryId={delivery.id}
										run={run}
										agentName={
											memberById.get(run.agentId)?.displayName ?? "Agent"
										}
									/>
								);
							}
							default: {
								const _exhaustive: never = item;
								return _exhaustive;
							}
						}
					})}
					{loaded && !hasAgent && (
						<section className="callout">
							<h2 className="callout-title">这个交付还没有 Agent</h2>
							<p>
								添加一个 Agent，然后在消息里写{" "}
								<span className="mention mention-agent">@claude</span>{" "}
								这样的提及，就能把工作交给它。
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
