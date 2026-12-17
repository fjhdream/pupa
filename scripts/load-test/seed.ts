// Builds the people, rooms, machines and agents a scenario needs through
// the server's own HTTP API, as people would.

import { DeliveryId } from "../../packages/contract/src/ids.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	AddAgentResponse,
	CreatedInvite,
	CreatedMachine,
	Delivery,
	InviteToken,
	paths,
} from "../../packages/contract/src/web-api.ts";
import type { Worker } from "./cluster.ts";
import { split } from "./share.ts";
import type { Seat } from "./worker.ts";

const password = "load-test-password";

export type Api = ReturnType<typeof apiAt>;

export const apiAt = (url: string) => {
	const call = async (
		path: string,
		{
			cookie,
			body,
			method = body === undefined ? "GET" : "POST",
		}: { cookie?: string; body?: unknown; method?: string } = {},
	) => {
		for (let attempt = 0; ; attempt += 1) {
			const response = await fetch(new URL(path, url), {
				method,
				headers: {
					[contractHeader]: String(contractVersion.web),
					...(cookie === undefined ? {} : { cookie }),
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			// Password hashing has a queue of 64. Wait when it is full.
			if (response.status === 429 && attempt < 50) {
				await response.body?.cancel();
				await new Promise((resolve) => setTimeout(resolve, 200));
				continue;
			}
			if (!response.ok) {
				throw new Error(
					`${method} ${path} answered ${response.status}: ${await response.text()}`,
				);
			}
			const cookiePair = response.headers.get("set-cookie")?.split(";")[0];
			const text = await response.text();
			return {
				json: (text === "" ? null : JSON.parse(text)) as unknown,
				cookie: cookiePair,
			};
		}
	};
	return {
		setup: async () => {
			const { cookie } = await call(paths.signup, {
				body: {
					email: "admin@load.test",
					displayName: "Admin",
					password,
					orgName: "Load Test",
				},
			});
			return cookie ?? "";
		},
		createRoom: async (cookie: string, title: string): Promise<string> =>
			Delivery.parse(
				(await call(paths.deliveries, { cookie, body: { title } })).json,
			).id,
		invite: async (
			cookie: string,
			deliveryId: string,
			email: string,
		): Promise<string> =>
			CreatedInvite.parse(
				(
					await call(paths.invites(DeliveryId.parse(deliveryId)), {
						cookie,
						body: { email },
					})
				).json,
			).token,
		signUp: async (token: string, displayName: string) => {
			const { cookie } = await call(
				paths.signupWithInvite(InviteToken.parse(token)),
				{
					body: { displayName, password },
				},
			);
			return cookie ?? "";
		},
		login: async (email: string) => {
			const { cookie } = await call(paths.login, { body: { email, password } });
			return cookie ?? "";
		},
		createMachine: async (cookie: string, name: string) => {
			const { json } = await call(paths.machines, { cookie, body: { name } });
			const created = CreatedMachine.parse(json);
			return {
				id: created.machine.id as string,
				token: created.token as string,
			};
		},
		addAgent: async (
			cookie: string,
			deliveryId: string,
			handle: string,
			machineId: string,
		): Promise<string> =>
			AddAgentResponse.parse(
				(
					await call(paths.agents(DeliveryId.parse(deliveryId)), {
						cookie,
						body: {
							handle,
							displayName: handle,
							runner: "claude-code",
							model: "claude-haiku-5-5",
							host: { kind: "machine", machineId, acceptsRoomCommands: true },
						},
					})
				).json,
			).memberId,
	};
};

// Runs work over items with a bound on how many are in flight.
export const inBatches = async <T, R>(
	items: readonly T[],
	limit: number,
	work: (item: T, index: number) => Promise<R>,
) => {
	const results = Array.from({ length: items.length }) as R[];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			for (let index = next++; index < items.length; index = next++) {
				results[index] = await work(items[index] as T, index);
			}
		}),
	);
	return results;
};

export const range = (count: number) =>
	Array.from({ length: count }, (_, index) => index);

// Accounts that will open room feeds: each one a room of its own, signed in
// several times, so the server's per-session and per-account caps hold.
export const seedFeedAccounts = async (
	api: Api,
	admin: string,
	lobby: string,
	accounts: number,
	sessionsPerAccount: number,
) =>
	inBatches(range(accounts), 32, async (index) => {
		const email = `feed${index}@load.test`;
		const first = await api.signUp(
			await api.invite(admin, lobby, email),
			`Feed ${index}`,
		);
		const room = await api.createRoom(first, `Feed room ${index}`);
		const sessions = [first];
		for (let more = 1; more < sessionsPerAccount; more += 1)
			sessions.push(await api.login(email));
		return { room, sessions };
	});

export type RoomPlan = {
	deliveryId: string;
	seats: Seat[];
	tokens: string[];
};

// Rooms of people and agents. Person 0 owns the room. Agent i runs on the
// machine of person i % people.
export const seedRooms = async (
	api: Api,
	workers: readonly Worker[],
	{
		rooms,
		people,
		agents,
		admin,
		lobby,
		machinesPerSecond,
	}: {
		rooms: number;
		people: number;
		agents: number;
		admin: string;
		lobby: string;
		machinesPerSecond: number;
	},
): Promise<RoomPlan[]> => {
	const built = await inBatches(range(rooms), 16, async (room) => {
		const owner = await api.signUp(
			await api.invite(admin, lobby, `r${room}p0@load.test`),
			`R${room} P0`,
		);
		const deliveryId = await api.createRoom(owner, `Room ${room}`);
		const cookies = [owner];
		for (let person = 1; person < people; person += 1) {
			cookies.push(
				await api.signUp(
					await api.invite(owner, deliveryId, `r${room}p${person}@load.test`),
					`R${room} P${person}`,
				),
			);
		}
		const machines = [];
		for (let person = 0; person < Math.min(people, agents); person += 1) {
			machines.push(
				await api.createMachine(cookies[person] ?? owner, `r${room}m${person}`),
			);
		}
		return { deliveryId, cookies, machines };
	});
	// Machines connect from the worker that will also hold the room.
	const held = split(built, workers.length);
	await Promise.all(
		workers.map((worker, index) =>
			worker.ask({
				kind: "machines-start",
				tokens: (held[index] ?? []).flatMap((room) =>
					room.machines.map((machine) => machine.token),
				),
				perSecond: machinesPerSecond / workers.length,
			}),
		),
	);
	const handles = range(agents).map((agent) => `agent${agent}`);
	await inBatches(built, 16, async (room) => {
		for (const [agent, handle] of handles.entries()) {
			const person = agent % room.machines.length;
			const machine = room.machines[person];
			if (machine === undefined) continue;
			await api.addAgent(
				room.cookies[person] ?? "",
				room.deliveryId,
				handle,
				machine.id,
			);
		}
	});
	return built.map((room) => ({
		deliveryId: room.deliveryId,
		seats: room.cookies.map((cookie) => ({
			deliveryId: room.deliveryId,
			cookie,
			agents: handles,
		})),
		tokens: room.machines.map((machine) => machine.token),
	}));
};
