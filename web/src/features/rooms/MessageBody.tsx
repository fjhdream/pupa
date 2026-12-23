import type { Member } from "@pupa/contract/events.ts";
import { MarkdownOrText } from "../../MarkdownOrText.tsx";
import { markdownOptions } from "./markdown.ts";

function AsWritten({ text }: { text: string }) {
	return <pre>{text}</pre>;
}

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
		<MarkdownOrText
			text={body}
			options={markdownOptions(mentioned, { typed })}
			Original={AsWritten}
		/>
	</div>
);
