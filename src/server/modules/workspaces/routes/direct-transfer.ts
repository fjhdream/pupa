import type { Hono } from "hono";
import { ArtifactId, newId } from "../../../../../packages/contract/src/ids.ts";
import {
	CompleteWorkspaceArtifactUploadRequest,
	type CreatedWorkspaceArtifactUpload,
	type CreatedWorkspaceBlobUpload,
	CreateWorkspaceArtifactUploadRequest,
	CreateWorkspaceBlobUploadRequest,
	type JobArtifactInput,
	machineApi,
	type PublishedWorkspaceArtifact,
	type UploadedWorkspaceBlob,
} from "../../../../../packages/contract/src/machine-api.ts";
import {
	CompleteArtifactUploadRequest,
	CreateArtifactUploadRequest,
	type CreatedArtifactUpload,
	type UploadedArtifact,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	artifactLimits,
	cleanArtifactName,
	type RoomArtifact,
	Sha256,
} from "../../../../../packages/contract/src/workspaces.ts";
import {
	fail,
	type Gate,
	mount,
	notFound,
	parseBody,
	withBody,
} from "../../../http.ts";
import { type ObjectStore, sha256OfStream } from "../../images/index.ts";
import type { Rooms, Seat } from "../../rooms/index.ts";
import {
	type CommitRoomArtifactInput,
	commitRoomArtifact,
	deliveryTransaction,
	deterministicArtifactId,
	roomTransaction,
} from "../room-artifacts.ts";
import type { FileRoomArtifactRowRecord, WorkspaceRecord } from "../rows.ts";
import type { WorkspacesStore } from "../store.ts";
import type { WorkspaceSyncErrorResponder } from "../sync-errors.ts";
import { WorkspaceIdempotencyConflictError } from "../workspace-errors.ts";
import { normalizeMediaType } from "./artifact-http.ts";
import {
	type OwnedWorkspaceGate,
	readIdempotencyKey,
	readRunFence,
	runGuard,
} from "./machine-gate.ts";

export function artifactRowToJobInput(
	row: FileRoomArtifactRowRecord,
	downloadUrl?: string,
): JobArtifactInput {
	return {
		id: row.id,
		lineageKey: row.lineageKey,
		name: row.name,
		version: row.version,
		mediaType: row.mediaType,
		bytes: row.bytes,
		sha256: row.sha256,
		...(downloadUrl === undefined ? {} : { downloadUrl }),
	};
}

export async function resolveJobArtifactsWithUrls(
	objectStore: ObjectStore,
	rows: readonly FileRoomArtifactRowRecord[],
): Promise<JobArtifactInput[]> {
	return Promise.all(
		rows.map(async (row) => {
			const downloadUrl = await objectStore.presignObjectDownload({
				objectKey: row.objectKey,
				contentType: row.mediaType,
			});
			return artifactRowToJobInput(row, downloadUrl);
		}),
	);
}

interface StagedUpload {
	readonly name: string;
	readonly mediaType: string;
	readonly bytes: number;
	readonly summary?: string;
}

interface CommitStagedArtifactInput
	extends Pick<
		CommitRoomArtifactInput,
		| "assertActive"
		| "createdBy"
		| "deliveryId"
		| "inTransaction"
		| "runId"
		| "store"
		| "workspaceId"
	> {
	readonly objectStore: ObjectStore;
	readonly idempotencyKey?: string;
	readonly stagedArtifactId: ArtifactId;
	readonly upload: StagedUpload;
}

type CommitStagedArtifactOutcome =
	| { ok: true; artifact: RoomArtifact }
	| { ok: false; status: 400 | 409 | 413; message: string };

const missingPayload = {
	ok: false,
	status: 400,
	message: "Upload payload was not found in object storage.",
} as const;

const artifactTooLarge = {
	ok: false,
	status: 413,
	message: "Artifact exceeds the 100 MB size limit.",
} as const;

