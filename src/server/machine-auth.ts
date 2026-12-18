import type { Context } from "hono";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { unauthenticated } from "./http.ts";
import { hashToken } from "./modules/accounts/index.ts";
import type { MachineRecord, Store } from "./store.ts";

const bearer = /^Bearer\s+(\S+)$/i;

export function createMachineAuthenticator(
	store: Pick<Store, "machineByToken">,
) {
	return (
		handler: (
			c: Context,
			machine: MachineRecord,
			tokenHash: string,
		) => Response | Promise<Response>,
	) =>
		async (c: Context): Promise<Response> => {
			const token = MachineToken.safeParse(
				c.req.header("authorization")?.match(bearer)?.[1],
			);
			if (!token.success) return unauthenticated(c);
			const tokenHash = hashToken(token.data);
			const machine = await store.machineByToken(tokenHash);
			if (machine === undefined) return unauthenticated(c);
			return handler(c, machine, tokenHash);
		};
}
