import type { Store } from "../../store.ts";
import type { RoomsStore } from "../rooms/index.ts";

// The store methods the workspaces module calls, and the rooms port, since
// workspaces hands its store to the rooms module.
export type WorkspacesStore = RoomsStore &
	Pick<
		Store,
		| "commitWorkspaceManifest"
		| "completeServerWorkspaceSync"
		| "completeWorkspaceSync"
		| "enqueueOrClaimServerWorkspaceSync"
		| "enqueueWorkspaceSync"
		| "insertRoomArtifact"
		| "insertWorkspace"
		| "latestRoomArtifacts"
		| "renewServerWorkspaceSync"
		| "roomArtifact"
		| "transaction"
		| "updateWorkspacePolicy"
		| "workspace"
		| "workspaceByMember"
		// These read or write tables another module owns.
		| "durableRun"
		| "machineByToken"
	>;
