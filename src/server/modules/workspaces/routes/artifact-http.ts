import { basename } from "node:path";
import type { Context } from "hono";
import {
	ArtifactId,
	type DeliveryId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	artifactLimits,
	artifactNameFromHeader,
	artifactNameHeader,
	artifactSummaryHeader,
	cleanArtifactName,
} from "../../../../../packages/contract/src/workspaces.ts";
import { fail, notFound, type Prepared } from "../../../http.ts";
import type { ObjectStore } from "../../images/index.ts";
import { isFileRoomArtifactRow } from "../rows.ts";
import type { WorkspacesStore } from "../store.ts";

export function normalizeMediaType(raw: string | undefined): string {
	const value = raw?.split(";")[0]?.trim().toLowerCase();
	if (value === undefined || value.length === 0 || value.length > 160) {
		return "application/octet-stream";
	}
	return value;
}

function summaryFromHeader(header: string | undefined): string | undefined {
	if (header === undefined) return undefined;
	let decoded = header;
	try {
		decoded = decodeURIComponent(header);
	} catch {
		// The header was not encoded, so it is the summary itself.
	}
	const trimmed = decoded.trim();
	if (trimmed === "") return undefined;
	return [...trimmed].slice(0, 400).join("");
}

function contentDispositionAttachment(name: string): string {
	const base = basename(cleanArtifactName(name)) || "artifact.bin";
	const ascii = base.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");
	return `attachment; filename="${ascii === "" ? "artifact.bin" : ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

export interface SentArtifact {
	readonly name: ArtifactName;
	readonly mediaType: string;
	readonly summary: string | undefined;
	readonly bytes: Uint8Array;
}

// Reads an artifact that a request carries as its body.
export async function readSentArtifact(
	c: Context,
): Promise<Prepared<SentArtifact>> {
	const name = ArtifactName.parse(
		artifactNameFromHeader(c.req.header(artifactNameHeader)),
	);
	const bytes = new Uint8Array(await c.req.arrayBuffer());
	if (bytes.byteLength > artifactLimits.maxBytes) {
		return {
			ok: false,
			response: fail(
				c,
				413,
				"invalid_request",
				"Artifact exceeds the 100 MB size limit.",
			),
		};
	}
	return {
		ok: true,
		value: {
			name,
			mediaType: normalizeMediaType(c.req.header("content-type")),
			summary: summaryFromHeader(c.req.header(artifactSummaryHeader)),
			bytes,
		},
	};
}

export async function sendObject(
	c: Context,
	objectStore: ObjectStore,
	key: string,
	headers: Readonly<Record<string, string>>,
): Promise<Response> {
	const object = await objectStore.streamObject(key);
	if (object === undefined) return notFound(c);
	return new Response(object.body, {
		headers: {
			...headers,
			...(object.bytes === undefined
				? {}
				: { "content-length": String(object.bytes) }),
			"x-content-type-options": "nosniff",
			"cache-control": "private",
		},
	});
}

export async function sendArtifact(
	c: Context,
	{ store, objectStore }: { store: WorkspacesStore; objectStore: ObjectStore },
	deliveryId: DeliveryId,
	{ mayRedirect }: { mayRedirect: boolean },
): Promise<Response> {
	const artifactId = ArtifactId.safeParse(c.req.param("artifactId"));
	if (!artifactId.success) return notFound(c);
	const row = await store.roomArtifact(deliveryId, artifactId.data);
	if (row === undefined || !isFileRoomArtifactRow(row)) return notFound(c);
	const contentDisposition = contentDispositionAttachment(row.name);
	if (mayRedirect) {
		const url = await objectStore.presignObjectDownload({
			objectKey: row.objectKey,
			contentType: row.mediaType,
			contentDisposition,
		});
		if (url !== undefined) return c.redirect(url, 307);
	}
	return sendObject(c, objectStore, row.objectKey, {
		"content-type": row.mediaType,
		"content-disposition": contentDisposition,
	});
}
