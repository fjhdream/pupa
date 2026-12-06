import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import type { z } from "zod";
import { UserId } from "../../../../../packages/contract/src/ids.ts";
import { type Action, may } from "../../../../../packages/contract/src/orgs.ts";
import {
	type PasswordReset,
	type RevokedMachines,
	type User,
	type UserList,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import type { Callers } from "../../../callers.ts";
import {
	type Gate,
	gateAgainAfter,
	mount,
	notFound,
	refuse,
} from "../../../http.ts";
import type { MachineRecord } from "../../../store.ts";
import type { DurableRunCoordinator } from "../../runs/index.ts";
import type { Passwords } from "../auth.ts";
import type { Sessions } from "../sessions.ts";
import type { AccountsStore } from "../store.ts";

type Reset = {
	userId: UserId;
	temporaryPassword: string;
	passwordHash: string;
};

export const userRoutes = (
	app: Hono,
	{
		store,
		sessions,
		passwords,
		coordinator,
		callers,
		log,
	}: {
		store: AccountsStore;
		sessions: Sessions;
		callers: Callers;
		passwords: Passwords;
		coordinator: DurableRunCoordinator;
		log: Logger;
	},
) => {
	const allowedTo =
		(action: Action, phrase: string): Gate<[User]> =>
		(handler) =>
			sessions.required((c, user) =>
				may(action, callers.of(user))
					? handler(c, user)
					: refuse(c, { kind: "admin_only", action: phrase }),
			);

	mount(
		app,
		webApi.users,
		allowedTo(
			"listAccounts",
			"list the accounts",
		)(async (c) =>
			c.json({ users: await store.users() } satisfies z.infer<typeof UserList>),
		),
	);

	mount(
		app,
		webApi.resetPassword,
		gateAgainAfter<[User], Reset>(
			allowedTo("resetPassword", "reset a password"),
			async (c) => {
				const id = UserId.safeParse(c.req.param("id"));
				const target = id.success
					? await store.accountById(id.data)
					: undefined;
				if (target === undefined) return { ok: false, response: notFound(c) };
				const temporaryPassword = randomBytes(12).toString("base64url");
				const passwordHash = await passwords.hash(temporaryPassword);
				return {
					ok: true,
					value: { userId: target.user.id, temporaryPassword, passwordHash },
				};
			},
			async (c, { userId, temporaryPassword, passwordHash }, admin) => {
				await store.transaction("accounts", async () => {
					await store.setPasswordHash(userId, passwordHash);
					await sessions.endAllOf(userId);
				});
				log.info("user.password_reset", { userId, by: admin.id });
				return c.json({ temporaryPassword } satisfies PasswordReset);
			},
		),
	);

	mount(
		app,
		webApi.revokeMachinesOf,
		allowedTo(
			"revokeMachinesOf",
			"revoke someone's machines",
		)(async (c, admin) => {
			const id = UserId.safeParse(c.req.param("id"));
			const target = id.success ? await store.accountById(id.data) : undefined;
			if (target === undefined) return notFound(c);
			const ownerId = target.user.id;
			const at = new Date().toISOString();
			const revoked = await store.transaction("accounts", async () => {
				const revoked: MachineRecord[] = [];
				for (const machine of await store.machinesOf(ownerId)) {
					if (await store.revokeMachine(machine.id, ownerId, at)) {
						revoked.push(machine);
					}
				}
				return revoked;
			});
			for (const machine of revoked) {
				await coordinator.revokeMachine(machine.id);
			}
			log.info("user.machines_revoked", {
				userId: ownerId,
				by: admin.id,
				count: revoked.length,
			});
			return c.json({ revoked: revoked.length } satisfies RevokedMachines);
		}),
	);
};
