import type { Options } from "react-markdown";
import { t } from "../../i18n.ts";

const textLimit = 128 * 1024;
const markdownLimit = 32 * 1024;

// Render destinations as text before Markdown normalizes paths into encoded URLs.
type Handlers = NonNullable<
	NonNullable<Options["remarkRehypeOptions"]>["handlers"]
>;
const wbr = {
	type: "element" as const,
	tagName: "wbr",
	properties: {},
	children: [],
};
// Conversion state is unique to each render, even when options are shared.
const destinationLengths = new WeakMap<object, number>();
// Keep punctuation with the original prose; collect addresses at the paragraph end.
type Conversion = Parameters<NonNullable<Handlers["paragraph"]>>[0];
const notes = new WeakMap<Conversion, ReturnType<Conversion["all"]>>();
const paragraph: Handlers["paragraph"] = (state, node) => {
	const entries: ReturnType<Conversion["all"]> = [];
	if (node.children.length > 1) notes.set(state, entries);
	const children = state.all(node);
	notes.delete(state);
	return {
		type: "element",
		tagName: "p",
		properties: {},
		children: [...children, ...entries],
	};
};
const staticReference: Handlers["link"] = (state, node) => {
	const image = node.type === "image" || node.type === "imageReference";
	const url: string | undefined =
		node.url ?? state.definitionById.get(node.identifier.toUpperCase())?.url;
	const total = (destinationLengths.get(state) ?? 0) + (url?.length ?? 0);
	if (total > markdownLimit) {
		throw new RangeError(
			t("引用地址总长度超限", "Combined link length exceeds the limit"),
		);
	}
	destinationLengths.set(state, total);
	const text = image
		? [{ type: "text" as const, value: node.alt ?? "" }]
		: state.all(node);
	const entries = notes.get(state);
	const marker = entries ? String(entries.length + 1) : "";
	const reference = {
		type: "element" as const,
		tagName: "span",
		properties: { className: ["proof-reference"] },
		children: [
			{
				type: "element" as const,
				tagName: "small",
				properties: {},
				children: [
					{
						type: "text" as const,
						value: (image ? t("图片", "Image") : t("链接", "Link")) + marker,
					},
				],
			},
			...(entries ? [] : text),
			{ type: "text" as const, value: " " },
			{
				type: "element" as const,
				tagName: "bdi",
				properties: { dir: "ltr" },
				children: (url || t("（空地址）", "(Empty address)"))
					.split(/(?<=\/)(?!\/)/)
					.flatMap((value, index) => [
						...(index ? [wbr] : []),
						{ type: "text" as const, value },
					]),
			},
		],
	};
	if (!entries) return reference;
	entries.push(reference);
	return [
		...text,
		{
			type: "element",
			tagName: "sup",
			properties: {},
			children: [{ type: "text", value: marker }],
		},
	];
};

export const proofMarkdown: Options = {
	urlTransform: () => null,
	remarkRehypeOptions: {
		handlers: {
			paragraph,
			link: staticReference,
			linkReference: staticReference,
			image: staticReference,
			imageReference: staticReference,
		},
	},
};

export type Preview =
	| { text: string; format: "text" | "markdown" | "oversized" }
	| { message: string };

const unsupported = {
	get message() {
		return t(
			"暂不支持预览此文件，请下载后查看。",
			"No preview, download to view.",
		);
	},
};

export function proofFormat(name: string, mediaType: string, bytes: number) {
	if (bytes > textLimit) {
		return {
			get message() {
				return t(
					"文件超过 128 KB，请下载后查看。",
					"Over 128 KB, download to view.",
				);
			},
		};
	}
	const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase();
	const markdown =
		mime === "text/markdown" ||
		mime === "text/x-markdown" ||
		/\.(md|markdown)$/i.test(name);
	if (
		!markdown &&
		mime !== "text/plain" &&
		mime !== "text/csv" &&
		mime !== "application/json" &&
		!/\.(txt|csv|json|log)$/i.test(name)
	) {
		return unsupported;
	}
	if (bytes === 0) {
		return {
			get message() {
				return t("文件为空。", "This file is empty.");
			},
		};
	}

	return { markdown };
}

export async function loadProof(
	url: string,
	name: string,
	mediaType: string,
	bytes: number,
	signal: AbortSignal,
): Promise<Preview> {
	const format = proofFormat(name, mediaType, bytes);
	if ("message" in format) return format;
	const response = await fetch(url, {
		mode: "same-origin",
		redirect: "error",
		cache: "no-store",
		signal,
	});
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error(t("无法读取文件", "Unable to read file"));
	}

	// Bound the decoded response even when Content-Length is missing or incorrect.
	const data = new Uint8Array(bytes);
	const reader = response.body.getReader();
	let offset = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (offset + value.byteLength > data.length) {
			await reader.cancel();
			return unsupported;
		}
		data.set(value, offset);
		offset += value.byteLength;
	}
	if (offset !== bytes) return unsupported;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		return unsupported;
	}
	if (/[^\P{Cc}\t\n\r]/u.test(text)) return unsupported;
	return {
		text,
		format: !format.markdown
			? "text"
			: bytes > markdownLimit
				? "oversized"
				: "markdown",
	};
}
