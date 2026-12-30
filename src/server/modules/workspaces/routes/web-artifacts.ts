import type { Hono } from "hono";
import { ArtifactId } from "../../../../../packages/contract/src/ids.ts";
import {
	AcceptArtifactRequest,
	type AcceptedArtifactResponse,
	type UploadedArtifact,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import { type Gate, mount, notFound, refuse, withBody } from "../../../http.ts";
import type { ObjectStore } from "../../images/index.ts";
import { acceptArtifact, type Seat } from "../../rooms/index.ts";
import { mountPromoteImageRoute } from "../promote-asset.ts";
import { publishRoomArtifact, roomTransaction } from "../room-artifacts.ts";
import type { WorkspacesStore } from "../store.ts";
import { readSentArtifact, sendArtifact } from "./artifact-http.ts";

export interface WebArtifactDeps {
	readonly store: WorkspacesStore;
	readonly objectStore: ObjectStore;
	readonly dataDir: string;
	readonly seated: Gate<[Seat]>;
	readonly readSeated: Gate<[Pick<Seat["room"], "delivery">]>;
}

export function mountWebArtifactRoutes(
	app: Hono,
	{ store, objectStore, dataDir, seated, readSeated }: WebArtifactDeps,
): void {
	mount(
		app,
		webApi.uploadArtifact,
		seated(async (c, { room, member }) => {
			const sent = await readSentArtifact(c);
			if (!sent.ok) return sent.response;
			const artifact = await publishRoomArtifact({
				...sent.value,
				store,
				objectStore,
				append: (events) => room.append(events),
				inTransaction: roomTransaction(room),
				deliveryId: room.delivery.id,
				createdBy: member.id,
				runId: null,
				workspaceId: null,
				nowIso: new Date().toISOString(),
			});
			return c.json({ artifact } satisfies UploadedArtifact, 201);
		}),
	);

	mount(
		app,
		webApi.downloadArtifact,
		readSeated((c, { delivery }) =>
			sendArtifact(c, { store, objectStore }, delivery.id, {
				mayRedirect: true,
			}),
		),
	);

	mountPromoteImageRoute(app, { store, objectStore, dataDir, seated });

	mount(
		app,
		webApi.acceptArtifact,
		withBody(
			seated,
			AcceptArtifactRequest,
			async (c, body, { room, member }) => {
				const artifactId = ArtifactId.safeParse(c.req.param("artifactId"));
				if (!artifactId.success) return notFound(c);
				const outcome = await room.transaction(async () => {
					const decision = acceptArtifact(
						room.state(),
						member,
						artifactId.data,
						body,
					);
					if (!decision.ok) return decision;
					await room.append(decision.events);
					const accepted = decision.events[0];
					if (accepted?.kind !== "artifact.accepted") {
						return {
							ok: false as const,
							rejection: { kind: "artifact_not_found" as const },
						};
					}
					return {
						ok: true as const,
						artifactId: accepted.artifactId,
						lineageKey: accepted.lineageKey,
						strategy: accepted.strategy,
					};
				});
				if (!outcome.ok) return refuse(c, outcome.rejection);
				return c.json(
					{
						artifactId: outcome.artifactId,
						lineageKey: outcome.lineageKey,
						strategy: outcome.strategy,
					} satisfies AcceptedArtifactResponse,
					200,
				);
			},
		),
	);
}
