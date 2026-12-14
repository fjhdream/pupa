import { z } from "zod";
import type { AgentModel, RunnerKind } from "./events.ts";
import { ImageId } from "./ids.ts";
import { compareVersions, type Version, version } from "./version.ts";
import { Sha256 } from "./workspaces.ts";

export const imageLimits = {
	maxCount: 10,
	maxBytes: 10 * 1024 * 1024,
} as const;

export const imagesSince = "1.6.0";
export const multimodalSince = "2.2.0";
export const deliveryPlanSince = "2.2.0";

export const imageNameHeader = "x-pupa-image-name";

export const AttachmentModality = z.enum([
	"image",
	"pdf",
	"audio",
	"video",
	"text",
]);
export type AttachmentModality = z.infer<typeof AttachmentModality>;

export const ImageMediaType = z.enum([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
]);
export type ImageMediaType = z.infer<typeof ImageMediaType>;

export const PdfMediaType = z.enum(["application/pdf"]);
export type PdfMediaType = z.infer<typeof PdfMediaType>;

export const AudioMediaType = z.enum([
	"audio/wav",
	"audio/mpeg",
	"audio/ogg",
	"audio/mp4",
	"audio/flac",
	"audio/aac",
	"audio/webm",
]);
export type AudioMediaType = z.infer<typeof AudioMediaType>;

export const VideoMediaType = z.enum([
	"video/mp4",
	"video/webm",
	"video/quicktime",
]);
export type VideoMediaType = z.infer<typeof VideoMediaType>;

export const TextDocumentMediaType = z.enum([
	"text/plain",
	"text/markdown",
	"text/csv",
	"application/json",
]);
export type TextDocumentMediaType = z.infer<typeof TextDocumentMediaType>;

export const AttachmentMediaType = z.enum([
	...ImageMediaType.options,
	...PdfMediaType.options,
	...AudioMediaType.options,
	...VideoMediaType.options,
	...TextDocumentMediaType.options,
]);
export type AttachmentMediaType = z.infer<typeof AttachmentMediaType>;

export const attachmentLimits = {
	maxCount: 10,
	maxBytes: 20 * 1024 * 1024,
	maxBytesByModality: {
		image: 10 * 1024 * 1024,
		pdf: 20 * 1024 * 1024,
		audio: 20 * 1024 * 1024,
		video: 20 * 1024 * 1024,
		text: 2 * 1024 * 1024,
	},
} as const satisfies {
	maxCount: number;
	maxBytes: number;
	maxBytesByModality: Record<AttachmentModality, number>;
};

export const modalityOf = (
	mediaType: AttachmentMediaType,
): AttachmentModality => {
	switch (mediaType) {
		case "image/jpeg":
		case "image/png":
		case "image/gif":
		case "image/webp":
			return "image";
		case "application/pdf":
			return "pdf";
		case "audio/wav":
		case "audio/mpeg":
		case "audio/ogg":
		case "audio/mp4":
		case "audio/flac":
		case "audio/aac":
		case "audio/webm":
			return "audio";
		case "video/mp4":
		case "video/webm":
		case "video/quicktime":
			return "video";
		case "text/plain":
		case "text/markdown":
		case "text/csv":
		case "application/json":
			return "text";
		default: {
			const _exhaustive: never = mediaType;
			return _exhaustive;
		}
	}
};

export const maxBytesForMediaType = (mediaType: AttachmentMediaType): number =>
	attachmentLimits.maxBytesByModality[modalityOf(mediaType)];

export const isImageMediaType = (
	mediaType: AttachmentMediaType,
): mediaType is ImageMediaType => modalityOf(mediaType) === "image";

const mimeAliases: Readonly<Record<string, AttachmentMediaType>> = {
	"image/jpg": "image/jpeg",
	"audio/mp3": "audio/mpeg",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/x-m4a": "audio/mp4",
	"audio/m4a": "audio/mp4",
	"text/x-markdown": "text/markdown",
};

const mediaTypeByExtension: Readonly<Record<string, AttachmentMediaType>> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
	pdf: "application/pdf",
	wav: "audio/wav",
	mp3: "audio/mpeg",
	ogg: "audio/ogg",
	m4a: "audio/mp4",
	flac: "audio/flac",
	aac: "audio/aac",
	weba: "audio/webm",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	txt: "text/plain",
	md: "text/markdown",
	markdown: "text/markdown",
	csv: "text/csv",
	json: "application/json",
};

export const normalizeAttachmentMediaType = (
	rawMime: string | undefined,
	fileName?: string,
): AttachmentMediaType | undefined => {
	const cleaned = rawMime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (cleaned !== "" && cleaned !== "application/octet-stream") {
		const aliased = mimeAliases[cleaned] ?? cleaned;
		const parsed = AttachmentMediaType.safeParse(aliased);
		return parsed.success ? parsed.data : undefined;
	}
	if (fileName === undefined) return undefined;
	const dot = fileName.lastIndexOf(".");
	if (dot < 0 || dot === fileName.length - 1) return undefined;
	const extension = fileName.slice(dot + 1).toLowerCase();
	return mediaTypeByExtension[extension];
};

export const attachmentAcceptAttribute = [
	...AttachmentMediaType.options,
	...Object.keys(mediaTypeByExtension).map((ext) => `.${ext}`),
].join(",");

export const MessageImage = z
	.object({
		id: ImageId,
		name: z.string().trim().min(1).max(120),
		mediaType: AttachmentMediaType,
		bytes: z.number().int().positive().max(attachmentLimits.maxBytes),
		sha256: Sha256.optional(),
	})
	.strict()
	.refine((img) => img.bytes <= maxBytesForMediaType(img.mediaType));
