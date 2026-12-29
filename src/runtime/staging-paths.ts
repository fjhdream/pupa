import { createHash } from "node:crypto";
import {
	chatAssetsSubdir,
	isChatAssetInboxPath,
} from "../../packages/contract/src/delivery-plan.ts";
import type { ArtifactId } from "../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	artifactLimits,
} from "../../packages/contract/src/workspaces.ts";

const maxPathSegmentBytes = 255;
const maxDisambiguatedExtChars = 24;
const maxDisambiguatedExtBytes = 48;

function utf8Bytes(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

function hasOversizedSegment(relPath: string): boolean {
	return relPath
		.split("/")
		.some((segment) => utf8Bytes(segment) > maxPathSegmentBytes);
}

function sliceUtf8Safe(
	value: string,
	maxUnits: number,
	maxBytes: number,
): string {
	if (maxUnits <= 0 || maxBytes <= 0) return "";
	let out = "";
	let bytes = 0;
	for (const char of value) {
		const charBytes = utf8Bytes(char);
		if (out.length + char.length > maxUnits || bytes + charBytes > maxBytes) {
			break;
		}
		out += char;
		bytes += charBytes;
	}
	return out;
}

function disambiguateArtifactPath(
	name: ArtifactName,
	suffix: string,
): ArtifactName {
	const slash = name.lastIndexOf("/");
	const dir = slash === -1 ? "" : name.slice(0, slash + 1);
	const base = slash === -1 ? name : name.slice(slash + 1);
	const dot = base.lastIndexOf(".");
	const rawExt = dot > 0 ? base.slice(dot) : "";
	const ext =
		rawExt.length <= maxDisambiguatedExtChars &&
		utf8Bytes(rawExt) <= maxDisambiguatedExtBytes
			? rawExt
			: "";
	const stem = ext !== "" ? base.slice(0, dot) : base;

	function tryFormat(
		prefix: string,
		stemSource: string,
		tag: string,
		extension: string,
	): ArtifactName | undefined {
		if (prefix !== "" && hasOversizedSegment(prefix.slice(0, -1))) {
			return undefined;
		}
		const charBudget =
			artifactLimits.maxNameChars -
			prefix.length -
			tag.length -
			extension.length;
		const byteBudget =
			maxPathSegmentBytes - utf8Bytes(tag) - utf8Bytes(extension);
		if (charBudget < 1 || byteBudget < 1) return undefined;
		const trimmed = sliceUtf8Safe(stemSource, charBudget, byteBudget);
		const safeStem =
			(prefix === "" ? trimmed.trimStart() : trimmed).trim() === ""
				? "f"
				: prefix === ""
					? trimmed.trimStart()
					: trimmed;
		const candidate = `${prefix}${safeStem}${tag}${extension}`;
		if (
			candidate.length > artifactLimits.maxNameChars ||
			hasOversizedSegment(candidate)
		) {
			return undefined;
		}
		const parsed = ArtifactName.safeParse(candidate);
		return parsed.success && parsed.data === candidate
			? parsed.data
			: undefined;
	}

	// 1. Preserve directory and bounded extension when they fit within char and byte limits.
	const withDirAndExt = tryFormat(dir, stem, suffix, ext);
	if (withDirAndExt !== undefined) return withDirAndExt;

	// 2. Preserve directory without extension if extension pushed it over.
	if (ext !== "") {
		const withDirOnly = tryFormat(dir, base, suffix, "");
		if (withDirOnly !== undefined) return withDirOnly;
	}

	// 3. Fall back to a flat root path when the directory prefix consumes the budget.
	const flatWithExt = tryFormat("", stem, suffix, ext);
	if (flatWithExt !== undefined) return flatWithExt;
	const flatNoExt = tryFormat("", base, suffix, "");
	if (flatNoExt !== undefined) return flatNoExt;

	// 4. Last-resort bounded hash tag if the suffix itself exceeds limits.
	const shortHash = createHash("sha256")
		.update(`${name}\0${suffix}`)
		.digest("hex")
		.slice(0, 16);
	return ArtifactName.parse(`artifact__${shortHash}`);
}

function reserveArtifactInboxPath(name: ArtifactName): string {
	return isChatAssetInboxPath(name) ? `artifacts/${name}` : name;
}

// Resolves inbox staging paths for a set of artifacts so simultaneous
// prefix conflicts (e.g. "foo" alongside "foo/bar"), multi-version pulls of
// the same lineage, or >255-byte UTF-8 segments never block room synchronization.
export function resolveArtifactStagingPaths<
	T extends { id: ArtifactId; name: ArtifactName; version: number },
>(artifacts: readonly T[]): Array<{ artifact: T; stagePath: ArtifactName }> {
	const dirPrefixes = new Set<string>();
	const nameCounts = new Map<string, number>();
	const baseNames = artifacts.map((artifact) =>
		reserveArtifactInboxPath(artifact.name),
	);
	for (const baseName of baseNames) {
		nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1);
		const parts = baseName.split("/");
		for (let i = 1; i < parts.length; i += 1) {
			dirPrefixes.add(parts.slice(0, i).join("/"));
		}
	}
	const used = new Set<string>();
	const resolved: Array<{ artifact: T; stagePath: ArtifactName }> = [];
	for (let index = 0; index < artifacts.length; index += 1) {
		const artifact = artifacts[index];
		const baseName = baseNames[index];
		if (artifact === undefined || baseName === undefined) continue;
		const parsedBase = ArtifactName.safeParse(baseName);
		const validBase = parsedBase.success && parsedBase.data === baseName;
		const conflicts =
			!validBase ||
			(nameCounts.get(baseName) ?? 0) > 1 ||
			dirPrefixes.has(baseName) ||
			used.has(baseName) ||
			hasOversizedSegment(baseName);
		let stagePath: ArtifactName;
		if (conflicts) {
			let sourceName: ArtifactName;
			if (validBase) {
				sourceName = parsedBase.data;
			} else if (isChatAssetInboxPath(artifact.name)) {
				const tail = artifact.name
					.slice(chatAssetsSubdir.length)
					.replace(/^\/+/, "");
				const baseTail = tail.split("/").filter(Boolean).at(-1) ?? "file";
				const trimmed =
					sliceUtf8Safe(baseTail, 80, 120)
						.replace(/^\.+|\.+$/g, "")
						.trim() || "file";
				const safe = ArtifactName.safeParse(`artifacts/${trimmed}`);
				sourceName = safe.success
					? safe.data
					: ArtifactName.parse("artifacts/file");
			} else {
				sourceName = artifact.name;
			}
			let attempt = 0;
			for (;;) {
				const tag =
					attempt === 0
						? `__v${artifact.version}_${artifact.id}`
						: `__v${artifact.version}_${artifact.id}_${attempt}`;
				const candidate = disambiguateArtifactPath(sourceName, tag);
				if (
					!isChatAssetInboxPath(candidate) &&
					!used.has(candidate) &&
					!dirPrefixes.has(candidate)
				) {
					stagePath = candidate;
					break;
				}
				attempt += 1;
			}
		} else {
			stagePath = parsedBase.data;
		}
		used.add(stagePath);
		resolved.push({ artifact, stagePath });
	}
	return resolved;
}
