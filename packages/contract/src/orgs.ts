import { z } from "zod";

// An org is a team that shares one Pupa server with other teams. Its
// deliveries, members and invites are its own. The person who runs the server
// (User.isAdmin) is the platform admin, which is not a role in any org.
export const OrgRole = z.enum(["owner", "admin", "member"]);
export type OrgRole = z.infer<typeof OrgRole>;

// What the platform admin has granted an org. A granted capability is a row
// in org_capabilities; an absent row means not granted.
export const Capability = z.enum(["server_agents"]);
export type Capability = z.infer<typeof Capability>;

export const OrgName = z.string().trim().min(1).max(60);

// Who a caller is for one action: the platform admin or not, their role in the
// org the action touches (none for a guest or an outsider), what that org
// holds, and whether the server takes sign-ups from anyone.
export type Caller = {
	platform: boolean;
	role: OrgRole | null;
	capabilities: readonly Capability[];
	selfServe: boolean;
};

// "self-serve" is anyone at all, but only while PUPA_ORG_SIGNUP=open.
export type Standing = "platform" | OrgRole | "self-serve";

// Accounts, machines and starting a new org span the whole server, so no org
// role can grant them. Only an action inside one org takes org roles.
export const standingsOn = {
	server: ["platform", "self-serve"],
	org: ["platform", "self-serve", ...OrgRole.options],
} as const satisfies Record<string, readonly Standing[]>;

export type Rule =
	| {
			readonly on: "server";
			readonly by: readonly (typeof standingsOn.server)[number][];
	  }
	| {
			readonly on: "org";
			readonly by: readonly Standing[];
			// An org role counts only while the org holds this capability. The
			// platform admin does not need it.
			readonly needs?: Capability;
	  };

// Every org-level and platform-level decision, in one table. The server asks
// it through `may` at each route, and the page asks the same table to decide
// which controls to show. Delivery-level rules (room owner, room member) stay
// in room.ts.
export const policy = {
	createOrg: { on: "server", by: ["platform", "self-serve"] },
	listAccounts: { on: "server", by: ["platform"] },
	resetPassword: { on: "server", by: ["platform"] },
	revokeMachinesOf: { on: "server", by: ["platform"] },
	listOrgDeliveries: { on: "org", by: ["owner", "admin", "member"] },
	createOrgDelivery: { on: "org", by: ["owner", "admin", "member"] },
	// Provisional: nobody sees a delivery they have not joined, as before orgs.
	readEveryOrgDelivery: { on: "org", by: [] },
	listOrgMembers: { on: "org", by: ["owner", "admin", "member"] },
	// Inviting someone as a member or an admin.
	inviteToOrg: { on: "org", by: ["owner", "admin"] },
	inviteOrgOwner: { on: "org", by: ["owner"] },
	setOrgCapability: { on: "org", by: ["platform"] },
	chooseServerWorkspace: { on: "org", by: ["platform"] },
	runServerAgents: {
		on: "org",
		by: ["platform", "owner", "admin"],
		needs: "server_agents",
	},
} as const satisfies Record<string, Rule>;

export type Action = keyof typeof policy;

const holds = (standing: Standing, rule: Rule, caller: Caller): boolean => {
	switch (standing) {
		case "platform":
			return caller.platform;
		case "self-serve":
			return caller.selfServe;
		default: {
			const needs = rule.on === "org" ? rule.needs : undefined;
			return (
				caller.role === standing &&
				(needs === undefined || caller.capabilities.includes(needs))
			);
		}
	}
};

export const may = (action: Action, caller: Caller): boolean => {
	const rule: Rule = policy[action];
	return rule.by.some((standing) => holds(standing, rule, caller));
};

// The rule that decides inviting someone into an org as `role`.
export const inviteAction = (role: OrgRole) =>
	role === "owner" ? "inviteOrgOwner" : "inviteToOrg";

// Whether the caller may invite anyone into the org, in whatever role.
export const mayInviteSomeone = (caller: Caller) =>
	OrgRole.options.some((role) => may(inviteAction(role), caller));

// Provisional: a delivery invite may bring in someone outside the delivery's
// org. They join that delivery as a guest, not the org.
export const deliveryInvitesAdmitGuests = true;

// Provisional: a new account made through a delivery invite also becomes a
// member of that delivery's org. An existing account that accepts one joins
// only the delivery.
export const deliveryInviteSignupJoinsOrg = true;

// Provisional: a new org starts with no capability. The migration grants the
// default org server_agents, so the server's existing team keeps them.
export const newOrgCapabilities: readonly Capability[] = [];
