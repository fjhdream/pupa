import { z } from "zod";
import { noNul } from "./text.ts";

export const OrgRole = z.enum(["owner", "admin", "member"]);
export type OrgRole = z.infer<typeof OrgRole>;

export const Capability = z.enum(["server_agents"]);
export type Capability = z.infer<typeof Capability>;

export const OrgName = noNul(z.string().trim().min(1).max(60));

export type Caller = {
	role: OrgRole | null;
	capabilities: readonly Capability[];
	selfServe: boolean;
};

export type Standing = OrgRole | "self-serve";

export const standingsOn = {
	server: ["self-serve"],
	org: ["self-serve", ...OrgRole.options],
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
	createOrg: { on: "server", by: ["self-serve"] },
	listOrgDeliveries: { on: "org", by: ["owner", "admin", "member"] },
	createOrgDelivery: { on: "org", by: ["owner", "admin", "member"] },
	readEveryOrgDelivery: { on: "org", by: [] },
	listOrgMembers: { on: "org", by: ["owner", "admin"] },
	inviteMemberOrAdmin: { on: "org", by: ["owner", "admin"] },
	inviteOrgOwner: { on: "org", by: ["owner"] },
	runServerAgents: {
		on: "org",
		by: ["owner", "admin"],
		rolesNeed: "server_agents",
	},
	runSandboxAgents: { on: "org", by: ["owner", "admin"] },
} as const satisfies Record<string, Rule>;

export type Action = keyof typeof policy;

const holds = (standing: Standing, rule: Rule, caller: Caller): boolean => {
	switch (standing) {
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
