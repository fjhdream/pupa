import type { Options } from "react-markdown";

const textLimit = 128 * 1024;
const markdownLimit = 32 * 1024;

export const proofMarkdown: Options = {
	urlTransform: () => null,
	components: {
		a: ({ children }) => children,
		img: ({ alt }) => alt,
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
