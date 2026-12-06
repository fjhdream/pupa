import { z } from "zod";
import { OrgId, UserId } from "../../../../packages/contract/src/ids.ts";
import { Capability, OrgRole } from "../../../../packages/contract/src/orgs.ts";
import {
	DisplayName,
	Email,
} from "../../../../packages/contract/src/web-api.ts";
import type { OrgInvite, OrgStanding } from "../../store.ts";
export type OrgRecord = { id: OrgId; name: string; createdAt: string };

export type OrgMembership = OrgStanding & { role: OrgRole };

export type OrgMemberRecord = {
	id: UserId;
	displayName: string;
	email: Email;
	role: OrgRole;
};

export const OrgRow = z.object({
	id: OrgId,
	name: z.string(),
	role: OrgRole,
	capability: z.string().nullable(),
});

export const StandingRow = OrgRow.extend({ role: OrgRole.nullable() });

export const orgsFrom = <Row extends { id: OrgId; capability: string | null }>(
	rows: readonly Row[],
) => {
	const orgs = new Map<
		OrgId,
		Omit<Row, "capability"> & { capabilities: Capability[] }
	>();
	for (const row of rows) {
		const { capability, ...org } = row;
		const gathered = orgs.get(row.id) ?? { ...org, capabilities: [] };
		orgs.set(row.id, gathered);
		const known = Capability.safeParse(capability);
		if (known.success) gathered.capabilities.push(known.data);
	}
	return [...orgs.values()];
};

export const knownCapabilities = (rows: readonly unknown[]) =>
	rows.flatMap((row) => {
		const known = z.object({ capability: Capability }).safeParse(row);
		return known.success ? [known.data.capability] : [];
	});

export const OrgMemberRow = z
	.object({
		id: UserId,
		display_name: DisplayName,
		email: Email,
		role: OrgRole,
	})
	.transform(
		(row): OrgMemberRecord => ({
			id: row.id,
			displayName: row.display_name,
			email: row.email,
			role: row.role,
		}),
	);

export const OrgInviteRow = z
	.object({
		token_hash: z.string(),
		org_id: OrgId,
		org_name: z.string(),
		email: Email,
		role: OrgRole,
		created_by: UserId,
		inviter_name: z.string(),
		created_at: z.string(),
		expires_at: z.string(),
		accepted_at: z.string().nullable(),
	})
	.transform(
		(row): OrgInvite => ({
			tokenHash: row.token_hash,
			orgId: row.org_id,
			orgName: row.org_name,
			email: row.email,
			role: row.role,
			createdBy: row.created_by,
			inviterName: row.inviter_name,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			acceptedAt: row.accepted_at,
		}),
	);

export type OrgInviteInsert = {
	tokenHash: string;
	orgId: OrgId;
	email: Email;
	role: OrgRole;
	createdBy: UserId;
	createdAt: string;
	expiresAt: string;
};
