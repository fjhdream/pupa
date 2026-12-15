import type { ServerMode, Session } from "@pupa/contract/web-api.ts";
import { createContext, use } from "react";

export type Offers = {
	accounts: boolean;
	otherPeople: boolean;
	serverAgents: boolean;
	otherComputers: boolean;
	orgs: boolean;
};

export const offersByMode = {
	shared: {
		accounts: true,
		otherPeople: true,
		serverAgents: true,
		otherComputers: true,
		orgs: true,
	},
	local: {
		accounts: false,
		otherPeople: false,
		serverAgents: false,
		otherComputers: false,
		orgs: false,
	},
} satisfies Record<ServerMode, Offers>;

export const offersForSession = (
	session: Extract<Session, { state: "signed-in" }>,
): Offers =>
	session.remoteMachines === true
		? { ...offersByMode[session.mode], otherComputers: true }
		: offersByMode[session.mode];

export const OffersContext = createContext<Offers | null>(null);

export const useOffers = (): Offers => {
	const offers = use(OffersContext);
	if (offers === null) {
		throw new Error("useOffers runs only inside the signed-in workspace");
	}
	return offers;
};
