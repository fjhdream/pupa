import type { Store } from "../../store.ts";

// The store methods the orgs module calls.
export type OrgsStore = Pick<
	Store,
	| "acceptOrgInvite"
	| "addOrgMember"
	| "createOrg"
	| "insertOrgInvite"
	| "insertUserIfAbsent"
	| "orgInvite"
	| "orgMembers"
	| "orgStanding"
	| "orgsOf"
	| "setOrgCapability"
	| "transaction"
	// These read or write tables another module owns.
	| "accountByEmail"
	| "accountById"
	| "deliveriesInOrg"
	| "deliveriesInOrgFor"
	| "hasUsers"
>;