async function commitStagedRoomArtifact({
	objectStore,
	idempotencyKey,
	stagedArtifactId,
	upload,
	...commit
}: CommitStagedArtifactInput): Promise<CommitStagedArtifactOutcome> {
	const { deliveryId, workspaceId } = commit;
	await commit.assertActive?.();
	const stagingKey = objectStore.stagingArtifactKey(
		deliveryId,
		stagedArtifactId,
	);
	async function deleteStaged() {
		await objectStore.deleteObject(stagingKey).catch(() => undefined);
	}
	const stagingHead = await objectStore.inspectObject(stagingKey, 1);
	if (stagingHead === undefined) return missingPayload;
	if (stagingHead.bytes > artifactLimits.maxBytes) {
		await deleteStaged();
		return artifactTooLarge;
	}
	// Copy to a unique private key BEFORE validating bytes and SHA-256 so an
	// uploader with the presigned staging URL cannot mutate the object between
	// verification and commit, and overlapping completion attempts never collide
	// on or delete another attempt's committed object.
	const objectKey = objectStore.artifactKey(deliveryId, newId.artifact());
	if (!(await objectStore.copyObject(stagingKey, objectKey))) {
		return missingPayload;
	}
	let isObjectUsed = false;
	try {
		const head = await objectStore.inspectObject(objectKey, 1);
		if (head === undefined) return missingPayload;
		if (head.bytes > artifactLimits.maxBytes) return artifactTooLarge;
		if (head.bytes !== upload.bytes) {
			return {
				ok: false,
				status: 400,
				message: "Uploaded byte length does not match the claimed size.",
			};
		}
		const stream = await objectStore.streamObject(objectKey);
		if (stream === undefined) return missingPayload;
		const { artifact, isNew } = await commitRoomArtifact({
			...commit,
			id:
				idempotencyKey === undefined
					? stagedArtifactId
					: deterministicArtifactId(deliveryId, workspaceId, idempotencyKey),
			name: ArtifactName.parse(cleanArtifactName(upload.name)),
			mediaType: normalizeMediaType(upload.mediaType),
			bytes: head.bytes,
			sha256: await sha256OfStream(stream.body),
			objectKey,
			summary: upload.summary,
			createdAt: new Date().toISOString(),
		});
		isObjectUsed = isNew;
		await deleteStaged();
		return { ok: true, artifact };
	} catch (error) {
		if (!(error instanceof WorkspaceIdempotencyConflictError)) throw error;
		await deleteStaged();
		if (idempotencyKey !== undefined) throw error;
		return {
			ok: false,
			status: 409,
			message: "Artifact upload was already completed with different content.",
		};
	} finally {
		if (!isObjectUsed) {
			await objectStore.deleteObject(objectKey).catch(() => undefined);
		}
	}
}

export async function presignManifestBlobUrls(
	objectStore: ObjectStore,
	workspace: WorkspaceRecord,
): Promise<Record<string, string> | undefined> {
	if (objectStore.kind !== "s3" || workspace.manifest.length === 0) {
		return undefined;
	}
	const uniqueShas = [
		...new Set(workspace.manifest.map((file) => file.sha256)),
	];
	const entries = await Promise.all(
		uniqueShas.map(async (sha) => {
			const url = await objectStore.presignObjectDownload({
				objectKey: objectStore.workspaceBlobKey(workspace.id, sha),
				contentType: "application/octet-stream",
			});
			return url === undefined ? undefined : ([sha, url] as const);
		}),
	);
	const map = Object.fromEntries(
		entries.filter(
			(entry): entry is readonly [Sha256, string] => entry !== undefined,
		),
	);
	return Object.keys(map).length > 0 ? map : undefined;
}

export interface DirectTransferDeps {
	readonly store: WorkspacesStore;
	readonly rooms: Rooms;
	readonly objectStore: ObjectStore;
	readonly seated: Gate<[Seat]>;
	readonly ownedWorkspace: OwnedWorkspaceGate;
	readonly syncErrors: WorkspaceSyncErrorResponder;
}

