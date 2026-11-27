import { createElement } from "react";
import type { Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Member } from "../../packages/contract/src/events.ts";
import { findMentions } from "../../packages/contract/src/mentions.ts";

type TreeNode = {
	type: string;
	value?: unknown;
	children?: TreeNode[];
	data?: object;
};

const opaque = new Set(["link", "linkReference", "inlineCode", "code", "html"]);

const chip = (member: Member, written: string): TreeNode => ({
	type: "text",
	value: written,
	data: {
		hName: "span",
		hProperties: {
			className: ["mention", `mention-${member.kind}`],
			title: `${member.displayName} · @${member.handle}`,
		},
	},
});

const splitText = (
	node: TreeNode,
	text: string,
	members: readonly Member[],
): TreeNode[] => {
	const mentions = findMentions(text, members);
	if (mentions.length === 0) return [node];
	const pieces: TreeNode[] = [];
	let cursor = 0;
	for (const { start, end, member } of mentions) {
		if (start > cursor) {
			pieces.push({ type: "text", value: text.slice(cursor, start) });
		}
		pieces.push(chip(member, text.slice(start, end)));
		cursor = end;
	}
	if (cursor < text.length) {
		pieces.push({ type: "text", value: text.slice(cursor) });
	}
	return pieces;
};

const chipMentions = (node: TreeNode, members: readonly Member[]): void => {
	if (node.children === undefined || opaque.has(node.type)) return;
	node.children = node.children.flatMap((child) => {
		if (child.type === "text" && typeof child.value === "string") {
			return splitText(child, child.value, members);
		}
		chipMentions(child, members);
		return [child];
	});
};

const keepLineBreaks = (node: TreeNode): void => {
	if (node.children === undefined || opaque.has(node.type)) return;
	node.children = node.children.flatMap((child) => {
		if (child.type === "text" && typeof child.value === "string") {
			return child.value
				.split("\n")
				.flatMap((line, index): TreeNode[] =>
					index === 0
						? [{ type: "text", value: line }]
						: [{ type: "break" }, { type: "text", value: line }],
				);
		}
		keepLineBreaks(child);
		return [child];
	});
};

export const markdownOptions = (
	mentioned: readonly Member[],
	{ typed }: { typed: boolean },
): Omit<Options, "children"> => ({
	remarkPlugins: [
		remarkGfm,
		() => (tree: TreeNode) => {
			if (typed) keepLineBreaks(tree);
			chipMentions(tree, mentioned);
		},
	],
	components: {
		a: ({ node: _node, ...props }) =>
			createElement("a", { ...props, target: "_blank", rel: "noreferrer" }),
		img: ({ src, alt }) => {
			const href = typeof src === "string" ? src : undefined;
			return createElement(
				"a",
				{ href, target: "_blank", rel: "noreferrer" },
				alt || href,
			);
		},
		table: ({ node: _node, ...props }) =>
			createElement(
				"div",
				{ className: "table-scroll" },
				createElement("table", props),
			),
	},
});