export type MessageImage = z.infer<typeof MessageImage>;
export const MessageAttachment = MessageImage;
export type MessageAttachment = MessageImage;

const claudeModalities: readonly AttachmentModality[] = [
	"image",
	"pdf",
	"text",
];
const codexModalities: readonly AttachmentModality[] = ["image"];
const grokModalities: readonly AttachmentModality[] = ["image", "pdf", "text"];
const antigravityGeminiModalities: readonly AttachmentModality[] = [
	"image",
	"pdf",
	"audio",
	"video",
	"text",
];
const antigravityClaudeModalities: readonly AttachmentModality[] = [
	"image",
	"pdf",
	"video",
	"text",
];
const noModalities: readonly AttachmentModality[] = [];

export const modalitiesFor = (
	runner: RunnerKind,
	model: AgentModel,
): readonly AttachmentModality[] => {
	switch (runner) {
		case "claude-code":
			return claudeModalities;
		case "codex":
			return codexModalities;
		case "cursor":
			return model === "composer-2.5" ? noModalities : grokModalities;
		case "antigravity":
			return model.startsWith("claude-")
				? antigravityClaudeModalities
				: antigravityGeminiModalities;
		default: {
			const _exhaustive: never = runner;
			return _exhaustive;
		}
	}
};

export const supportsModality = (
	runner: RunnerKind,
	model: AgentModel,
	modality: AttachmentModality,
): boolean => modalitiesFor(runner, model).includes(modality);

export const unsupportedModalityFor = (
	runner: RunnerKind,
	model: AgentModel,
	mediaTypes: readonly AttachmentMediaType[],
): AttachmentModality | undefined => {
	const supported = modalitiesFor(runner, model);
	for (const mediaType of mediaTypes) {
		const modality = modalityOf(mediaType);
		if (!supported.includes(modality)) return modality;
	}
	return undefined;
};

export const requiresMultimodalContract = (
	runner: RunnerKind,
	mediaTypes: readonly AttachmentMediaType[],
): boolean =>
	mediaTypes.length > 0 &&
	(runner === "antigravity" ||
		mediaTypes.some((mediaType) => modalityOf(mediaType) !== "image"));

export const needsAttachmentVersionCheck = (contract: Version): boolean =>
	compareVersions(contract, version(multimodalSince)) < 0;

export const machineAttachmentBlock = (
	contract: Version | undefined,
	runner: RunnerKind,
	attachments:
		| readonly (AttachmentMediaType | Pick<MessageImage, "mediaType">)[]
		| undefined,
	machineName: string,
): string | undefined => {
	if (attachments === undefined || attachments.length === 0) return undefined;
	const mediaTypes = attachments.map((item) =>
		typeof item === "string" ? item : item.mediaType,
	);
	if (requiresMultimodalContract(runner, mediaTypes)) {
		return contract === undefined ||
			compareVersions(contract, version(multimodalSince)) < 0
			? imageSentences.machineMultimodal(machineName)
			: undefined;
	}
	return contract === undefined ||
		compareVersions(contract, version(imagesSince)) < 0
		? imageSentences.machine(machineName)
		: undefined;
};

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

export const modalityLabels = {
	image: "图片",
	pdf: "PDF",
	audio: "音频",
	video: "视频",
	text: "文本文件",
} as const satisfies Record<AttachmentModality, string>;

const formatLimitMb = (maxBytes: number): string => {
	const mb = maxBytes / (1024 * 1024);
	return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
};

export const imageSentences = {
	type: (name: string) =>
		`「${name}」不是现在能添加的格式。请使用图片、PDF、音频、视频或文本文件（TXT、Markdown、CSV、JSON）。`,
	size: (name: string, maxBytes: number = imageLimits.maxBytes) =>
		`「${name}」超过 ${formatLimitMb(maxBytes)} MB，没有添加。`,
	sizeWithArtifactsHint: (
		name: string,
		maxBytes: number = imageLimits.maxBytes,
	) =>
		`「${name}」超过 ${formatLimitMb(maxBytes)} MB 上限，无法随聊天消息发送。请改用右上角「交付文件」面板上传。`,
	overRunnerCap: (
		displayName: string,
		modality: AttachmentModality,
		maxBytes: number,
	) => {
		const label = modalityLabels[modality];
		return `「${displayName}」对${label}的原生直传上限是 ${formatLimitMb(maxBytes)} MB，这条没有发出去。请去掉超限文件，或改用「交付文件」面板上传。`;
	},
	failed: (name: string) => `「${name}」没有添加成功，请再试一次。`,
	count: "一次最多添加 10 个文件，多出来的没有加入。",
	model: (displayName: string) =>
		`「${displayName}」用的模型不支持图片，这条没有发出去。请去掉图片，或改用一个支持图片的 Agent。`,
	modality: (displayName: string, modality: AttachmentModality) => {
		const label = modalityLabels[modality];
		return `「${displayName}」不支持${label}，这条没有发出去。请去掉${label}，或改用一个支持${label}的 Agent。`;
	},
	antigravity:
		"Antigravity CLI 的非交互模式目前不能接收图片，这条没有发出去。请去掉图片，或改用一个能接收图片的 Agent。",
	machine: (machineName: string) =>
		`「${machineName}」上的机器程序还不能把图片交给 Agent。请先更新那台电脑上的 Pupa，再发送。`,
	machineMultimodal: (machineName: string) =>
		`「${machineName}」上的机器程序还不能把这类文件交给 Agent。请先更新那台电脑上的 Pupa，再发送。`,
};
