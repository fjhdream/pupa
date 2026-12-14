import type {
	AgentModel,
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	RunnerKind,
} from "./events.ts";
import {
	type AttachmentModality,
	attachmentLimits,
	imageSentences,
	imagesOf,
	type MessageImage,
	modalityOf,
} from "./images.ts";
import type { RoomState } from "./room.ts";
import type { Sha256 } from "./workspaces.ts";

const MiB = 1024 * 1024;

export const inlineTextThresholdBytes = 32 * 1024;
export const chatAssetsSubdir = "chat-assets";

export type RunnerTransport = "claude-stream-json" | "codex-exec" | "acp-stdio";

export type RunnerCapability = {
	readonly transport: RunnerTransport;
	readonly nativeModalities: readonly AttachmentModality[];
	readonly maxInlineBytes: Readonly<
		Partial<Record<AttachmentModality, number>>
	>;
	readonly inlineTextThresholdBytes: number;
	readonly prefersWorkspaceLinkFor?: readonly AttachmentModality[];
};

const claudeCapability: RunnerCapability = {
	transport: "claude-stream-json",
	nativeModalities: ["image", "pdf", "text"],
	maxInlineBytes: {
		image: 10 * MiB,
		pdf: 10 * MiB,
		text: 2 * MiB,
	},
	inlineTextThresholdBytes,
};

const codexCapability: RunnerCapability = {
	transport: "codex-exec",
	nativeModalities: ["image"],
	maxInlineBytes: {
		image: 10 * MiB,
	},
	inlineTextThresholdBytes: 0,
};

const grokCapability: RunnerCapability = {
	transport: "acp-stdio",
	nativeModalities: ["image", "pdf", "text"],
	maxInlineBytes: {
		image: 10 * MiB,
		pdf: 20 * MiB,
		text: 2 * MiB,
	},
	inlineTextThresholdBytes,
	prefersWorkspaceLinkFor: ["pdf"],
};

const composerCapability: RunnerCapability = {
	transport: "acp-stdio",
	nativeModalities: [],
	maxInlineBytes: {},
	inlineTextThresholdBytes: 0,
};

const antigravityGeminiCapability: RunnerCapability = {
	transport: "acp-stdio",
	nativeModalities: ["image", "pdf", "audio", "video", "text"],
	maxInlineBytes: {
		image: 10 * MiB,
		pdf: 20 * MiB,
		audio: 20 * MiB,
		video: 20 * MiB,
		text: 2 * MiB,
	},
	inlineTextThresholdBytes,
};

const antigravityClaudeCapability: RunnerCapability = {
	transport: "acp-stdio",
	nativeModalities: ["image", "pdf", "video", "text"],
	maxInlineBytes: {
		image: 10 * MiB,
		pdf: 20 * MiB,
		video: 20 * MiB,
		text: 2 * MiB,
	},
	inlineTextThresholdBytes,
};

const emptyCapability: RunnerCapability = {
	transport: "acp-stdio",
	nativeModalities: [],
	maxInlineBytes: {},
	inlineTextThresholdBytes: 0,
};

export const capabilityByRunner = {
	"claude-code": {
		"claude-opus-5-5": claudeCapability,
		"claude-sonnet-5-5": claudeCapability,
		"claude-haiku-5-5": claudeCapability,
		"claude-fable-5-2": claudeCapability,
	} satisfies Record<ClaudeModel, RunnerCapability>,
	codex: {
		"gpt-6.2-sol": codexCapability,
		"gpt-6.1-sol": codexCapability,
		"gpt-6.1-terra": codexCapability,
		"gpt-6-sol": codexCapability,
		"gpt-6-luna": codexCapability,
	} satisfies Record<CodexModel, RunnerCapability>,
	cursor: {
		"grok-4.7": grokCapability,
		"grok-4.6": grokCapability,
		"grok-4.5": grokCapability,
		"composer-2.5": composerCapability,
	} satisfies Record<CursorModel, RunnerCapability>,
	antigravity: {
		"gemini-4-hydrogen": antigravityGeminiCapability,
		"gemini-4-carbon": antigravityGeminiCapability,
		"gemini-4-neon": antigravityGeminiCapability,
		"gemini-pro-orchestrator": antigravityGeminiCapability,
		"claude-opus-5-5": antigravityClaudeCapability,
		"claude-sonnet-5-5": antigravityClaudeCapability,
	} satisfies Record<AntigravityModel, RunnerCapability>,
} as const;

export const capabilityFor = (
	runner: RunnerKind,
	model: AgentModel,
): RunnerCapability => {
	const table: Readonly<Record<string, RunnerCapability>> =
		capabilityByRunner[runner];
	return table[model] ?? emptyCapability;
};

const maxSegmentChars = 120;

