import { DeliveryId } from "../shared/ids.ts";

export type Route =
	| { kind: "home" }
	| { kind: "delivery"; id: DeliveryId }
	| { kind: "unknown-delivery" };

const deliveryPath = /^\/d\/([^/]+)\/?$/;

export const parseRoute = (pathname: string): Route => {
	const match = deliveryPath.exec(pathname);
	if (match === null) return { kind: "home" };
	const id = DeliveryId.safeParse(match[1]);
	return id.success
		? { kind: "delivery", id: id.data }
		: { kind: "unknown-delivery" };
};

export const deliveryHref = (id: DeliveryId) => `/d/${id}`;
