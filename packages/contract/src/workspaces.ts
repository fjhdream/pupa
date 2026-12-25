import { z } from "zod";
import {
	ArtifactId,
	ImageId,
	MemberId,
	MessageId,
	RunId,
	WorkspaceId,
} from "./ids.ts";

export const artifactLimits = {
	maxBytes: 100 * 1024 * 1024,
	maxNameChars: 160,
	maxWorkspaceFiles: 2_000,
	maxWorkspaceTotalBytes: 200 * 1024 * 1024,
} as const;

export const artifactNameHeader = "x-pupa-artifact-name";
export const artifactRunHeader = "x-pupa-run-id";
export const artifactWorkspaceHeader = "x-pupa-workspace-id";
export const artifactSummaryHeader = "x-pupa-artifact-summary";
export const workspaceSyncFailurePrefix = "工作区同步失败：";

// Git repositories stay on the computer and never sync, so commits nobody
// pushed are work the room cannot see. `path` is relative to the agent's
// working directory, "." for that directory itself.
export const UnpushedWork = z
	.array(
		z.object({
			path: z.string().min(1).max(400),
			branch: z.string().min(1).max(200),
			commits: z.number().int().positive(),
		}),
	)
	.min(1)
	.max(10);
export type UnpushedWork = z.infer<typeof UnpushedWork>;

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export type Sha256 = z.infer<typeof Sha256>;

export const MountName = z
	.string()
	.trim()
	.toLowerCase()
	.regex(/^[a-z0-9][a-z0-9_-]{0,47}$/)
	.brand<"MountName">();
export type MountName = z.infer<typeof MountName>;

export const MachineMount = z.object({
	name: MountName,
	label: z.string().trim().min(1).max(80),
});
export type MachineMount = z.infer<typeof MachineMount>;

export const SyncMode = z.enum(["auto", "manual"]);
export type SyncMode = z.infer<typeof SyncMode>;

export const SyncDirection = z.enum(["pull", "push", "both"]);
export type SyncDirection = z.infer<typeof SyncDirection>;

// Workspace backing is host-local. Server agents only allow "remote-desk".
// Machine agents may use "remote-desk" (backed by Pupa ObjectStore, synced on
// demand or per-turn) or "host-mount" (a directory explicitly authorized via
// --mount on that machine, never exposing raw paths to the room or other hosts).
export const WorkspaceBacking = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("remote-desk") }),
	z.object({
		kind: z.literal("host-mount"),
		mountName: MountName,
	}),
]);
export type WorkspaceBacking = z.infer<typeof WorkspaceBacking>;

export const AgentWorkspace = z.object({
	id: WorkspaceId,
	backing: WorkspaceBacking,
	syncMode: SyncMode.default("auto"),
});
export type AgentWorkspace = z.infer<typeof AgentWorkspace>;

export const AddAgentWorkspace = z.object({
	backing: WorkspaceBacking,
	syncMode: SyncMode.default("auto"),
});
export type AddAgentWorkspace = z.infer<typeof AddAgentWorkspace>;

export const ArtifactName = z
	.string()
	.trim()
	.min(1)
	.max(artifactLimits.maxNameChars)
	.refine(
		(name) =>
			!name.startsWith("/") &&
			!name.endsWith("/") &&
			!name.includes("\\") &&
			!/[\r\n\0]/.test(name) &&
			name.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".."),
		"must be a clean relative path without .., leading/trailing slash, or backslashes",
	);
export type ArtifactName = z.infer<typeof ArtifactName>;

const sanitizeArtifactPath = (raw: string): string =>
	raw
		.replace(/[\r\n\0]/g, "")
		.replaceAll("\\", "/")
		.split("/")
		.map((seg) => seg.trim())
		.filter((seg) => seg !== "" && seg !== "." && seg !== "..")
		.join("/");

export const cleanArtifactName = (raw: string | undefined): string => {
	const cleaned = sanitizeArtifactPath(raw ?? "");
	const limited = sanitizeArtifactPath(
		[...cleaned].slice(0, artifactLimits.maxNameChars).join(""),
	);
	return limited === "" ? "artifact.bin" : limited;
};

export const artifactNameFromHeader = (header: string | undefined): string => {
	if (header === undefined) return "artifact.bin";
	try {
		return cleanArtifactName(decodeURIComponent(header));
	} catch {
		return cleanArtifactName(header);
	}
};

