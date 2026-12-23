import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { Org } from "@pupa/contract/web-api.ts";
import type { DeliveryList } from "../src/features/orgs/index.ts";
import type { Review } from "../src/review.ts";
import type { OrgMenuState } from "../src/Sidebar.tsx";
import { delivery } from "./room.adapter.ts";
import { ids } from "./samples.ts";

/** The sidebar's list of deliveries. */
export function deliveryList({
	scenario = "a-few-deliveries",
}: {
	scenario?: "a-few-deliveries" | "empty" | "loading" | "failed";
} = {}): DeliveryList {
	switch (scenario) {
		case "a-few-deliveries":
			return {
				kind: "ready",
				deliveries: (["review", "working", "final"] as const).map(
					(status, index) => delivery({ status }, index),
				),
			};
		case "empty":
			return { kind: "ready", deliveries: [] };
		case "loading":
			return { kind: "loading" };
		case "failed":
			return { kind: "failed", message: "没能载入交付，请稍后再试。" };
		default: {
			const _exhaustive: never = scenario;
			return _exhaustive;
		}
	}
}

/** Newer review states than the list has. The list's own ones show instead. */
export function reviewByDelivery(): ReadonlyMap<DeliveryId, Review> {
	return new Map();
}

export function orgMenu({
	team = "一间工作室",
	canManage = true,
}: {
	team?: string;
	canManage?: boolean;
} = {}): NonNullable<OrgMenuState> {
	const current: Org = {
		id: ids.org(0),
		name: team,
		role: canManage ? "owner" : "member",
		capabilities: [],
	};
	return {
		orgs: [current],
		current,
		canListMembers: canManage,
		canCreateOrg: canManage,
	};
}
