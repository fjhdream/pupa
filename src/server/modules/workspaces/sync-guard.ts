import { WorkspaceSyncAbortedError } from "./workspace-errors.ts";

// How a sync learns that it must stop: its signal, or a check that the caller
// still holds its claim or its run.
export interface SyncGuard {
	readonly signal?: AbortSignal;
	readonly assertActive?: () => Promise<void>;
}

export function assertSyncNotAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new WorkspaceSyncAbortedError();
	}
}

export async function assertSyncActive({
	signal,
	assertActive,
}: SyncGuard): Promise<void> {
	assertSyncNotAborted(signal);
	await assertActive?.();
}
