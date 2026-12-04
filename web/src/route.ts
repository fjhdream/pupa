import { DeliveryId, OrgId } from "@pupa/contract/ids.ts";
import { InviteToken } from "@pupa/contract/web-api.ts";

export type WorkspaceRoute =
	| { kind: "home" }
	| { kind: "org"; id: OrgId }
	| { kind: "unknown-org" }
	| { kind: "delivery"; id: DeliveryId }
	| { kind: "unknown-delivery" };

export type InviteRoute =
	| { kind: "invite"; token: InviteToken }
	| { kind: "unknown-invite" };

export type Route = WorkspaceRoute | InviteRoute;

const deliveryPath = /^\/d\/([^/]+)\/?$/;
const orgPath = /^\/o\/([^/]+)\/?$/;
const invitePath = /^\/invite\/([^/]+)\/?$/;

export const parseRoute = (pathname: string): Route => {
	const invite = invitePath.exec(pathname);
	if (invite !== null) {
		const token = InviteToken.safeParse(invite[1]);
		return token.success
			? { kind: "invite", token: token.data }
			: { kind: "unknown-invite" };
	}
	const org = orgPath.exec(pathname);
	if (org !== null) {
		const id = OrgId.safeParse(org[1]);
		return id.success ? { kind: "org", id: id.data } : { kind: "unknown-org" };
	}
	const delivery = deliveryPath.exec(pathname);
	if (delivery === null) return { kind: "home" };
	const id = DeliveryId.safeParse(delivery[1]);
	return id.success
		? { kind: "delivery", id: id.data }
		: { kind: "unknown-delivery" };
};

export const deliveryHref = (id: DeliveryId) => `/d/${id}`;

export type Navigate = (path: string, mode?: "push" | "replace") => void;