export const HttpUrl = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.refine((raw) => {
		if (!/^https?:\/\//i.test(raw)) return false;
		const parsed = URL.parse(raw);
		return (
			parsed !== null &&
			(parsed.protocol === "http:" || parsed.protocol === "https:")
		);
	}, "only http(s) URLs allowed");
export type HttpUrl = z.infer<typeof HttpUrl>;

const fileArtifactSource = z.object({
	kind: z.literal("file"),
	mediaType: z.string().trim().min(1).max(160),
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	sha256: Sha256,
});

const codeRefArtifactSource = z.object({
	kind: z.literal("code-ref"),
	provider: z.enum(["github", "gitlab", "git"]),
	repo: z.string().trim().min(1).max(160),
	ref: z.string().trim().min(1).max(120),
	commitSha: z
		.string()
		.regex(/^[0-9a-f]{7,40}$/)
		.optional(),
	prNumber: z.number().int().positive().optional(),
	url: HttpUrl.optional(),
	diffStat: z
		.object({
			files: z.number().int().nonnegative(),
			additions: z.number().int().nonnegative(),
			deletions: z.number().int().nonnegative(),
		})
		.optional(),
	excerpt: z.string().max(2000).optional(),
});

const checkArtifactSource = z.object({
	kind: z.literal("check"),
	command: z.string().trim().min(1).max(240),
	status: z.enum(["passed", "failed"]),
	summary: z.string().trim().min(1).max(400),
	excerpt: z.string().max(2000).optional(),
});

const linkArtifactSource = z.object({
	kind: z.literal("link"),
	url: HttpUrl,
	category: z
		.enum(["deploy", "design", "doc", "issue", "release", "other"])
		.default("other"),
});

const decisionArtifactSource = z.object({
	kind: z.literal("decision"),
	statement: z.string().trim().min(1).max(1200),
	sourceMessageId: MessageId.optional(),
});

export const NonFileArtifactSource = z.discriminatedUnion("kind", [
	codeRefArtifactSource,
	checkArtifactSource,
	linkArtifactSource,
	decisionArtifactSource,
]);
export type NonFileArtifactSource = z.infer<typeof NonFileArtifactSource>;

export const ArtifactSource = z.discriminatedUnion("kind", [
	fileArtifactSource,
	codeRefArtifactSource,
	checkArtifactSource,
	linkArtifactSource,
	decisionArtifactSource,
]);
export type ArtifactSource = z.infer<typeof ArtifactSource>;

export const DeliverableDirective = z.object({
	deliverables: z
		.array(
			z.object({
				lineageKey: ArtifactName,
				name: ArtifactName,
				source: NonFileArtifactSource,
				summary: z.string().trim().max(400).optional(),
			}),
		)
		.max(8)
		.default([]),
	requestReview: z.boolean().optional(),
});
export type DeliverableDirective = z.infer<typeof DeliverableDirective>;

export const RoomArtifact = z.object({
	id: ArtifactId,
	lineageKey: ArtifactName,
	name: ArtifactName,
	version: z.number().int().positive(),
	parentArtifactId: ArtifactId.nullable(),
	source: ArtifactSource,
	sourceImageId: ImageId.optional(),
	createdBy: MemberId,
	runId: RunId.nullable(),
	workspaceId: WorkspaceId.nullable(),
	summary: z.string().trim().max(400).optional(),
});
export type RoomArtifact = z.infer<typeof RoomArtifact>;

// Separate publication (immutable RoomArtifact) from adoption/finalization so
// human-only (4.4 A) can evolve cleanly to lead-agent (4.4 B) or tiered (4.4 C).
export const AcceptanceStrategy = z.enum([
	"manual",
	"lead-agent",
	"auto-merge",
]);
export type AcceptanceStrategy = z.infer<typeof AcceptanceStrategy>;

export const AcceptancePolicy = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("human-only") }),
	z.object({ kind: z.literal("lead-agent"), leadMemberId: MemberId }),
	z.object({ kind: z.literal("tiered") }),
]);
export type AcceptancePolicy = z.infer<typeof AcceptancePolicy>;

export const defaultAcceptancePolicy: AcceptancePolicy = {
	kind: "human-only",
};

export const WorkspaceFileEntry = z.object({
	path: ArtifactName,
	bytes: z.number().int().nonnegative().max(artifactLimits.maxBytes),
	sha256: Sha256,
	mediaType: z.string().trim().min(1).max(160),
	executable: z.boolean().optional(),
});
export type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntry>;

export const WorkspaceManifest = z.object({
	workspaceId: WorkspaceId,
	revision: z.number().int().nonnegative(),
	files: z.array(WorkspaceFileEntry).max(artifactLimits.maxWorkspaceFiles),
	updatedAt: z.iso.datetime(),
	blobDownloadUrls: z.record(Sha256, z.string().min(1)).optional(),
});
export type WorkspaceManifest = z.infer<typeof WorkspaceManifest>;

export const WorkspaceSyncDirective = z.object({
	pullDesk: z.boolean().optional(),
	pullArtifacts: z
		.union([z.literal("latest"), z.array(ArtifactId).max(100)])
		.optional(),
	pushDesk: z.boolean().optional(),
	publishOutbox: z.boolean().optional(),
});
export type WorkspaceSyncDirective = z.infer<typeof WorkspaceSyncDirective>;

export const MessageSyncOverride = z.object({
	pull: z.boolean().optional(),
	push: z.boolean().optional(),
});
export type MessageSyncOverride = z.infer<typeof MessageSyncOverride>;