export function mountDirectTransferRoutes(
	app: Hono,
	{
		store,
		rooms,
		objectStore,
		seated,
		ownedWorkspace,
		syncErrors,
	}: DirectTransferDeps,
): void {
	mount(
		app,
		webApi.createArtifactUpload,
		withBody(seated, CreateArtifactUploadRequest, async (c, body, { room }) => {
			const artifactId = newId.artifact();
			const mediaType = normalizeMediaType(body.mediaType);
			const upload = await objectStore.presignObjectUpload({
				objectKey: objectStore.stagingArtifactKey(room.delivery.id, artifactId),
				mediaType,
				bytes: body.bytes,
			});
			return c.json(
				{
					artifactId,
					upload: upload ?? null,
				} satisfies CreatedArtifactUpload,
				201,
			);
		}),
	);

	mount(
		app,
		webApi.completeArtifactUpload,
		withBody(
			seated,
			CompleteArtifactUploadRequest,
			async (c, body, { room, member }) => {
				const artifactId = ArtifactId.safeParse(c.req.param("artifactId"));
				if (!artifactId.success) {
					return notFound(c);
				}
				const outcome = await commitStagedRoomArtifact({
					store,
					objectStore,
					inTransaction: roomTransaction(room),
					deliveryId: room.delivery.id,
					stagedArtifactId: artifactId.data,
					upload: body,
					createdBy: member.id,
					runId: null,
					workspaceId: null,
				});
				if (!outcome.ok) {
					return fail(c, outcome.status, "invalid_request", outcome.message);
				}
				return c.json(
					{ artifact: outcome.artifact } satisfies UploadedArtifact,
					201,
				);
			},
		),
	);

	mount(
		app,
		machineApi.createWorkspaceBlobUpload,
		ownedWorkspace(async (c, _machine, workspace) => {
			const sha256 = Sha256.safeParse(c.req.param("sha256"));
			if (!sha256.success) {
				return notFound(c);
			}
			const body = await parseBody(c, CreateWorkspaceBlobUploadRequest);
			if (!body.ok) {
				return body.response;
			}
			const upload = await objectStore.presignObjectUpload({
				objectKey: objectStore.stagingWorkspaceBlobKey(
					workspace.id,
					sha256.data,
				),
				mediaType: "application/octet-stream",
				bytes: body.value.bytes,
			});
			const existing = await objectStore.inspectObject(
				objectStore.workspaceBlobKey(workspace.id, sha256.data),
				1,
			);
			return c.json(
				{
					upload: upload ?? null,
					...(existing === undefined ? {} : { stored: true }),
				} satisfies CreatedWorkspaceBlobUpload,
				201,
			);
		}),
	);

	mount(
		app,
		machineApi.completeWorkspaceBlobUpload,
		ownedWorkspace(async (c, _machine, workspace) => {
			const sha256 = Sha256.safeParse(c.req.param("sha256"));
			if (!sha256.success) {
				return notFound(c);
			}
			const stagingKey = objectStore.stagingWorkspaceBlobKey(
				workspace.id,
				sha256.data,
			);
			const targetKey = objectStore.workspaceBlobKey(workspace.id, sha256.data);
			const existingBlob = await objectStore.inspectObject(targetKey, 1);
			if (existingBlob !== undefined) {
				await objectStore.deleteObject(stagingKey).catch(() => undefined);
				return c.json(
					{
						sha256: sha256.data,
						bytes: existingBlob.bytes,
					} satisfies UploadedWorkspaceBlob,
					200,
				);
			}
			const stagingHead = await objectStore.inspectObject(stagingKey, 1);
			if (stagingHead === undefined) {
				return fail(
					c,
					400,
					"invalid_request",
					"Upload payload was not found in object storage.",
				);
			}
			if (stagingHead.bytes > artifactLimits.maxBytes) {
				await objectStore.deleteObject(stagingKey).catch(() => undefined);
				return fail(
					c,
					413,
					"invalid_request",
					"Workspace blob exceeds the 100 MB size limit.",
				);
			}
			// Snapshot into a private staging key before hashing so the uploader
			// cannot overwrite stagingKey between SHA-256 verification and commit.
			const snapshotKey = objectStore.stagingArtifactKey(
				workspace.deliveryId,
				newId.artifact(),
			);
			const snapshotted = await objectStore.copyObject(stagingKey, snapshotKey);
			if (!snapshotted) {
				return fail(
					c,
					400,
					"invalid_request",
					"Upload payload was not found in object storage.",
				);
			}
			try {
				const snapshotHead = await objectStore.inspectObject(snapshotKey, 1);
				if (snapshotHead === undefined) {
					return fail(
						c,
						400,
						"invalid_request",
						"Upload payload was not found in object storage.",
					);
				}
				if (snapshotHead.bytes > artifactLimits.maxBytes) {
					return fail(
						c,
						413,
						"invalid_request",
						"Workspace blob exceeds the 100 MB size limit.",
					);
				}
				const stream = await objectStore.streamObject(snapshotKey);
				if (stream === undefined) {
					return fail(
						c,
						400,
						"invalid_request",
						"Upload payload was not found in object storage.",
					);
				}
				const actual = await sha256OfStream(stream.body);
				if (actual !== sha256.data) {
					return fail(
						c,
						400,
						"invalid_request",
						"Uploaded blob SHA-256 does not match the path parameter.",
					);
				}
				const copied = await objectStore.copyObject(snapshotKey, targetKey);
				await objectStore.deleteObject(stagingKey).catch(() => undefined);
				if (!copied) {
					return fail(
						c,
						400,
						"invalid_request",
						"Upload payload was not found in object storage.",
					);
				}
				return c.json(
					{
						sha256: sha256.data,
						bytes: snapshotHead.bytes,
					} satisfies UploadedWorkspaceBlob,
					200,
				);
			} finally {
				await objectStore.deleteObject(snapshotKey).catch(() => undefined);
			}
		}),
	);

	mount(
		app,
		machineApi.createWorkspaceArtifactUpload,
		ownedWorkspace(async (c, _machine, workspace) => {
			const body = await parseBody(c, CreateWorkspaceArtifactUploadRequest);
			if (!body.ok) {
				return body.response;
			}
			const artifactId = newId.artifact();
			const mediaType = normalizeMediaType(body.value.mediaType);
			const upload = await objectStore.presignObjectUpload({
				objectKey: objectStore.stagingArtifactKey(
					workspace.deliveryId,
					artifactId,
				),
				mediaType,
				bytes: body.value.bytes,
			});
			return c.json(
				{
					artifactId,
					upload: upload ?? null,
				} satisfies CreatedWorkspaceArtifactUpload,
				201,
			);
		}),
	);

	mount(
		app,
		machineApi.completeWorkspaceArtifactUpload,
		ownedWorkspace(async (c, machine, workspace) => {
			const artifactId = ArtifactId.safeParse(c.req.param("artifactId"));
			if (!artifactId.success) {
				return notFound(c);
			}
			const fence = readRunFence(c);
			if (!fence.ok) {
				return fence.response;
			}
			const key = readIdempotencyKey(c);
			if (!key.ok) {
				return key.response;
			}
			const body = await parseBody(c, CompleteWorkspaceArtifactUploadRequest);
			if (!body.ok) {
				return body.response;
			}
			try {
				const outcome = await commitStagedRoomArtifact({
					...key.value,
					store,
					objectStore,
					inTransaction: deliveryTransaction(rooms, workspace.deliveryId),
					assertActive: runGuard(store, machine, workspace, fence.value),
					deliveryId: workspace.deliveryId,
					stagedArtifactId: artifactId.data,
					upload: body.value,
					createdBy: workspace.memberId,
					runId: fence.value.runId,
					workspaceId: workspace.id,
				});
				if (!outcome.ok) {
					return fail(c, outcome.status, "invalid_request", outcome.message);
				}
				return c.json(
					{ artifact: outcome.artifact } satisfies PublishedWorkspaceArtifact,
					201,
				);
			} catch (error) {
				return syncErrors.handleConflict(c, error, workspace.id);
			}
		}),
	);
}
