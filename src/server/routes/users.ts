import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import type { z } from "zod";
import {
	type PasswordReset,
	paths,
	type RevokedMachines,
	type UserList,
} from "../../shared/api.ts";
import { UserId } from "../../shared/ids.ts";
import type { Services } from "../app.ts";
import { notFound, refuse } from "../http.ts";

export const userRoutes = (
	app: Hono,
	{ store, sessions, passwords, machines, log }: Services,
) => {
	app.get(
		paths.users,
		sessions.required((c, user) =>
			user.isAdmin
				? c.json({ users: store.users() } satisfies z.infer<typeof UserList>)
				: refuse(c, { kind: "admin_only", action: "list the accounts" }),
		),
	);

	app.post(
		"/api/users/:id/password-reset",
		sessions.required(async (c, admin) => {
			if (!admin.isAdmin) {
				return refuse(c, { kind: "admin_only", action: "reset a password" });
			}
			const id = UserId.safeParse(c.req.param("id"));
			const target = id.success ? store.accountById(id.data) : undefined;
			if (target === undefined) return notFound(c);
			const temporaryPassword = randomBytes(12).toString("base64url");
			const passwordHash = await passwords.hash(temporaryPassword);
			store.transaction(() => {
				store.setPasswordHash(target.user.id, passwordHash);
				sessions.endAllOf(target.user.id);
			});
			log.info("user.password_reset", {
				userId: target.user.id,
				by: admin.id,
			});
			return c.json({ temporaryPassword } satisfies PasswordReset);
		}),
	);

	app.post(
		"/api/users/:id/machines/revoke",
		sessions.required((c, admin) => {
			if (!admin.isAdmin) {
				return refuse(c, {
					kind: "admin_only",
					action: "revoke someone's machines",
				});
			}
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
