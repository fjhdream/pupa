export {
	candidateUrlsForTailscalePeer,
	type DiscoveredPeerCandidate,
	extractSelfInfo,
	type MeshDiscoveryHandle,
	startMeshDiscovery,
	type TailscaleDiscoveryOptions,
} from "./discovery.ts";
export {
	createMeshExecutor,
	type LocalMountDir,
	type MeshExecutor,
} from "./executor.ts";
export {
	compareHlc,
	createHybridLogicalClock,
	formatHlc,
	type HlcTimestamp,
	type HybridLogicalClock,
	hlcTimestampSchema,
} from "./hlc.ts";
export {
	deterministicHumanMemberId,
	deterministicMachineId,
	deterministicUserId,
	handleForHuman,
	type LocalNodeIdentity,
	loadOrCreateLocalNodeIdentity,
	meshOrgId,
	meshProtocolVersion,
	type NodeAdvertisement,
	nodeAdvertisementSchema,
	normalizeMeshEmail,
	type TailscaleSelfInfo,
	userFromNodeIdentity,
} from "./identity.ts";
export {
	type RunningMeshNode,
	type StartMeshNodeOptions,
	startMeshNode,
} from "./node.ts";
export {
	type MeshOp,
	type MeshOpPayload,
	meshOpPayloadSchema,
	meshOpSchema,
	type VectorClock,
	vectorClockSchema,
} from "./ops.ts";
export {
	compareMeshOps,
	type ProjectedDelivery,
	projectDelivery,
} from "./projector.ts";
export {
	buildMeshRunPrompt,
	type MeshRunPrompt,
	type ParsedMeshReply,
	parseMeshReplyControls,
} from "./prompt.ts";
export {
	defaultMeshPort,
	type MeshInfoResponse,
	type MeshStreamFrame,
	type MeshSyncRequest,
	type MeshSyncResponse,
	meshApiPrefix,
	meshInfoResponseSchema,
	meshStreamFrameSchema,
	meshSyncRequestSchema,
	meshSyncResponseSchema,
} from "./protocol.ts";
export {
	type IngestResult,
	type MeshStore,
	machineViewFromPeer,
	openMeshStore,
	type StoredBlobMeta,
	type StoredImageRecord,
	type StoredMeshInvite,
	type StoredMeshPeer,
} from "./store.ts";
export {
	createMeshSyncEngine,
	type MeshSyncCallbacks,
	type MeshSyncEngine,
	meshRequestPeerInfo,
} from "./sync.ts";
export { createMeshWebApp } from "./web-api.ts";
