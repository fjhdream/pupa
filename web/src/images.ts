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
			`“${name}” isn’t supported. Use an image, PDF, audio, video or text file (TXT, Markdown, CSV, JSON).`,
		),
	sizeWithArtifactsHint: (
		name: string,
		maxBytes: number = imageLimits.maxBytes,
	) =>
		t(
			zh.sizeWithArtifactsHint(name, maxBytes),
			`“${name}” exceeds ${maxBytes / 1024 ** 2} MB. Upload it in Deliverables.`,
		),
	get count() {
		return t(zh.count, "Up to 10 files at once. The rest were skipped.");
	},
	model: (name: string) =>
		t(
			zh.model(name),
			`“${name}” can’t process images. Remove them or choose another agent.`,
		),
	modality: (name: string, modality: AttachmentModality) =>
		t(
			zh.modality(name, modality),
			`“${name}” doesn’t support ${formats[modality]}. Remove them or choose another agent.`,
		),
	overRunnerCap: (
		name: string,
		modality: AttachmentModality,
		maxBytes: number,
	) =>
		t(
			zh.overRunnerCap(name, modality, maxBytes),
			`“${name}” accepts ${formats[modality]} up to ${maxBytes / 1024 ** 2} MB. Remove larger files or use Deliverables.`,
		),
};
