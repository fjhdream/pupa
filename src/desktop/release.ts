import { z } from "zod";
import { desktopIdentity } from "./identity.ts";
import { t } from "./language.ts";

export const defaultReleaseRepo = "fjhdream/pupa";
export const defaultUpdateUrl = `https://api.github.com/repos/${defaultReleaseRepo}/releases/latest`;
export const releaseManifestName = "pupa-release.json";

export const releaseArches = ["arm64", "x64"] as const;
export const ReleaseArch = z.enum(releaseArches);
export type ReleaseArch = z.infer<typeof ReleaseArch>;

export const releaseTargets = ["darwin-arm64", "darwin-x64"] as const;
export const ReleaseTarget = z.enum(releaseTargets);
export type ReleaseTarget = z.infer<typeof ReleaseTarget>;

export const releaseTargetForArch = (
	arch: string,
): ReleaseTarget | undefined => {
	if (arch === "arm64") return "darwin-arm64";
	if (arch === "x64") return "darwin-x64";
	return undefined;
};

export const releaseArchiveName = (
	version: string,
	arch: ReleaseArch,
): string => `${desktopIdentity.productName}-${version}-darwin-${arch}.zip`;

export type PrereleaseIdentifier = number | string;

export type SemVer = {
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
	readonly prerelease: readonly PrereleaseIdentifier[];
};

const semVerPattern =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const digitsOnly = /^\d+$/;

export const parseSemVer = (text: string): SemVer | undefined => {
	const match = semVerPattern.exec(text);
	if (match === null) return undefined;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	if (
		!Number.isSafeInteger(major) ||
		!Number.isSafeInteger(minor) ||
		!Number.isSafeInteger(patch)
	) {
		return undefined;
	}
	const rawPrerelease = match[4];
	if (rawPrerelease === undefined) {
		return { major, minor, patch, prerelease: [] };
	}
	const prerelease: PrereleaseIdentifier[] = [];
	for (const part of rawPrerelease.split(".")) {
		if (digitsOnly.test(part)) {
			if (part.length > 1 && part.startsWith("0")) return undefined;
			const numeric = Number(part);
			if (!Number.isSafeInteger(numeric)) return undefined;
			prerelease.push(numeric);
		} else {
			prerelease.push(part);
		}
	}
	return { major, minor, patch, prerelease };
};

export const formatSemVer = ({
	major,
	minor,
	patch,
	prerelease,
}: SemVer): string =>
	prerelease.length === 0
		? `${major}.${minor}.${patch}`
		: `${major}.${minor}.${patch}-${prerelease.join(".")}`;

export const stripTagPrefix = (tagOrVersion: string): string =>
	tagOrVersion.startsWith("v") ? tagOrVersion.slice(1) : tagOrVersion;

export const parseReleaseVersion = (tagOrVersion: string): SemVer | undefined =>
	parseSemVer(stripTagPrefix(tagOrVersion));

export const normalizeReleaseVersion = (
	tagOrVersion: string,
): string | undefined => {
	const parsed = parseReleaseVersion(tagOrVersion);
	return parsed === undefined ? undefined : formatSemVer(parsed);
};

export const parseReleaseTag = (tag: string): SemVer | undefined =>
	tag.startsWith("v") ? parseSemVer(tag.slice(1)) : undefined;

export const compareSemVer = (left: SemVer, right: SemVer): number => {
	if (left.major !== right.major) return left.major < right.major ? -1 : 1;
	if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
	if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
	if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
	if (left.prerelease.length === 0) return 1;
	if (right.prerelease.length === 0) return -1;
	const length = Math.min(left.prerelease.length, right.prerelease.length);
	for (let index = 0; index < length; index += 1) {
		const a = left.prerelease[index];
		const b = right.prerelease[index];
		if (a === undefined || b === undefined) break;
		if (typeof a === "number" && typeof b === "number") {
			if (a !== b) return a < b ? -1 : 1;
			continue;
		}
		if (typeof a === "number") return -1;
		if (typeof b === "number") return 1;
		if (a !== b) return a < b ? -1 : 1;
	}
	if (left.prerelease.length === right.prerelease.length) return 0;
	return left.prerelease.length < right.prerelease.length ? -1 : 1;
};

