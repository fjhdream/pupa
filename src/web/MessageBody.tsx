import Markdown from "react-markdown";
import type { Member } from "../shared/events.ts";
import { markdownOptions } from "./markdown.ts";

export const MessageBody = ({
	body,
	mentioned,
}: {
	body: string;
	mentioned: readonly Member[];
}) => (
	<div className="prose">
		<Markdown {...markdownOptions(mentioned)}>{body}</Markdown>
	</div>
);
