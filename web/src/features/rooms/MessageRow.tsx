import type { Member } from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import { imagesOf } from "@pupa/contract/images.ts";
import { memo } from "react";
import { Avatar } from "../../Avatar.tsx";
import { clockTime, fullTimestamp } from "../../format.ts";
import { MessageBody } from "./MessageBody.tsx";
import { MessageImages } from "./MessageImages.tsx";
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
		deliveryId,
	}: {
		item: Pick<MessageItem, "at" | "message">;
		memberById: ReadonlyMap<MemberId, Member>;
		continued: boolean;
		deliveryId?: DeliveryId;
	}) => {
		const author = memberById.get(item.message.authorId);
		const images = imagesOf(item.message);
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
					{item.message.body !== "" && (
						<MessageBody
							body={item.message.body}
							mentioned={mentioned}
							typed={author?.kind !== "agent"}
						/>
					)}
					{deliveryId !== undefined && images.length > 0 && (
						<MessageImages deliveryId={deliveryId} images={images} />
					)}
				</div>
			</article>
		);
	},
);
MessageRow.displayName = "MessageRow";
