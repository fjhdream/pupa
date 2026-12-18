import {
	type AttachmentModality,
	imageLimits,
	imageSentences as zh,
} from "@pupa/contract/images.ts";
import { t } from "./i18n.ts";

const formats: Record<AttachmentModality, string> = {
	image: "images",
	audio: "audio files",
	video: "videos",
	pdf: "PDFs",
	text: "text files",
};

export const imageSentences = {
	type: (name: string) =>
		t(
			zh.type(name),
			`“${name}” is not supported. Choose an image, PDF, audio, video or text file (TXT, Markdown, CSV or JSON).`,
		),
	sizeWithArtifactsHint: (
		name: string,
		maxBytes: number = imageLimits.maxBytes,
	) =>
		t(
			zh.sizeWithArtifactsHint(name, maxBytes),
			`“${name}” exceeds the ${maxBytes / 1024 ** 2} MB message limit. Upload it in Deliverables instead.`,
		),
	get count() {
		return t(
			zh.count,
			"You can attach up to 10 files at once. The extra files were skipped.",
		);
	},
	model: (name: string) =>
		t(
			zh.model(name),
			`Message not sent. The model used by “${name}” cannot process images. Remove them or choose an agent that supports images.`,
		),
	modality: (name: string, modality: AttachmentModality) =>
		t(
			zh.modality(name, modality),
			`Message not sent. “${name}” does not support ${formats[modality]}. Remove them or choose a different agent.`,
		),
	overRunnerCap: (
		name: string,
		modality: AttachmentModality,
		maxBytes: number,
	) =>
		t(
			zh.overRunnerCap(name, modality, maxBytes),
			`Message not sent. “${name}” accepts ${formats[modality]} up to ${maxBytes / 1024 ** 2} MB. Remove larger files or upload them in Deliverables.`,
		),
};
