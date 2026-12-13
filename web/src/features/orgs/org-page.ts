import type { OrgId } from "@pupa/contract/ids.ts";
import type { Caller } from "@pupa/contract/orgs.ts";
import type { Delivery, Org, User } from "@pupa/contract/web-api.ts";
import type { ClientError } from "../../api.ts";
import type { WorkspaceRoute } from "../../route.ts";

export type DeliveryList =
	| { kind: "loading" }
	| { kind: "ready"; deliveries: readonly Delivery[] }
	| { kind: "failed"; message: string; error?: ClientError };

export type Directory = {
	orgs: readonly Org[];
	rooms: readonly Delivery[];
};

export type OrgPage = Directory & {
	current: Org | null;
	deliveries: DeliveryList;
	elsewhere: readonly Delivery[];
};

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
