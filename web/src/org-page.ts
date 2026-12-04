import type { OrgId } from "@pupa/contract/ids.ts";
import type { Caller } from "@pupa/contract/orgs.ts";
import type { Delivery, Org, User } from "@pupa/contract/web-api.ts";
import type { WorkspaceRoute } from "./route.ts";

export type DeliveryList =
	| { kind: "loading" }
	| { kind: "ready"; deliveries: readonly Delivery[] }
	| { kind: "failed"; message: string };

// What GET /api/orgs and GET /api/deliveries sent: the person's orgs, and
// every delivery they sit in, whichever org holds it.
export type Directory = {
	orgs: readonly Org[];
	rooms: readonly Delivery[];
};

// The workspace's org state.
export type OrgPage = Directory & {
	// The org whose deliveries the sidebar lists. Null for someone in no org.
	current: Org | null;
	// The current org's deliveries, or every delivery for someone in no org.
	deliveries: DeliveryList;
	// Deliveries the person sits in as a guest of an org they are not in.
	elsewhere: readonly Delivery[];
};

// Where "/" lands: the org used last on this browser while the person is
// still in it, else their first org.
export const landingOrg = (
	orgs: readonly Org[],
	lastUsed: string | null,
): Org | null => orgs.find(({ id }) => id === lastUsed) ?? orgs[0] ?? null;

const namedOrg = (
	route: WorkspaceRoute,
	rooms: readonly Delivery[],
): OrgId | undefined => {
	switch (route.kind) {
		case "org":
			return route.id;
		case "delivery":
			return rooms.find(({ id }) => id === route.id)?.orgId;
		case "home":
		case "unknown-org":
		case "unknown-delivery":
			return undefined;
		default: {
			const _exhaustive: never = route;
			return _exhaustive;
		}
	}
};

// The org the route names, when the person is in it: /o/:orgId, or the org
// of the delivery /d/:id opens. Anything else shows the landing org.
export const currentOrg = (
	route: WorkspaceRoute,
	{ orgs, rooms }: Directory,
	lastUsed: string | null,
): Org | null => {
	const named = namedOrg(route, rooms);
	return orgs.find(({ id }) => id === named) ?? landingOrg(orgs, lastUsed);
};

export const isMember = (orgs: readonly Org[], orgId: OrgId) =>
	orgs.some(({ id }) => id === orgId);

export const guestDeliveries = ({
	orgs,
	rooms,
}: Directory): readonly Delivery[] =>
	rooms.filter(({ orgId }) => orgId === undefined || !isMember(orgs, orgId));

export const orgPage = (
	directory: Directory,
	current: Org | null,
	currentList: DeliveryList,
): OrgPage =>
	current === null
		? {
				...directory,
				current,
				deliveries: { kind: "ready", deliveries: directory.rooms },
				elsewhere: [],
			}
		: {
				...directory,
				current,
				deliveries: currentList,
				elsewhere: guestDeliveries(directory),
			};

export const orgOf = (orgs: readonly Org[], delivery: Delivery): Org | null =>
	orgs.find(({ id }) => id === delivery.orgId) ?? null;

// Who the person is for an action in one org. A guest or an outsider has no
// role there.
export const callerIn = (
	me: User,
	org: Org | null,
	selfServe: boolean,
): Caller => ({
	platform: me.isAdmin,
	role: org?.role ?? null,
	capabilities: org?.capabilities ?? [],
	selfServe,
});
