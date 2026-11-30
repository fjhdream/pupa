import { z } from "zod";
import type { AgentModel } from "./events.ts";
import { ImageId } from "./ids.ts";

export const imageLimits = {
	maxCount: 10,
	maxBytes: 10 * 1024 * 1024,
} as const;

// The first machine and page contract that carries image metadata.
export const imageContract = "1.6.0";

export const imageNameHeader = "x-pupa-image-name";

export const ImageMediaType = z.enum([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
]);
export type ImageMediaType = z.infer<typeof ImageMediaType>;

export const MessageImage = z
	.object({
		id: ImageId,
		name: z.string().trim().min(1).max(120),
		mediaType: ImageMediaType,
		bytes: z.number().int().positive().max(imageLimits.maxBytes),
	})
	.strict();
export type MessageImage = z.infer<typeof MessageImage>;

// composer-2.5 has no vision (Cursor staff, 2026-07-02). Every other catalog model accepts images.
export const seesImages = (model: AgentModel): boolean =>
	model !== "composer-2.5";

export const imagesOf = (message: {
	images?: readonly MessageImage[] | undefined;
}): readonly MessageImage[] => message.images ?? [];

export const cleanImageName = (raw: string | undefined): string => {
	const cleaned = [...(raw ?? "").replace(/[\r\n]/g, "").replace(/[/\\]/g, "")]
		.join("")
		.trim();
	const limited = [...cleaned].slice(0, 120).join("");
	return limited === "" ? "图片" : limited;
};

// The page percent-encodes the name so a non-Latin filename survives a header.
export const imageNameFromHeader = (header: string | undefined): string => {
	if (header === undefined) return cleanImageName(undefined);
	let text = header;
	if (text.includes("%")) {
		try {
			text = decodeURIComponent(text);
		} catch {
			// The header was not percent-encoded.
		}
	}
	return cleanImageName(text);
};

export const imageSentences = {
	type: (name: string) =>
		`「${name}」不是现在能添加的格式。请使用 JPEG、PNG、GIF 或 WebP 图片。`,
	size: (name: string) => `「${name}」超过 10 MB，没有添加。`,
	failed: (name: string) => `「${name}」没有添加成功，请再试一次。`,
	count: "一次最多添加 10 张图片，多出来的没有加入。",
	model: (displayName: string) =>
		`「${displayName}」用的模型不支持图片，这条没有发出去。请去掉图片，或改用一个支持图片的 Agent。`,
	machine: (machineName: string) =>
		`「${machineName}」上的机器程序还不能把图片交给 Agent。请先更新那台电脑上的 Pupa，再发送。`,
};
