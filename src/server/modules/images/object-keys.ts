import type {
	ArtifactId,
	DeliveryId,
	ImageId,
	WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import type { Sha256 } from "../../../../packages/contract/src/workspaces.ts";

// Where each kind of object lies. Objects under `staging/` are deleted after a
// day unless something copies them out.
export const objectKeys = {
	stagingKey: (deliveryId: DeliveryId, imageId: ImageId) =>
		`staging/${deliveryId}/${imageId}`,
	stagingArtifactKey: (deliveryId: DeliveryId, artifactId: ArtifactId) =>
		`staging/${deliveryId}/${artifactId}`,
	stagingWorkspaceBlobKey: (workspaceId: WorkspaceId, sha256: Sha256) =>
		`staging/${workspaceId}/${sha256}`,
	committedKey: (deliveryId: DeliveryId, imageId: ImageId) =>
		`committed/${deliveryId}/${imageId}`,
	assetBlobKey: (deliveryId: DeliveryId, sha256: Sha256) =>
		`assets/${deliveryId}/${sha256}`,
	artifactKey: (deliveryId: DeliveryId, artifactId: ArtifactId) =>
		`artifacts/${deliveryId}/${artifactId}`,
	workspaceBlobKey: (workspaceId: WorkspaceId, sha256: Sha256) =>
		`workspaces/${workspaceId}/blobs/${sha256}`,
} as const;

export type ObjectKeys = typeof objectKeys;

export function isSafeObjectKey(key: string): boolean {
	return (
		/^(staging|committed|artifacts)\/[a-z0-9_]+\/[a-z0-9_]+$/i.test(key) ||
		/^assets\/[a-z0-9_]+\/[0-9a-f]{64}$/.test(key) ||
		/^workspaces\/[a-z0-9_]+\/blobs\/[0-9a-f]{64}$/.test(key)
	);
}
