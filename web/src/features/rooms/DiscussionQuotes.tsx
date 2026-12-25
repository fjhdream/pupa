import type { MemberId } from "@pupa/contract/ids.ts";
import type { TimelineItem } from "@pupa/contract/room.ts";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../i18n.ts";
import { ChevronIcon } from "../../icons.tsx";
import { Time } from "../../Time.tsx";
import { useMessage } from "./message-pages.ts";

type Post = Extract<TimelineItem, { kind: "message" }>;
const batchSize = 10;

function Quote({ item }: { item: Post }) {
	const { value, retry } = useMessage(item.message);
	return (
		<li tabIndex={-1}>
			<Time at={item.at} />
			{value === undefined ? (
				<span role="status">{t("正在加载消息…", "Loading message…")}</span>
			) : value === null ? (
				<button type="button" className="link-button" onClick={retry}>
					{t("消息加载失败，重试", "Retry loading message")}
				</button>
			) : (
				<>
					{value.body !== "" && <p>{value.body}</p>}
					{value.images?.map((file) => (
						<small key={file.id}>
							{t("附件 ·", "Attachment ·")} {file.name}
						</small>
					))}
				</>
			)}
		</li>
	);
}

export function DiscussionQuotes({
	items,
	memberId,
	upToSeq,
	children,
}: {
	items: readonly TimelineItem[];
	memberId: MemberId;
	upToSeq: number;
	children: ReactNode;
}) {
	const [limit, setLimit] = useState(0);
	const list = useRef<HTMLOListElement>(null);
	useLayoutEffect(() => {
		if (limit > batchSize) {
			const next = list.current?.children.item(limit - batchSize);
			if (next instanceof HTMLElement) next.focus();
		}
	}, [limit]);
	const posts: Post[] = [];
	// Mount only the requested quotes. Each old message can load a history page.
	if (limit > 0) {
		for (const item of items) {
			if (item.seq > upToSeq || posts.length > limit) break;
			if (item.kind === "message" && item.message.authorId === memberId) {
				posts.push(item);
			}
		}
	}
	return (
		<details onToggle={(e) => setLimit(e.currentTarget.open ? batchSize : 0)}>
			<summary className="colophon-contrib-chip">
				{children}
				<ChevronIcon />
			</summary>
			{limit > 0 && (
				<ol ref={list} className="colophon-quotes">
					{posts.slice(0, limit).map((item) => (
						<Quote key={item.message.id} item={item} />
					))}
					{posts.length > limit && (
						<li>
							<button
								type="button"
								className="link-button"
								onClick={() => setLimit(limit + batchSize)}
							>
								{t("查看更多原话", "Show more messages")}
							</button>
						</li>
					)}
				</ol>
			)}
		</details>
	);
}
