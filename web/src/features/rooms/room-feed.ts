import type { DeliveryId, UserId, WorkspaceId } from "@pupa/contract/ids.ts";
import { useEffect, useSyncExternalStore } from "react";
import { confirmAccount } from "../../api.ts";
import { webDiagnostics } from "../../diagnostics/hub.ts";
import { announcer } from "../../store.ts";
import { whileVisible } from "../../visibility.ts";
import { initialFeed, type RoomFeed } from "./feed-apply.ts";
import { streamFeed } from "./feed-stream.ts";

const feeds = new Map<DeliveryId, RoomFeed>();
// Keep the two most recently left rooms warm for quick switches.
const inactive = new Map<DeliveryId, ReturnType<typeof setTimeout>>();
const forget = (id: DeliveryId) => {
	clearTimeout(inactive.get(id));
	inactive.delete(id);
	feeds.delete(id);
};
const { listen, announce } = announcer();
let account: UserId | null = null;
let generation = 0;
/** The room on screen, and how to close its stream. */
let active: { readonly id: DeliveryId; readonly stop: () => void } | null =
	null;

const feedOf = (id: DeliveryId) => feeds.get(id) ?? initialFeed;

/** What the room last said about a workspace, whether or not a page shows it. */
export function latestWorkspace(id: DeliveryId, workspaceId: WorkspaceId) {
	return feedOf(id).state.workspaces.get(workspaceId);
}

webDiagnostics.registerContributor({
	id: "sse",
	priority: 80,
	collectSync: () => {
		if (active === null) return undefined;
		const { id } = active;
		const feed = feedOf(id);
		return {
			source: "room_sse",
			deliveryId: id,
			connection: feed.connection,
			stale: feed.stale,
			lastSeq: feed.state.lastSeq,
			consecutiveFailures: feed.consecutiveFailures,
			...(feed.stalledSinceMs !== null
				? { stalledMs: Math.max(0, Date.now() - feed.stalledSinceMs) }
				: {}),
			...(feed.lastTraceId !== undefined
				? { lastTraceId: feed.lastTraceId }
				: {}),
			...(feed.unrecognizedKinds.length > 0
				? { unrecognizedKinds: feed.unrecognizedKinds }
				: {}),
			memberCount: feed.state.members.length,
			runCount: feed.state.runs.size,
			workspaceCount: feed.state.workspaces.size,
			trackedFeeds: feeds.size,
		};
	},
});

webDiagnostics.registerContributor({
	id: "workspaces",
	priority: 75,
	collectSync: () => {
		const ws = active ? [...feedOf(active.id).state.workspaces.values()] : [];
		return ws.length
			? {
					deliveryId: active?.id,
					workspaces: ws.map(({ id, backing, syncMode, remoteRevision }) => ({
						id,
						backing: backing.kind,
						syncMode,
						rev: remoteRevision,
					})),
				}
			: undefined;
	},
});

export const currentAccount = () => account;

export const switchAccount = (next: UserId | null): boolean => {
	if (next === account) return false;
	account = next;
	generation += 1;
	active?.stop();
	active = null;
	for (const id of inactive.keys()) forget(id);
	feeds.clear();
	announce();
	return true;
};

function connect(id: DeliveryId): () => void {
	const stop = streamFeed(id, feedOf(id), {
		publish: (feed) => {
			feeds.set(id, feed);
			announce();
		},
		confirmAccount: () => void confirmAccount(account),
	});
	active = { id, stop };
	return () => {
		stop();
		if (active?.stop === stop) active = null;
	};
}

export const useRoomFeed = (id: DeliveryId): RoomFeed => {
	useEffect(() => {
		const born = generation;
		clearTimeout(inactive.get(id));
		inactive.delete(id);
		const oldest = inactive.keys().next().value;
		if (inactive.size > 2 && oldest !== undefined) forget(oldest);
		// Resume from the last reduced event. A hidden tab may never flush its queued frame.
		const stop = whileVisible(() => {
			if (born !== generation || feedOf(id).connection === "broken")
				return () => {};
			return connect(id);
		});
		return () => {
			stop();
			if (born !== generation) return;
			// Replay long histories on demand instead of pinning them for a minute.
			if (feedOf(id).state.lastSeq > 256) {
				forget(id);
				return;
			}
			inactive.set(
				id,
				setTimeout(() => forget(id), 60_000),
			);
		};
	}, [id]);
	return useSyncExternalStore(listen, () => feedOf(id));
};