export const isNewerVersion = (current: string, candidate: string): boolean => {
	const parsedCurrent = parseReleaseVersion(current);
	const parsedCandidate = parseReleaseVersion(candidate);
	if (parsedCurrent === undefined || parsedCandidate === undefined) {
		return false;
	}
	return compareSemVer(parsedCandidate, parsedCurrent) > 0;
};

export const Sha256Hex = z
	.string()
	.regex(/^[0-9a-f]{64}$/, "Expected 64-character lowercase hex SHA-256.");

export const ReleaseVersion = z
	.string()
	.refine(
		(value) => parseSemVer(value) !== undefined,
		"Expected strict SemVer (X.Y.Z or X.Y.Z-prerelease) without leading v.",
	);

export const ReleaseAsset = z.object({
	name: z.string().min(1),
	sha256: Sha256Hex,
	size: z.number().int().positive(),
});
export type ReleaseAsset = z.infer<typeof ReleaseAsset>;

export const ReleaseManifest = z
	.object({
		version: ReleaseVersion,
		assets: z
			.object({
				"darwin-arm64": ReleaseAsset.optional(),
				"darwin-x64": ReleaseAsset.optional(),
			})
			.refine(
				(assets) =>
					assets["darwin-arm64"] !== undefined ||
					assets["darwin-x64"] !== undefined,
				"ReleaseManifest requires at least one darwin asset.",
			),
	})
	.superRefine((manifest, ctx) => {
		for (const arch of releaseArches) {
			const target: ReleaseTarget = `darwin-${arch}`;
			const asset = manifest.assets[target];
			const expected = releaseArchiveName(manifest.version, arch);
			if (asset !== undefined && asset.name !== expected) {
				ctx.addIssue({
					code: "custom",
					path: ["assets", target, "name"],
					message: `Expected asset filename ${expected}, received ${asset.name}.`,
				});
			}
		}
	});
export type ReleaseManifest = z.infer<typeof ReleaseManifest>;

export const CompleteReleaseManifest = ReleaseManifest.refine(
	(
		manifest,
	): manifest is ReleaseManifest & {
		assets: {
			"darwin-arm64": ReleaseAsset;
			"darwin-x64": ReleaseAsset;
		};
	} =>
		manifest.assets["darwin-arm64"] !== undefined &&
		manifest.assets["darwin-x64"] !== undefined,
	"Complete release manifest requires both darwin-arm64 and darwin-x64 assets.",
);

export type ParsedUpdateUrl =
	| { readonly ok: true; readonly url: string }
	| { readonly ok: false; readonly message: string };

function invalidUpdateProtocol(): ParsedUpdateUrl {
	return {
		ok: false,
		message: t(
			"更新地址要以 http:// 或 https:// 开头。",
			"Start the update URL with http:// or https://.",
		),
	};
}

export const parseUpdateUrl = (raw: string | undefined): ParsedUpdateUrl => {
	const trimmed = raw?.trim() ?? "";
	if (trimmed === "") return { ok: true, url: defaultUpdateUrl };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return invalidUpdateProtocol();
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		return invalidUpdateProtocol();
	}
	if (parsed.username !== "" || parsed.password !== "") {
		return {
			ok: false,
			message: t(
				"更新地址里不要写账号或密码。",
				"Remove the username and password from the update URL.",
			),
		};
	}
	if (parsed.hostname === "") {
		return invalidUpdateProtocol();
	}
	return { ok: true, url: parsed.toString() };
};

export const resolveUpdateUrl = (
	env: NodeJS.ProcessEnv = process.env,
): ParsedUpdateUrl => parseUpdateUrl(env.PUPA_UPDATE_URL);

export type GitHubDigest =
	| { readonly kind: "absent" }
	| { readonly kind: "sha256"; readonly sha256: string }
	| { readonly kind: "invalid"; readonly raw: string };

export const parseGitHubSha256Digest = (
	digest: string | null | undefined,
): GitHubDigest => {
	const trimmed = digest?.trim() ?? "";
	if (trimmed === "") return { kind: "absent" };
	if (!trimmed.startsWith("sha256:")) {
		return { kind: "invalid", raw: trimmed };
	}
	const hex = trimmed.slice("sha256:".length).toLowerCase();
	const parsed = Sha256Hex.safeParse(hex);
	return parsed.success
		? { kind: "sha256", sha256: parsed.data }
		: { kind: "invalid", raw: trimmed };
};
