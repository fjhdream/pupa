import type { OrgId } from "../../packages/contract/src/ids.ts";
import type { Caller } from "../../packages/contract/src/orgs.ts";
import type { User } from "../../packages/contract/src/web-api.ts";
import type { OrgStanding, Store } from "./store.ts";

export const callersOver = (
	store: Store,
	selfServe: boolean,
	serverAgents = true,
) => {
	const of = (
		_user: User | undefined,
		standing?: Pick<OrgStanding, "role" | "capabilities">,
	): Caller => ({
		role: standing?.role ?? null,
		capabilities:
			serverAgents && standing?.role !== undefined && standing.role !== null
				? ["server_agents"]
				: [],
		selfServe,
	});
	return {
		of,
		in: async (user: User, orgId: OrgId) =>
			of(user, await store.orgStanding(orgId, user.id)),
	};
};

export type Callers = ReturnType<typeof callersOver>;
