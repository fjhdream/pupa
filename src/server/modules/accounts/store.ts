import type { Store } from "../../store.ts";

// The store methods the accounts module calls.
export type AccountsStore = Pick<
	Store,
	| "accountByEmail"
	| "accountById"
	| "activeSetupCodes"
	| "createInitialAdmin"
	| "deleteSession"
	| "deleteSessionsOf"
	| "hasUsers"
	| "insertSession"
	| "replacePasswordHash"
	| "setPasswordHash"
	| "transaction"
	| "userBySession"
	| "users"
	// These read or write tables another module owns.
	| "machinesOf"
	| "revokeMachine"
>;