const safeChatAssetBasename = (rawName: string, maxChars: number): string => {
	let cleaned = "";
	for (const ch of rawName) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f || ch === "/" || ch === "\\") continue;
		cleaned += ch;
	}
	cleaned = cleaned
		.replace(/\.{2,}/g, "")
		.replace(/\s+/g, " ")
		.trim();
	cleaned = cleaned.replace(/^\.+|\.+$/g, "").trim();
	if (cleaned === "" || cleaned === "." || cleaned === "..") {
		cleaned = "file";
	}
	const chars = [...cleaned];
	if (chars.length <= maxChars) return cleaned;
	const dot = cleaned.lastIndexOf(".");
	const ext = dot > 0 ? cleaned.slice(dot) : "";
	const extChars = [...ext];
	if (
		extChars.length > 0 &&
		extChars.length <= 16 &&
		maxChars > extChars.length
	) {
		const stemBudget = maxChars - extChars.length;
		const stem = [...cleaned.slice(0, dot)]
			.slice(0, stemBudget)
			.join("")
			.trim();
		if (stem !== "") return `${stem}${ext}`;
	}
	return chars.slice(0, Math.max(1, maxChars)).join("").trim() || "file";
};

export const chatAssetStagePath = (att: {
	id: string;
	name: string;
}): string => {
	const safeId = att.id.replace(/[^a-zA-Z0-9_-]/g, "") || "asset";
	const nameBudget = Math.max(1, maxSegmentChars - safeId.length - 1);
	const base = safeChatAssetBasename(att.name, nameBudget);
	return `${chatAssetsSubdir}/${safeId}-${base}`;
};

export const chatAssetWorkspacePath = (att: {
	id: string;
	name: string;
}): string => `inbox/${chatAssetStagePath(att)}`;

export const isChatAssetInboxPath = (relPath: string): boolean =>
	relPath === chatAssetsSubdir || relPath.startsWith(`${chatAssetsSubdir}/`);

export const formatAssetTranscriptRef = (
	att: Pick<MessageImage, "id" | "name" | "mediaType" | "bytes">,
	options?: { inline?: boolean },
): string => {
	const label = att.name.replace(/[\r\n\0]/g, " ").trim() || "file";
	if (options?.inline === true) {
		return `[asset:${att.id} ${label}, ${att.mediaType}, ${att.bytes} bytes (attached natively)]`;
	}
	return `[asset:${att.id} ${label}, ${att.mediaType}, ${att.bytes} bytes -> ${chatAssetWorkspacePath(att)}]`;
};

export type AttachmentDescriptor = Pick<
	MessageImage,
	"name" | "mediaType" | "bytes"
> & { id: string; sha256?: Sha256 };

export type PlannedAttachmentDelivery<
	T extends AttachmentDescriptor = AttachmentDescriptor,
> =
	| { kind: "native-inline"; attachment: T }
	| {
			kind: "native-link";
			attachment: T;
			stagePath: string;
			workspacePath: string;
	  }
	| {
			kind: "workspace-staged";
			attachment: T;
			stagePath: string;
			workspacePath: string;
			reason: "large-text" | "history";
	  }
	| {
			kind: "blocked";
			attachment: T;
			reason: "unsupported-modality" | "over-inline-cap";
			modality: AttachmentModality;
			maxBytes?: number;
	  };

export type AttachmentDeliveryPlan<
	T extends AttachmentDescriptor = AttachmentDescriptor,
> = {
	deliveries: PlannedAttachmentDelivery<T>[];
	nativeInline: Extract<
		PlannedAttachmentDelivery<T>,
		{ kind: "native-inline" }
	>[];
	nativeLink: Extract<PlannedAttachmentDelivery<T>, { kind: "native-link" }>[];
	workspaceStaged: Extract<
		PlannedAttachmentDelivery<T>,
		{ kind: "workspace-staged" }
	>[];
	blocked: Extract<PlannedAttachmentDelivery<T>, { kind: "blocked" }>[];
};

