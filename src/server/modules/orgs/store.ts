import {
	newOrgCapabilities,
	OrgRole,
} from "../../../../packages/contract/src/orgs.ts";
import type { Store, StoreSql } from "../../store.ts";
import {
	knownCapabilities,
	OrgInviteRow,
	OrgMemberRow,
	OrgRow,
	orgsFrom,
	StandingRow,
} from "../../store.ts";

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

export const orgsStoreOver = ({
	query,
	one,
	many,
	changed,
	transaction,
}: StoreSql): Pick<
	Store,
	| "orgsOf"
	| "orgStanding"
	| "createOrg"
	| "addOrgMember"
	| "orgMembers"
	| "setOrgCapability"
	| "insertOrgInvite"
	| "orgInvite"
	| "acceptOrgInvite"
> => ({
	orgsOf: async (userId) =>
		orgsFrom(
			await many(
				`SELECT o.id, o.name, m.role, c.capability
				FROM org_members m
				JOIN orgs o ON o.id = m.org_id
				LEFT JOIN org_capabilities c ON c.org_id = o.id
				WHERE m.user_id = $1
				ORDER BY m.created_at, o.id, c.capability`,
				[userId],
				(row) => OrgRow.parse(row),
			),
		),
	orgStanding: async (orgId, userId) =>
		orgsFrom(
			await many(
				`SELECT o.id, o.name, m.role, c.capability
				FROM orgs o
				LEFT JOIN org_members m ON m.org_id = o.id AND m.user_id = $2
				LEFT JOIN org_capabilities c ON c.org_id = o.id
				WHERE o.id = $1
				ORDER BY c.capability`,
				[orgId, userId],
				(row) => StandingRow.parse(row),
			),
		)[0],
	createOrg: (org, ownerId) =>
		transaction("accounts", async () => {
			await query(
				"INSERT INTO orgs (id, name, created_at) VALUES ($1, $2, $3)",
				[org.id, org.name, org.createdAt],
			);
			await query(
				"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)",
				[org.id, ownerId, OrgRole.enum.owner, org.createdAt],
			);
			for (const capability of newOrgCapabilities) {
				await query(
					"INSERT INTO org_capabilities (org_id, capability, granted_at) VALUES ($1, $2, $3)",
					[org.id, capability, org.createdAt],
				);
			}
		}),
	addOrgMember: (orgId, userId, role, at) =>
		transaction("accounts", () =>
			changed(
				"INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, user_id) DO NOTHING",
				[orgId, userId, role, at],
			),
		),
	orgMembers: (orgId) =>
		many(
			`SELECT users.id, users.display_name, users.email, m.role
			FROM org_members m
			JOIN users ON users.id = m.user_id
			WHERE m.org_id = $1
			ORDER BY m.created_at, users.row_id`,
			[orgId],
			(row) => OrgMemberRow.parse(row),
		),
	setOrgCapability: (orgId, capability, granted, at) =>
		transaction("accounts", async () => {
			await query(
				granted
					? "INSERT INTO org_capabilities (org_id, capability, granted_at) VALUES ($1, $2, $3) ON CONFLICT (org_id, capability) DO NOTHING"
					: "DELETE FROM org_capabilities WHERE org_id = $1 AND capability = $2",
				granted ? [orgId, capability, at] : [orgId, capability],
			);
			return knownCapabilities(
				(
					await query(
						"SELECT capability FROM org_capabilities WHERE org_id = $1 ORDER BY capability",
						[orgId],
					)
				).rows,
			);
		}),
	insertOrgInvite: (invite) =>
		transaction("accounts", async () => {
			await query(
				"INSERT INTO org_invites (token_hash, org_id, email, role, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
				[
					invite.tokenHash,
					invite.orgId,
					invite.email,
					invite.role,
					invite.createdBy,
					invite.createdAt,
					invite.expiresAt,
				],
			);
		}),
	orgInvite: (tokenHash) =>
		one(
			`SELECT i.token_hash, i.org_id, orgs.name AS org_name, i.email, i.role,
				i.created_by, users.display_name AS inviter_name, i.created_at, i.expires_at, i.accepted_at
			FROM org_invites i
			JOIN orgs ON orgs.id = i.org_id
			JOIN users ON users.id = i.created_by
			WHERE i.token_hash = $1`,
			[tokenHash],
			(row) => OrgInviteRow.parse(row),
		),
	acceptOrgInvite: (tokenHash, at) =>
		transaction("accounts", () =>
			changed(
				"UPDATE org_invites SET accepted_at = $1 WHERE token_hash = $2 AND accepted_at IS NULL",
				[at, tokenHash],
			),
		),
});
