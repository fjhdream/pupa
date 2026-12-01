import { z } from "zod";
import type { AgentModel } from "./events.ts";
import { ImageId } from "./ids.ts";

export const imageLimits = {
	maxCount: 10,
	maxBytes: 10 * 1024 * 1024,
} as const;

export const imagesSince = "1.6.0";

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

const vision = {
	"claude-opus-5-5": true,
	"claude-sonnet-5-5": true,
	"claude-haiku-5-5": true,
	"claude-fable-5-2": true,
	"gpt-6.2-sol": true,
	"gpt-6.1-sol": true,
	"gpt-6.1-terra": true,
	"gpt-6-sol": true,
	"gpt-6-luna": true,
	"grok-4.7": true,
	"grok-4.6": true,
	"grok-4.5": true,
	"composer-2.5": false,
	"gemini-4-hydrogen": false,
	"gemini-4-carbon": false,
	"gemini-4-neon": false,
	"gemini-pro-orchestrator": false,
} as const satisfies Record<AgentModel, boolean>;

export const seesImages = (model: AgentModel): boolean => vision[model];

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

const percentDecoded = (header: string): string => {
	try {
		return decodeURIComponent(header);
	} catch (error) {
		if (error instanceof URIError) return header;
		throw error;
	}
};

export const imageNameFromHeader = (header: string | undefined): string =>
	cleanImageName(header === undefined ? undefined : percentDecoded(header));

export const imageSentences = {
	type: (name: string) =>
		`「${name}」不是现在能添加的格式。请使用 JPEG、PNG、GIF 或 WebP 图片。`,
	size: (name: string) => `「${name}」超过 10 MB，没有添加。`,
	failed: (name: string) => `「${name}」没有添加成功，请再试一次。`,
	count: "一次最多添加 10 张图片，多出来的没有加入。",
	model: (displayName: string) =>
		`「${displayName}」用的模型不支持图片，这条没有发出去。请去掉图片，或改用一个支持图片的 Agent。`,
	antigravity:
		"Antigravity CLI 的非交互模式目前不能接收图片，这条没有发出去。请去掉图片，或改用一个能接收图片的 Agent。",
	machine: (machineName: string) =>
		`「${machineName}」上的机器程序还不能把图片交给 Agent。请先更新那台电脑上的 Pupa，再发送。`,
};
