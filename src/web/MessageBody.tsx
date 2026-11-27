import Markdown from "react-markdown";
import type { Member } from "../../packages/contract/src/events.ts";
import { markdownOptions } from "./markdown.ts";

export const MessageBody = ({
	body,
	mentioned,
	typed,
}: {
	body: string;
	mentioned: readonly Member[];
	typed: boolean;
}) => (
	<div className="prose">
		<Markdown {...markdownOptions(mentioned, { typed })}>{body}</Markdown>
	</div>
);
