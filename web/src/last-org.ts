import type { OrgId, UserId } from "@pupa/contract/ids.ts";

// The org this person used last on this browser. It only picks where "/"
// lands. No request carries it.
const keyOf = (userId: UserId) => `pupa.last-org.${userId}`;

export const readLastOrg = (userId: UserId): string | null => {
	try {
		return window.localStorage.getItem(keyOf(userId));
	} catch {
		return null;
	}
};

export const rememberOrg = (userId: UserId, orgId: OrgId) => {
	try {
		window.localStorage.setItem(keyOf(userId), orgId);
	} catch {
		// Storage is blocked or full: "/" lands on the first org instead.
	}
};
