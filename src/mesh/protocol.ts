import { z } from "zod";
import { nodeAdvertisementSchema } from "./identity.ts";
import { meshOpSchema, vectorClockSchema } from "./ops.ts";

export const defaultMeshPort = 8797;
export const meshApiPrefix = "/mesh/v1";
export const meshNodeHeader = "x-pupa-mesh-node";
export const meshBlobShaHeader = "x-pupa-blob-sha256";
export const meshBlobNameHeader = "x-pupa-blob-name";

export const meshInfoResponseSchema = z.object({
	node: nodeAdvertisementSchema,
	vectorClock: vectorClockSchema,
});

export type MeshInfoResponse = z.infer<typeof meshInfoResponseSchema>;

export const meshSyncRequestSchema = z.object({
	from: nodeAdvertisementSchema,
	vectorClock: vectorClockSchema,
	pushOps: z.array(meshOpSchema).max(1000),
});

export type MeshSyncRequest = z.infer<typeof meshSyncRequestSchema>;

export const meshSyncResponseSchema = z.object({
	from: nodeAdvertisementSchema,
	vectorClock: vectorClockSchema,
	missingOps: z.array(meshOpSchema),
	hasMore: z.boolean(),
});

export type MeshSyncResponse = z.infer<typeof meshSyncResponseSchema>;

export const meshStreamFrameSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("op"),
		op: meshOpSchema,
	}),
	z.object({
		kind: z.literal("node"),
		node: nodeAdvertisementSchema,
	}),
	z.object({
		kind: z.literal("heartbeat"),
		at: z.iso.datetime(),
	}),
]);

export type MeshStreamFrame = z.infer<typeof meshStreamFrameSchema>;
