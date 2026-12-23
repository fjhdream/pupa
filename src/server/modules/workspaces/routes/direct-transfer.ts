import type { Context, Hono } from "hono";
import type { EventBody } from "../../../../../packages/contract/src/events.ts";
import {
	ArtifactId,
	type DeliveryId,
	type MemberId,
	newId,
	type RunId,
	type WorkspaceId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	CompleteWorkspaceArtifactUploadRequest,
	type CreatedWorkspaceArtifactUpload,
	type CreatedWorkspaceBlobUpload,
	CreateWorkspaceArtifactUploadRequest,
	CreateWorkspaceBlobUploadRequest,
	type JobArtifactInput,
	machineApi,
	machineIdempotencyKeyHeader,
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
import type { MachineRecord } from "../../../store.ts";
import { type ObjectStore, sha256OfStream } from "../../images/index.ts";
import type { Rooms, Seat } from "../../rooms/index.ts";
import {
	type FileRoomArtifactRowRecord,
	isFileRoomArtifactRow,
	type RoomArtifactRowRecord,
	type WorkspaceRecord,
} from "../rows.ts";
import {
	artifactRowToRoomArtifact,
	deterministicArtifactId,
	type RoomTransactionRunner,
	WorkspaceIdempotencyConflictError,
} from "../server-workspace.ts";
import type { WorkspacesStore } from "../store.ts";
import type { createWorkspaceSyncErrorResponder } from "../sync-errors.ts";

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

export interface RunFenceResultOk {
	ok: true;
	runId: RunId | null;
	runEpoch: number | undefined;
}

export interface RunFenceResultFail {
	ok: false;
	response: Response;
}

export type RunFenceResult = RunFenceResultOk | RunFenceResultFail;

export interface DirectTransferDeps {
	store: WorkspacesStore;
	rooms: Rooms;
	objectStore: ObjectStore;
	seated: Gate<[Seat]>;
	ownedWorkspace: (
		handler: (
			c: Context,
			machine: MachineRecord,
			workspace: WorkspaceRecord,
		) => Response | Promise<Response>,
	) => (c: Context) => Promise<Response>;
	parseRunFenceHeaders: (c: Context) => RunFenceResult;
	assertMachineRunActive: (
		machine: MachineRecord,
		workspace: WorkspaceRecord,
		runId: RunId,
		runEpoch: number | undefined,
	) => Promise<void>;
	syncErrors: ReturnType<typeof createWorkspaceSyncErrorResponder>;
}

function normalizeMediaType(raw: string | undefined): string {
	const value = raw?.split(";")[0]?.trim().toLowerCase();
	if (value === undefined || value.length === 0 || value.length > 160) {
		return "application/octet-stream";
	}
	return value;
}

interface CommitStagedArtifactInput {
	store: WorkspacesStore;
	objectStore: ObjectStore;
	inTransaction: RoomTransactionRunner;
	assertActive?: () => Promise<void>;
	idempotencyKey?: string;
	deliveryId: DeliveryId;
	stagedArtifactId: ArtifactId;
	name: string;
	mediaType: string;
	declaredBytes: number;
	createdBy: MemberId;
	runId: RunId | null;
	workspaceId: WorkspaceId | null;
	summary?: string;
	nowIso: string;
}

type CommitStagedArtifactOutcome =
	| { ok: true; artifact: RoomArtifact }
	| { ok: false; status: 400 | 409 | 413; message: string };

async function commitStagedRoomArtifact({
	store,
	objectStore,
	inTransaction,
	assertActive,
	idempotencyKey,
	deliveryId,
	stagedArtifactId,
	name,
	mediaType,
	declaredBytes,
	createdBy,
	runId,
	workspaceId,
	summary,
	nowIso,
}: CommitStagedArtifactInput): Promise<CommitStagedArtifactOutcome> {
	await assertActive?.();
	const cleanName = ArtifactName.parse(cleanArtifactName(name));
	const resolvedMediaType = normalizeMediaType(mediaType);
	const stagingKey = objectStore.stagingArtifactKey(
		deliveryId,
		stagedArtifactId,
	);
	const stagingHead = await objectStore.inspectObject(stagingKey, 1);
	if (stagingHead === undefined) {
		return {
			ok: false,
			status: 400,
			message: "Upload payload was not found in object storage.",
		};
	}
	if (stagingHead.bytes > artifactLimits.maxBytes) {
		await objectStore.deleteObject(stagingKey).catch(() => undefined);
		return {
			ok: false,
			status: 413,
			message: "Artifact exceeds the 100 MB size limit.",
		};
	}
	// Copy to a unique private key BEFORE validating bytes and SHA-256 so an
	// uploader with the presigned staging URL cannot mutate the object between
	// verification and commit, and overlapping completion attempts never collide
	// on or delete another attempt's committed object.
	const targetKey = objectStore.artifactKey(deliveryId, newId.artifact());
	const copied = await objectStore.copyObject(stagingKey, targetKey);
	if (!copied) {
		return {
			ok: false,
			status: 400,
			message: "Upload payload was not found in object storage.",
		};
	}
	let keepTargetKey = false;
	try {
		const snapshotHead = await objectStore.inspectObject(targetKey, 1);
		if (snapshotHead === undefined) {
			return {
				ok: false,
				status: 400,
				message: "Upload payload was not found in object storage.",
			};
		}
		if (snapshotHead.bytes > artifactLimits.maxBytes) {
			return {
				ok: false,
				status: 413,
				message: "Artifact exceeds the 100 MB size limit.",
			};
		}
		if (snapshotHead.bytes !== declaredBytes) {
			return {
				ok: false,
				status: 400,
				message: "Uploaded byte length does not match the claimed size.",
			};
		}
		const stream = await objectStore.streamObject(targetKey);
		if (stream === undefined) {
			return {
				ok: false,
				status: 400,
				message: "Upload payload was not found in object storage.",
			};
		}
		const sha256 = await sha256OfStream(stream.body);
		const id =
			idempotencyKey !== undefined
				? deterministicArtifactId(deliveryId, workspaceId, idempotencyKey)
				: stagedArtifactId;
		function matchCommitted(existing: RoomArtifactRowRecord): RoomArtifact {
			if (
				!isFileRoomArtifactRow(existing) ||
				existing.workspaceId !== workspaceId ||
				existing.name !== cleanName ||
				existing.sha256 !== sha256
			) {
				throw new WorkspaceIdempotencyConflictError();
			}
			return artifactRowToRoomArtifact(existing);
		}
		const existingBeforeTx = await store.roomArtifact(deliveryId, id);
		if (existingBeforeTx !== undefined) {
			await objectStore.deleteObject(stagingKey).catch(() => undefined);
			if (idempotencyKey !== undefined) {
				return { ok: true, artifact: matchCommitted(existingBeforeTx) };
			}
			if (
				isFileRoomArtifactRow(existingBeforeTx) &&
				existingBeforeTx.workspaceId === workspaceId &&
				existingBeforeTx.name === cleanName &&
				existingBeforeTx.sha256 === sha256 &&
				existingBeforeTx.bytes === snapshotHead.bytes
			) {
				return {
					ok: true,
					artifact: artifactRowToRoomArtifact(existingBeforeTx),
				};
			}
			return {
				ok: false,
				status: 409,
				message:
					"Artifact upload was already completed with different content.",
			};
		}
		let conflictOutcome: CommitStagedArtifactOutcome | undefined;
		let reusedExisting = false;
		const published = await inTransaction(async (txAppend) => {
			await assertActive?.();
			const existingInTx = await store.roomArtifact(deliveryId, id);
			if (existingInTx !== undefined) {
				reusedExisting = true;
				if (idempotencyKey !== undefined) {
					return matchCommitted(existingInTx);
				}
				if (
					isFileRoomArtifactRow(existingInTx) &&
					existingInTx.workspaceId === workspaceId &&
					existingInTx.name === cleanName &&
					existingInTx.sha256 === sha256 &&
					existingInTx.bytes === snapshotHead.bytes
				) {
					return artifactRowToRoomArtifact(existingInTx);
				}
				conflictOutcome = {
					ok: false,
					status: 409,
					message:
						"Artifact upload was already completed with different content.",
				};
				return undefined;
			}
			const row = await store.insertRoomArtifact({
				id,
				deliveryId,
				lineageKey: cleanName,
				name: cleanName,
				mediaType: resolvedMediaType,
				bytes: snapshotHead.bytes,
				sha256,
				objectKey: targetKey,
				createdBy,
				runId,
				workspaceId,
				...(summary === undefined || summary.trim() === ""
					? {}
					: { summary: summary.trim() }),
				createdAt: nowIso,
			});
			const artifact = artifactRowToRoomArtifact(row);
			await txAppend([{ kind: "artifact.published", artifact }]);
			return artifact;
		});
		if (conflictOutcome !== undefined) {
			return conflictOutcome;
		}
		if (published === undefined) {
			throw new Error("Delivery room not found while publishing artifact.");
		}
		if (!reusedExisting) {
			keepTargetKey = true;
		}
		await objectStore.deleteObject(stagingKey).catch(() => undefined);
		return { ok: true, artifact: published };
	} finally {
		if (!keepTargetKey) {
			await objectStore.deleteObject(targetKey).catch(() => undefined);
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

export function mountDirectTransferRoutes(
	app: Hono,
	{
		store,
		rooms,
		objectStore,
		seated,
		ownedWorkspace,
		parseRunFenceHeaders,
		assertMachineRunActive,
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
					inTransaction: (work) =>
						room.transaction(() => work((events) => room.append(events))),
					deliveryId: room.delivery.id,
					stagedArtifactId: artifactId.data,
					name: body.name,
					mediaType: body.mediaType,
					declaredBytes: body.bytes,
					createdBy: member.id,
					runId: null,
					workspaceId: null,
					summary: body.summary,
					nowIso: new Date().toISOString(),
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
			const fence = parseRunFenceHeaders(c);
			if (!fence.ok) {
				return fence.response;
			}
			const { runId, runEpoch } = fence;
			const rawIdempotency = c.req.header(machineIdempotencyKeyHeader);
			let idempotencyKey: string | undefined;
			if (rawIdempotency !== undefined && rawIdempotency.trim() !== "") {
				const trimmedKey = rawIdempotency.trim();
				if (trimmedKey.length > 200) {
					return fail(
						c,
						400,
						"invalid_request",
						"Idempotency key header exceeds 200 characters.",
					);
				}
				idempotencyKey = trimmedKey;
			}
			const body = await parseBody(c, CompleteWorkspaceArtifactUploadRequest);
			if (!body.ok) {
				return body.response;
			}
			const assertActive =
				runId === null
					? undefined
					: () => assertMachineRunActive(machine, workspace, runId, runEpoch);
			try {
				const outcome = await commitStagedRoomArtifact({
					store,
					objectStore,
					inTransaction: (work) =>
						rooms.withRoom(workspace.deliveryId, (room) =>
							room.transaction(() =>
								work((events: readonly EventBody[]) => room.append(events)),
							),
						),
					assertActive,
					idempotencyKey,
					deliveryId: workspace.deliveryId,
					stagedArtifactId: artifactId.data,
					name: body.value.name,
					mediaType: body.value.mediaType,
					declaredBytes: body.value.bytes,
					createdBy: workspace.memberId,
					runId,
					workspaceId: workspace.id,
					summary: body.value.summary,
					nowIso: new Date().toISOString(),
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
