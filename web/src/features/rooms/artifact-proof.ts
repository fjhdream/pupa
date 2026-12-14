import type { Options } from "react-markdown";

const textLimit = 128 * 1024;
const markdownLimit = 32 * 1024;

// Render destinations as text before Markdown normalizes paths into encoded URLs.
type Handlers = NonNullable<
	NonNullable<Options["remarkRehypeOptions"]>["handlers"]
>;
// Conversion state is unique to each render, even when options are shared.
const destinationLengths = new WeakMap<object, number>();
const staticReference: Handlers["link"] = (state, node) => {
	const image = node.type === "image" || node.type === "imageReference";
	const url =
		node.url ?? state.definitionById.get(node.identifier.toUpperCase())?.url;
	const total = (destinationLengths.get(state) ?? 0) + (url?.length ?? 0);
	if (total > markdownLimit) throw new RangeError("引用地址总长度超限");
	destinationLengths.set(state, total);
	return {
		type: "element",
		tagName: "span",
		properties: { className: ["proof-reference"] },
		children: [
			{ type: "text", value: image ? "〔图片〕" : "〔链接〕" },
			...(image
				? [{ type: "text" as const, value: node.alt ?? "" }]
				: state.all(node)),
			{ type: "text", value: " " },
			{
				type: "element",
				tagName: "bdi",
				properties: { dir: "ltr" },
				children: [{ type: "text", value: url || "（空地址）" }],
			},
		],
	};
};

export const proofMarkdown: Options = {
	urlTransform: () => null,
	remarkRehypeOptions: {
		handlers: {
			link: staticReference,
			linkReference: staticReference,
			image: staticReference,
			imageReference: staticReference,
		},
	},
};

export type Preview = { text: string; markdown: boolean } | { message: string };

const unsupported = { message: "暂不支持预览此文件，请下载后查看。" };

export async function loadProof(
	url: string,
	name: string,
	mediaType: string,
	bytes: number,
	signal: AbortSignal,
): Promise<Preview> {
	if (bytes > textLimit) return { message: "文件超过 128 KB，请下载后查看。" };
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
	)
		return unsupported;
	if (bytes === 0) return { message: "文件为空。" };

	const response = await fetch(url, {
		mode: "same-origin",
		redirect: "error",
		cache: "no-store",
		signal,
	});
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error("无法读取文件");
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
	return { text, markdown: markdown && bytes <= markdownLimit };
}
