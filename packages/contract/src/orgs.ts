import { z } from "zod";

export const OrgRole = z.enum(["owner", "admin", "member"]);
export type OrgRole = z.infer<typeof OrgRole>;

export const Capability = z.enum(["server_agents"]);
export type Capability = z.infer<typeof Capability>;

export const OrgName = z.string().trim().min(1).max(60);

export type Caller = {
	platform: boolean;
	role: OrgRole | null;
	capabilities: readonly Capability[];
	selfServe: boolean;
};

export type Standing = "platform" | OrgRole | "self-serve";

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
			readonly rolesNeed?: Capability;
	  };

export const policy = {
	createOrg: { on: "server", by: ["platform", "self-serve"] },
	listAccounts: { on: "server", by: ["platform"] },
	resetPassword: { on: "server", by: ["platform"] },
	revokeMachinesOf: { on: "server", by: ["platform"] },
	listOrgDeliveries: { on: "org", by: ["owner", "admin", "member"] },
	createOrgDelivery: { on: "org", by: ["owner", "admin", "member"] },
	readEveryOrgDelivery: { on: "org", by: [] },
	listOrgMembers: { on: "org", by: ["owner", "admin", "member"] },
	inviteMemberOrAdmin: { on: "org", by: ["owner", "admin"] },
	inviteOrgOwner: { on: "org", by: ["owner"] },
	setOrgCapability: { on: "org", by: ["platform"] },
	chooseServerWorkspace: { on: "org", by: ["platform"] },
	runServerAgents: {
		on: "org",
		by: ["platform", "owner", "admin"],
		rolesNeed: "server_agents",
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
			const needs = rule.on === "org" ? rule.rolesNeed : undefined;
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

export const inviteAction = (role: OrgRole) =>
	role === "owner" ? "inviteOrgOwner" : "inviteMemberOrAdmin";

export const mayInviteSomeone = (caller: Caller) =>
	OrgRole.options.some((role) => may(inviteAction(role), caller));

export const deliveryInvitesAdmitGuests = true;

export const deliveryInviteSignupJoinsOrg = true;

export const newOrgCapabilities: readonly Capability[] = [];
