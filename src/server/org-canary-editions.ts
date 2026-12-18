import {
	type ArtifactId,
	type DeliveryId,
	newId,
	type WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import type { Sha256 } from "../../packages/contract/src/workspaces.ts";

export interface EditionCanaryTarget {
	readonly me: { readonly deliveryId: DeliveryId };
	readonly b: {
		readonly deliveryId: DeliveryId;
		readonly artifactId: ArtifactId;
	};
}

export interface DirectTransferMachineCanaryTarget {
	readonly machineTokens: readonly MachineToken[];
	readonly b: {
		readonly workspaceId: WorkspaceId;
		readonly artifactId: ArtifactId;
		readonly blobSha: Sha256;
	};
}

export function editionCanaryRecipes(ink: string) {
	return {
		createDeliverable: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: {
					name: "decision/c",
					source: { kind: "decision" as const, statement: ink },
				},
			},
		],
		requestReview: (s: EditionCanaryTarget) => [
			{ params: { id: s.b.deliveryId }, body: { summary: ink } },
		],
		finalizeEdition: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: {
					summary: ink,
					artifactIds: [s.b.artifactId],
					expectedEditionNumber: 0,
				},
			},
			{
				params: { id: s.me.deliveryId },
				body: {
					summary: ink,
					artifactIds: [s.b.artifactId],
					expectedEditionNumber: 0,
				},
			},
		],
		createArtifactUpload: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: {
					name: `${ink}.txt`,
					mediaType: "text/plain",
					bytes: 4,
				},
			},
		],
		completeArtifactUpload: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId, artifactId: s.b.artifactId },
				body: {
					name: `${ink}.txt`,
					mediaType: "text/plain",
					bytes: 4,
				},
			},
		],
		reopenDelivery: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: { fromEditionId: newId.edition() },
			},
		],
	};
}

export function directTransferMachineCanaryRecipes(
	ink: string,
	inkSha: Sha256,
) {
	return {
		createWorkspaceBlobUpload: (s: DirectTransferMachineCanaryTarget) =>
			s.machineTokens.map((token) => ({
				token,
				params: { workspaceId: s.b.workspaceId, sha256: inkSha },
				body: { bytes: 4 },
			})),
		completeWorkspaceBlobUpload: (s: DirectTransferMachineCanaryTarget) =>
			s.machineTokens.map((token) => ({
				token,
				params: { workspaceId: s.b.workspaceId, sha256: inkSha },
			})),
		createWorkspaceArtifactUpload: (s: DirectTransferMachineCanaryTarget) =>
			s.machineTokens.map((token) => ({
				token,
				params: { workspaceId: s.b.workspaceId },
				body: {
					name: `${ink}.txt`,
					mediaType: "text/plain",
					bytes: 4,
				},
			})),
		completeWorkspaceArtifactUpload: (s: DirectTransferMachineCanaryTarget) =>
			s.machineTokens.map((token) => ({
				token,
				params: { workspaceId: s.b.workspaceId, artifactId: s.b.artifactId },
				body: {
					name: `${ink}.txt`,
					mediaType: "text/plain",
					bytes: 4,
				},
			})),
	};
}
