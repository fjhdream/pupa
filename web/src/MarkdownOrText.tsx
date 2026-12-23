import { nestsTooDeep } from "@pupa/contract/markdown-depth.ts";
import { type ComponentType, PureComponent } from "react";
import Markdown, { type Options } from "react-markdown";

/** Markdown, or `Original` when the text nests too deep to lay out. */
export class MarkdownOrText extends PureComponent<{
	text: string;
	options: Omit<Options, "children">;
	Original: ComponentType<{ text: string }>;
}> {
	override state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	override render() {
		const { text, options, Original } = this.props;
		return this.state.failed || nestsTooDeep(text) ? (
			<Original text={text} />
		) : (
			<Markdown {...options}>{text}</Markdown>
		);
	}
}
