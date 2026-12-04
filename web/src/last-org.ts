import type { OrgId, UserId } from "@pupa/contract/ids.ts";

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
	} catch {}
};
