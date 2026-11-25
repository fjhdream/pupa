import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import type { z } from "zod";
import {
	type PasswordReset,
	paths,
	type RevokedMachines,
	type User,
	type UserList,
} from "../../shared/api.ts";
import { UserId } from "../../shared/ids.ts";
import type { Passwords } from "../auth.ts";
import { type Gate, gateAgainAfter, notFound, refuse } from "../http.ts";
import type { Logger } from "../log.ts";
import type { MachineHub } from "../machines.ts";
import type { Sessions } from "../sessions.ts";
import type { Store } from "../store.ts";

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
		machines,
		log,
	}: {
		store: Store;
		sessions: Sessions;
		passwords: Passwords;
		machines: MachineHub;
		log: Logger;
	},
) => {
	const asAdmin =
		(action: string): Gate<[User]> =>
		(handler) =>
			sessions.required((c, user) =>
				user.isAdmin
					? handler(c, user)
					: refuse(c, { kind: "admin_only", action }),
			);

	app.get(
		paths.users,
		asAdmin("list the accounts")((c) =>
			c.json({ users: store.users() } satisfies z.infer<typeof UserList>),
		),
	);

	app.post(
		"/api/users/:id/password-reset",
		gateAgainAfter<[User], Reset>(
			asAdmin("reset a password"),
			async (c) => {
				const id = UserId.safeParse(c.req.param("id"));
				const target = id.success ? store.accountById(id.data) : undefined;
				if (target === undefined) return { ok: false, response: notFound(c) };
				const temporaryPassword = randomBytes(12).toString("base64url");
				const passwordHash = await passwords.hash(temporaryPassword);
				return {
					ok: true,
					value: { userId: target.user.id, temporaryPassword, passwordHash },
				};
			},
			(c, { userId, temporaryPassword, passwordHash }, admin) => {
				store.transaction(() => {
					store.setPasswordHash(userId, passwordHash);
					sessions.endAllOf(userId);
				});
				log.info("user.password_reset", { userId, by: admin.id });
				return c.json({ temporaryPassword } satisfies PasswordReset);
			},
		),
	);

	app.post(
		"/api/users/:id/machines/revoke",
		asAdmin("revoke someone's machines")((c, admin) => {
			const id = UserId.safeParse(c.req.param("id"));
			const target = id.success ? store.accountById(id.data) : undefined;
			if (target === undefined) return notFound(c);
			const ownerId = target.user.id;
			const at = new Date().toISOString();
			const revoked = store.transaction(() =>
				store
					.machinesOf(ownerId)
					.filter((machine) => store.revokeMachine(machine.id, ownerId, at)),
			);
			for (const machine of revoked) machines.drop(machine.id);
			log.info("user.machines_revoked", {
				userId: ownerId,
				by: admin.id,
				count: revoked.length,
			});
			return c.json({ revoked: revoked.length } satisfies RevokedMachines);
		}),
	);
};
