import { memo } from "react";
import type { Member } from "../../packages/contract/src/events.ts";
import type { MemberId } from "../../packages/contract/src/ids.ts";
import { Avatar } from "./Avatar.tsx";
import { clockTime, fullTimestamp } from "./format.ts";
import { MessageBody } from "./MessageBody.tsx";
import type { MessageItem } from "./run-group.ts";

export const Time = ({ at }: { at: string }) => (
	<time className="time" dateTime={at} title={fullTimestamp(at)}>
		{clockTime(at)}
	</time>
);

export const MessageRow = memo(
	({
		item,
		memberById,
		continued,
	}: {
		item: Pick<MessageItem, "at" | "message">;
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
