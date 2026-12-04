import type { OrgId } from "../../packages/contract/src/ids.ts";
import type { Caller } from "../../packages/contract/src/orgs.ts";
import type { User } from "../../packages/contract/src/web-api.ts";
import type { OrgStanding, Store } from "./store.ts";

// Builds the Caller that orgs.ts's policy table judges. Every permission the
// server checks reads User.isAdmin only through here.
export const callersOver = (store: Store, selfServe: boolean) => {
	// A person, or nobody signed in, in an org where they hold `standing`.
	// Without a standing they have no role there, and with no role an org's
	// capabilities decide nothing, so a platform-wide action needs none.
	const of = (
		user: User | undefined,
		standing?: Pick<OrgStanding, "role" | "capabilities">,
	): Caller => ({
		platform: user?.isAdmin === true,
		role: standing?.role ?? null,
		capabilities: standing?.capabilities ?? [],
		selfServe,
	});
	return {
		of,
		in: async (user: User, orgId: OrgId) =>
			of(user, await store.orgStanding(orgId, user.id)),
	};
};

export type Callers = ReturnType<typeof callersOver>;