export const planAttachmentDelivery = <T extends AttachmentDescriptor>({
	runner,
	model,
	trigger,
	history = [],
}: {
	runner: RunnerKind;
	model: AgentModel;
	trigger: readonly T[];
	history?: readonly T[];
}): AttachmentDeliveryPlan<T> => {
	const cap = capabilityFor(runner, model);
	const deliveries: PlannedAttachmentDelivery<T>[] = [];
	const nativeInline: Extract<
		PlannedAttachmentDelivery<T>,
		{ kind: "native-inline" }
	>[] = [];
	const nativeLink: Extract<
		PlannedAttachmentDelivery<T>,
		{ kind: "native-link" }
	>[] = [];
	const workspaceStaged: Extract<
		PlannedAttachmentDelivery<T>,
		{ kind: "workspace-staged" }
	>[] = [];
	const blocked: Extract<PlannedAttachmentDelivery<T>, { kind: "blocked" }>[] =
		[];
	const triggerIds = new Set<string>();

	for (const attachment of trigger) {
		triggerIds.add(attachment.id);
		const modality = modalityOf(attachment.mediaType);
		if (!cap.nativeModalities.includes(modality)) {
			const entry: Extract<
				PlannedAttachmentDelivery<T>,
				{ kind: "blocked" }
			> = {
				kind: "blocked",
				attachment,
				reason: "unsupported-modality",
				modality,
			};
			deliveries.push(entry);
			blocked.push(entry);
			continue;
		}
		const capBytes = cap.maxInlineBytes[modality];
		if (capBytes !== undefined && attachment.bytes > capBytes) {
			const entry: Extract<
				PlannedAttachmentDelivery<T>,
				{ kind: "blocked" }
			> = {
				kind: "blocked",
				attachment,
				reason: "over-inline-cap",
				modality,
				maxBytes: capBytes,
			};
			deliveries.push(entry);
			blocked.push(entry);
			continue;
		}
		if (
			modality === "text" &&
			attachment.bytes > cap.inlineTextThresholdBytes
		) {
			const stagePath = chatAssetStagePath(attachment);
			const entry: Extract<
				PlannedAttachmentDelivery<T>,
				{ kind: "workspace-staged" }
			> = {
				kind: "workspace-staged",
				attachment,
				stagePath,
				workspacePath: `inbox/${stagePath}`,
				reason: "large-text",
			};
			deliveries.push(entry);
			workspaceStaged.push(entry);
			continue;
		}
		if (cap.prefersWorkspaceLinkFor?.includes(modality)) {
			const stagePath = chatAssetStagePath(attachment);
			const entry: Extract<
				PlannedAttachmentDelivery<T>,
				{ kind: "native-link" }
			> = {
				kind: "native-link",
				attachment,
				stagePath,
				workspacePath: `inbox/${stagePath}`,
			};
			deliveries.push(entry);
			nativeLink.push(entry);
			continue;
		}
		const entry: Extract<
			PlannedAttachmentDelivery<T>,
			{ kind: "native-inline" }
		> = {
			kind: "native-inline",
			attachment,
		};
		deliveries.push(entry);
		nativeInline.push(entry);
	}

	const seenHistory = new Set<string>(triggerIds);
	for (const attachment of history) {
		if (seenHistory.has(attachment.id)) continue;
		seenHistory.add(attachment.id);
		const stagePath = chatAssetStagePath(attachment);
		const entry: Extract<
			PlannedAttachmentDelivery<T>,
			{ kind: "workspace-staged" }
		> = {
			kind: "workspace-staged",
			attachment,
			stagePath,
			workspacePath: `inbox/${stagePath}`,
			reason: "history",
		};
		deliveries.push(entry);
		workspaceStaged.push(entry);
	}

	return {
		deliveries,
		nativeInline,
		nativeLink,
		workspaceStaged,
		blocked,
	};
};

export const firstBlockedDelivery = <T extends AttachmentDescriptor>({
	runner,
	model,
	trigger,
}: {
	runner: RunnerKind;
	model: AgentModel;
	trigger: readonly T[];
}): Extract<PlannedAttachmentDelivery<T>, { kind: "blocked" }> | undefined =>
	planAttachmentDelivery({ runner, model, trigger }).blocked[0];

export const blockedDeliverySentence = (
	displayName: string,
	blocked: Extract<PlannedAttachmentDelivery, { kind: "blocked" }>,
): string => {
	if (blocked.reason === "over-inline-cap") {
		return imageSentences.overRunnerCap(
			displayName,
			blocked.modality,
			blocked.maxBytes ?? attachmentLimits.maxBytes,
		);
	}
	return blocked.modality === "image"
		? imageSentences.model(displayName)
		: imageSentences.modality(displayName, blocked.modality);
};

export const roomChatAssets = (
	state: Pick<RoomState, "items">,
	excludeIds: ReadonlySet<string>,
	limit = 100,
): MessageImage[] => {
	const collected: MessageImage[] = [];
	const seen = new Set<string>(excludeIds);
	for (
		let i = state.items.length - 1;
		i >= 0 && collected.length < limit;
		i -= 1
	) {
		const item = state.items[i];
		if (item?.kind !== "message") continue;
		const attached = imagesOf(item.message);
		for (
			let j = attached.length - 1;
			j >= 0 && collected.length < limit;
			j -= 1
		) {
			const asset = attached[j];
			if (asset === undefined || seen.has(asset.id)) continue;
			seen.add(asset.id);
			collected.push(asset);
		}
	}
	return collected;
};
