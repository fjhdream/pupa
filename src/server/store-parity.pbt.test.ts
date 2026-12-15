import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { Handle } from "../../packages/contract/src/events.ts";
import {
	ClientMessageId,
	DeliveryId,
	MachineConnectionId,
	MachineId,
	MemberId,
	MessageId,
	OrgId,
	RunId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import type { OrgRole } from "../../packages/contract/src/orgs.ts";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { defaultOrgId, StaleRoomLeaseError, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";

const baseMs = Date.parse("2026-12-09T00:00:00.000Z");
const pullContract = String(contractVersion.machine);
const iso = (ms: number) => new Date(ms).toISOString();
const id = <T>(prefix: string, n: number, schema: { parse(v: unknown): T }) =>
	schema.parse(`${prefix}_${n.toString(36).padStart(16, "0")}`);

const usersPool = [
	{
		id: id("usr", 1, UserId),
		email: Email.parse("u1@example.com"),
		displayName: "Ada",
		isAdmin: true,
	},
	{
		id: id("usr", 2, UserId),
		email: Email.parse("u2@example.com"),
		displayName: "Ben",
		isAdmin: false,
	},
] as const satisfies readonly User[];
const orgPool = [
	defaultOrgId,
	id("org", 1, OrgId),
	id("org", 2, OrgId),
] as const;
const dlvPool = [id("dlv", 1, DeliveryId), id("dlv", 2, DeliveryId)] as const;
const mchPool = [id("mch", 1, MachineId), id("mch", 2, MachineId)] as const;
const connPool = [
	id("mcn", 1, MachineConnectionId),
	id("mcn", 2, MachineConnectionId),
] as const;
const cmsgPool = [
	id("cmsg", 1, ClientMessageId),
	id("cmsg", 2, ClientMessageId),
	id("cmsg", 3, ClientMessageId),
] as const;
const runPool = [
	id("run", 1, RunId),
	id("run", 2, RunId),
	id("run", 3, RunId),
	id("run", 4, RunId),
] as const;
const agentPool = [id("mem", 10, MemberId), id("mem", 11, MemberId)] as const;
const holders = ["gw-a", "gw-b"] as const;

type Outcome<T> =
	| { ok: true; value: T }
	| { ok: false; kind: "stale_lease"; deliveryId: DeliveryId; epoch: number }
	| { ok: false; kind: "error" };

const capture = async <T>(work: () => Promise<T>): Promise<Outcome<T>> => {
	try {
		return { ok: true, value: await work() };
	} catch (error) {
		if (error instanceof StaleRoomLeaseError) {
			return {
				ok: false,
				kind: "stale_lease",
				deliveryId: error.deliveryId,
				epoch: error.expectedEpoch,
			};
		}
		return { ok: false, kind: "error" };
	}
};

type ParityModel = {
	clockMs: number;
	serial: number;
	createdOrgs: Set<OrgId>;
	deliveries: Map<DeliveryId, { seq: number; ownerMemberId: MemberId }>;
	createdMachines: Set<MachineId>;
	insertedRuns: Set<RunId>;
};

type ParityReal = {
	sqlite: Store;
	postgres?: Store;
};

type Op =
	| ["createOrg", number, number]
	| ["addOrgMember", number, number, OrgRole]
	| ["setOrgCap", number, boolean]
	| ["createDelivery", number, number, number]
	| ["acquireLease", number, number, number]
	| ["appendEvents", number, number, boolean]
	| ["claimClientMsg", number, number, boolean]
	| ["upsertMachine", number, number, number]
	| ["heartbeatMachine", number, number, boolean, boolean]
	| ["disconnectMachine", number, number]
	| ["revokeMachine", number, number]
	| ["insertRun", number, number, number, number]
	| ["claimRuns", number, number, number]
	| ["cancelRun", number]
	| ["recordSteps", number, boolean, number]
	| ["settleRun", number, boolean, boolean];

const snapshotOf = async (store: Store, m: ParityModel) => {
	const orgIds = [...m.createdOrgs].sort();
	const dlvIds = [...m.deliveries.keys()].sort();
	const mchIds = [...m.createdMachines].sort();
	const runIds = [...m.insertedRuns].sort();

	const orgs = await Promise.all(usersPool.map((u) => store.orgsOf(u.id)));
	const orgDetails = await Promise.all(
		orgIds.map(async (orgId) => ({
			orgId,
			members: await store.orgMembers(orgId),
			standings: await Promise.all(
				usersPool.map((u) => store.orgStanding(orgId, u.id)),
			),
			deliveries: await store.deliveriesInOrg(orgId),
			deliveriesForU0: await store.deliveriesInOrgFor(orgId, usersPool[0].id),
		})),
	);
	const deliveries = await store.deliveries();
	const deliveriesForUsers = await Promise.all(
		usersPool.map((u) => store.deliveriesForUser(u.id)),
	);
	const unfinishedDeliveries = (
		await store.deliveriesWithUnfinishedRuns()
	).sort();
	const roomDetails = await Promise.all(
		dlvIds.map(async (deliveryId) => {
			const ownerMemberId = m.deliveries.get(deliveryId)?.ownerMemberId;
			return {
				deliveryId,
				delivery: await store.delivery(deliveryId),
				seats: await Promise.all(
					usersPool.map((u) => store.roomSeat(deliveryId, u.id)),
				),
				members: await store.roomMembers(deliveryId),
				lease: await store.roomLease(deliveryId),
				events: await store.eventsAfter(deliveryId, 0),
				clientMsgs:
					ownerMemberId === undefined
						? []
						: await Promise.all(
								cmsgPool.map((clientMessageId) =>
									store.messageByClientId({
										deliveryId,
										authorId: ownerMemberId,
										clientMessageId,
									}),
								),
							),
			};
		}),
	);
	const machines = await Promise.all(
		usersPool.map(async (u) => ({
			list: await store.machinesOf(u.id),
			states: await store.machineStatesOf(u.id),
		})),
	);
	const machineDetails = await Promise.all(
		mchIds.map(async (id) => ({
			id,
			state: await store.machineState(id),
			runs: await store.durableRunsOfMachine(id),
		})),
	);
	const runs = {
		unfinished: await store.unfinishedDurableRuns(),
		byId: await Promise.all(runIds.map((r) => store.durableRun(r))),
	};
	return {
		orgs,
		orgDetails,
		deliveries,
		deliveriesForUsers,
		unfinishedDeliveries,
		roomDetails,
		machines,
		machineDetails,
		runs,
	};
};

const runBoth = async <T>(
	r: ParityReal,
	fn: (store: Store) => Promise<T>,
): Promise<Outcome<T>> => {
	const left = await capture(() => fn(r.sqlite));
	const pgStore = r.postgres;
	if (pgStore !== undefined) {
		const right = await capture(() => fn(pgStore));
		assert.deepEqual(
			right,
			left,
			"PostgreSQL and SQLite returned different operation results",
		);
	}
	return left;
};

const execParityOp = async (op: Op, m: ParityModel, r: ParityReal) => {
	m.clockMs += 1_000;
	const at = iso(m.clockMs);
	switch (op[0]) {
		case "createOrg": {
			const orgId = orgPool[op[1]];
			const owner = usersPool[op[2]];
			if (!orgId || !owner) break;
			const res = await runBoth(r, (s) =>
				s.createOrg(
					{ id: orgId, name: `Org-${op[1]}`, createdAt: at },
					owner.id,
				),
			);
			if (res.ok) m.createdOrgs.add(orgId);
			break;
		}
		case "addOrgMember": {
			const orgId = orgPool[op[1]];
			const user = usersPool[op[2]];
			if (!orgId || !user) break;
			await runBoth(r, (s) => s.addOrgMember(orgId, user.id, op[3], at));
			break;
		}
		case "setOrgCap": {
			const orgId = orgPool[op[1]];
			if (!orgId) break;
			await runBoth(r, (s) =>
				s.setOrgCapability(orgId, "server_agents", op[2], at),
			);
			break;
		}
		case "createDelivery": {
			const deliveryId = dlvPool[op[1]];
			const orgId = orgPool[op[2]];
			const owner = usersPool[op[3]];
			if (!deliveryId || !orgId || !owner) break;
			const ownerMemberId = id("mem", op[1] + 1, MemberId);
			const res = await runBoth(r, async (s) => {
				await s.insertDelivery({
					id: deliveryId,
					title: `Dlv-${op[1]}`,
					brief: "",
					ownerId: ownerMemberId,
					createdAt: at,
					orgId,
				});
				const lease = await s.acquireRoomLease(
					deliveryId,
					holders[0],
					at,
					iso(m.clockMs + 10_000),
				);
				assert.ok(lease);
				await s.appendRoomEvents({
					deliveryId,
					holderId: holders[0],
					epoch: lease.epoch,
					events: [
						{
							deliveryId,
							seq: 1,
							at,
							kind: "member.joined",
							member: {
								id: ownerMemberId,
								kind: "human",
								userId: owner.id,
								handle: Handle.parse(`u${op[3]}`),
								displayName: owner.displayName,
								role: "owner",
							},
						},
					],
				});
				return lease.epoch;
			});
			if (res.ok) m.deliveries.set(deliveryId, { seq: 1, ownerMemberId });
			break;
		}
		case "acquireLease": {
			const deliveryId = dlvPool[op[1]];
			const holder = holders[op[2]];
			if (!deliveryId || !holder) break;
			m.clockMs += op[3];
			const nowAt = iso(m.clockMs);
			const expAt = iso(m.clockMs + 5_000);
			await runBoth(r, (s) =>
				s.acquireRoomLease(deliveryId, holder, nowAt, expAt),
			);
			break;
		}
		case "appendEvents": {
			const deliveryId = dlvPool[op[1]];
			const holder = holders[op[2]];
			const info = deliveryId ? m.deliveries.get(deliveryId) : undefined;
			if (!deliveryId || !holder || !info) break;
			const currentLease = await r.sqlite.roomLease(deliveryId);
			if (!currentLease) break;
			const epoch = op[3] ? currentLease.epoch + 1 : currentLease.epoch;
			const nextSeq = info.seq + 1;
			const msgId = id("msg", m.serial++, MessageId);
			const res = await runBoth(r, (s) =>
				s.appendRoomEvents({
					deliveryId,
					holderId: holder,
					epoch,
					events: [
						{
							deliveryId,
							seq: nextSeq,
							at,
							kind: "message.posted",
							message: {
								id: msgId,
								authorId: info.ownerMemberId,
								body: `msg-${nextSeq}`,
								mentions: [],
							},
						},
					],
				}),
			);
			if (res.ok) info.seq = nextSeq;
			break;
		}
		case "claimClientMsg": {
			const deliveryId = dlvPool[op[1]];
			const clientMessageId = cmsgPool[op[2]];
			const info = deliveryId ? m.deliveries.get(deliveryId) : undefined;
			if (!deliveryId || !clientMessageId || !info) break;
			const msgId = id("msg", m.serial++, MessageId);
			const key = {
				deliveryId,
				authorId: info.ownerMemberId,
				clientMessageId,
			};
			if (op[3]) {
				const rollbackRes = await runBoth(r, (s) =>
					s.transaction(deliveryId, async () => {
						await s.claimClientMessageId(key, msgId);
						throw new Error("intentional_rollback");
					}),
				);
				assert.equal(rollbackRes.ok, false);
			} else {
				await runBoth(r, (s) => s.claimClientMessageId(key, msgId));
			}
			break;
		}
		case "upsertMachine": {
			const machineId = mchPool[op[1]];
			const owner = usersPool[op[2]];
			const connId = connPool[op[3]];
			if (!machineId || !owner || !connId) break;
			if (!m.createdMachines.has(machineId)) {
				const res = await runBoth(r, async (s) => {
					await s.insertMachine(
						{
							id: machineId,
							ownerId: owner.id,
							name: `Box-${op[1]}`,
							createdAt: at,
						},
						`hash_${machineId}`,
					);
					return s.connectMachineSession({
						id: machineId,
						connectionId: connId,
						contractVersion: pullContract,
						at,
					});
				});
				if (res.ok) m.createdMachines.add(machineId);
			} else {
				await runBoth(r, async (s) => {
					await s.touchMachine(machineId, at);
					return s.connectMachineSession({
						id: machineId,
						connectionId: connId,
						contractVersion: pullContract,
						at,
					});
				});
			}
			break;
		}
		case "heartbeatMachine": {
			const machineId = mchPool[op[1]];
			const connId = connPool[op[2]];
			if (!machineId || !connId) break;
			await runBoth(r, (s) =>
				s.heartbeatMachine({
					id: machineId,
					connectionId: connId,
					register: op[3],
					contractVersion: pullContract,
					...(op[4] ? { programs: readyReport() } : {}),
					at,
				}),
			);
			break;
		}
		case "disconnectMachine": {
			const machineId = mchPool[op[1]];
			const connId = connPool[op[2]];
			if (!machineId || !connId) break;
			await runBoth(r, (s) =>
				s.disconnectMachineSession({
					id: machineId,
					connectionId: connId,
					at,
					graceMs: 10_000,
					anchorAtDisconnect: true,
				}),
			);
			break;
		}
		case "revokeMachine": {
			const machineId = mchPool[op[1]];
			const owner = usersPool[op[2]];
			if (!machineId || !owner) break;
			await runBoth(r, (s) => s.revokeMachine(machineId, owner.id, at));
			break;
		}
		case "insertRun": {
			const runId = runPool[op[1]];
			const deliveryId = dlvPool[op[2]];
			const machineId = mchPool[op[3]];
			const agentId = agentPool[op[4]];
			if (!runId || !deliveryId || !machineId || !agentId) break;
			const msgId = id("msg", m.serial++, MessageId);
			const queuedSeq = op[1] * 2 + 2;
			const res = await runBoth(r, (s) =>
				s.insertDurableRun({
					id: runId,
					deliveryId,
					agentId,
					triggerMessageId: msgId,
					queuedSeq,
					hostKind: "machine",
					machineId,
					machineName: `Box-${op[3]}`,
					runner: "claude-code",
					createdAt: at,
				}),
			);
			if (res.ok) m.insertedRuns.add(runId);
			break;
		}
		case "claimRuns": {
			const machineId = mchPool[op[1]];
			const connId = connPool[op[2]];
			if (!machineId || !connId) break;
			await runBoth(r, (s) =>
				s.claimMachineRuns({
					machineId,
					connectionId: connId,
					readyRunners: ["claude-code"],
					limit: op[3],
					nowIso: at,
					leaseExpiresAtIso: iso(m.clockMs + 10_000),
				}),
			);
			break;
		}
		case "cancelRun": {
			const runId = runPool[op[1]];
			if (!runId) break;
			await runBoth(r, (s) => s.requestDurableRunCancel(runId, at));
			break;
		}
		case "recordSteps": {
			const runId = runPool[op[1]];
			if (!runId) break;
			const cur = await r.sqlite.durableRun(runId);
			const epoch = cur ? (op[2] ? cur.leaseEpoch + 1 : cur.leaseEpoch) : 1;
			await runBoth(r, (s) =>
				s.recordDurableRunSteps({
					runId,
					epoch,
					batch: op[3],
					count: 1,
					maxSteps: 10,
					updatedAt: at,
				}),
			);
			break;
		}
		case "settleRun": {
			const runId = runPool[op[1]];
			if (!runId) break;
			const cur = await r.sqlite.durableRun(runId);
			const epoch = cur ? (op[2] ? cur.leaseEpoch + 1 : cur.leaseEpoch) : 1;
			await runBoth(r, (s) =>
				s.settleDurableRun({
					runId,
					epoch,
					requireUncancelled: op[3],
					updatedAt: at,
				}),
			);
			break;
		}
		default: {
			const exhaustive: never = op[0];
			throw new Error(`Unhandled parity op: ${String(exhaustive)}`);
		}
	}
};

const toParityCmd = (op: Op): fc.AsyncCommand<ParityModel, ParityReal> => ({
	check: (m) => {
		if (op[0] === "createOrg") return op[1] > 0;
		if (op[0] === "addOrgMember" || op[0] === "setOrgCap") {
			const orgId = orgPool[op[1]];
			return orgId !== undefined && m.createdOrgs.has(orgId);
		}
		if (op[0] === "createDelivery") {
			const dlvId = dlvPool[op[1]];
			const orgId = orgPool[op[2]];
			return (
				dlvId !== undefined &&
				orgId !== undefined &&
				!m.deliveries.has(dlvId) &&
				m.createdOrgs.has(orgId)
			);
		}
		if (
			op[0] === "acquireLease" ||
			op[0] === "appendEvents" ||
			op[0] === "claimClientMsg"
		) {
			const dlvId = dlvPool[op[1]];
			return dlvId !== undefined && m.deliveries.has(dlvId);
		}
		if (
			op[0] === "heartbeatMachine" ||
			op[0] === "disconnectMachine" ||
			op[0] === "revokeMachine" ||
			op[0] === "claimRuns"
		) {
			const mchId = mchPool[op[1]];
			return mchId !== undefined && m.createdMachines.has(mchId);
		}
		if (op[0] === "insertRun") {
			const dlvId = dlvPool[op[2]];
			const mchId = mchPool[op[3]];
			return (
				dlvId !== undefined &&
				mchId !== undefined &&
				m.deliveries.has(dlvId) &&
				m.createdMachines.has(mchId)
			);
		}
		if (
			op[0] === "cancelRun" ||
			op[0] === "recordSteps" ||
			op[0] === "settleRun"
		) {
			const runId = runPool[op[1]];
			return runId !== undefined && m.insertedRuns.has(runId);
		}
		return true;
	},
	run: async (m, r) => {
		await execParityOp(op, m, r);
		if (r.postgres !== undefined) {
			const [sq, pgSnap] = await Promise.all([
				snapshotOf(r.sqlite, m),
				snapshotOf(r.postgres, m),
			]);
			assert.deepEqual(pgSnap, sq, `State diverged after ${op[0]}`);
		} else {
			await snapshotOf(r.sqlite, m);
		}
	},
	toString: () => `${op[0]}(${op.slice(1).join(",")})`,
});

const b = fc.boolean();
const i01 = fc.integer({ min: 0, max: 1 });
const i02 = fc.integer({ min: 0, max: 2 });
const i03 = fc.integer({ min: 0, max: 3 });
const k = <T extends Op[0]>(tag: T) => fc.constant(tag);
const roleArb = fc.constantFrom<OrgRole>("owner", "admin", "member");

const createDeliveryCmd = fc
	.tuple(k("createDelivery"), i01, i02, i01)
	.map(toParityCmd);
const upsertMachineCmd = fc
	.tuple(k("upsertMachine"), i01, i01, i01)
	.map(toParityCmd);
const insertRunCmd = fc
	.tuple(k("insertRun"), i03, i01, i01, i01)
	.map(toParityCmd);
const claimRunsCmd = fc
	.tuple(k("claimRuns"), i01, i01, fc.integer({ min: 1, max: 3 }))
	.map(toParityCmd);

const parityCommands = fc.commands<ParityModel, ParityReal, false>(
	[
		fc
			.tuple(k("createOrg"), fc.integer({ min: 1, max: 2 }), i01)
			.map(toParityCmd),
		fc.tuple(k("addOrgMember"), i02, i01, roleArb).map(toParityCmd),
		fc.tuple(k("setOrgCap"), i02, b).map(toParityCmd),
		createDeliveryCmd,
		createDeliveryCmd,
		fc
			.tuple(k("acquireLease"), i01, i01, fc.constantFrom(0, 6_000))
			.map(toParityCmd),
		fc.tuple(k("appendEvents"), i01, i01, b).map(toParityCmd),
		fc.tuple(k("claimClientMsg"), i01, i02, b).map(toParityCmd),
		upsertMachineCmd,
		upsertMachineCmd,
		fc.tuple(k("heartbeatMachine"), i01, i01, b, b).map(toParityCmd),
		fc.tuple(k("disconnectMachine"), i01, i01).map(toParityCmd),
		fc.tuple(k("revokeMachine"), i01, i01).map(toParityCmd),
		insertRunCmd,
		insertRunCmd,
		claimRunsCmd,
		claimRunsCmd,
		fc.tuple(k("cancelRun"), i03).map(toParityCmd),
		fc
			.tuple(k("recordSteps"), i03, b, fc.integer({ min: 0, max: 2 }))
			.map(toParityCmd),
		fc.tuple(k("settleRun"), i03, b, b).map(toParityCmd),
	],
	{ maxCommands: 36 },
);

const resetPostgresTables = async (client: pg.Client) => {
	await client.query(`
		TRUNCATE room_artifacts, workspace_syncs, workspaces, durable_runs, outbox,
			image_claims, room_image_refs, room_members, room_snapshots, room_leases,
			machines, invites, client_message_ids, events, sessions, deliveries,
			org_invites, org_capabilities, org_members, orgs, users, cluster_setup
			RESTART IDENTITY CASCADE
	`);
	await client.query(
		"INSERT INTO orgs (id, name, created_at) VALUES ($1, $2, $3)",
		[defaultOrgId, "默认团队", iso(baseMs)],
	);
	await client.query(
		"INSERT INTO org_capabilities (org_id, capability, granted_at) VALUES ($1, 'server_agents', $2)",
		[defaultOrgId, iso(baseMs)],
	);
};

const seedUsers = async (store: Store) => {
	for (const user of usersPool) {
		await store.insertUser({ user, passwordHash: "unused" }, iso(baseMs));
	}
};

const freshModel = (): ParityModel => ({
	clockMs: baseMs,
	serial: 100,
	createdOrgs: new Set([defaultOrgId]),
	deliveries: new Map(),
	createdMachines: new Set(),
	insertedRuns: new Set(),
});

test("PBT: SQLite store self-consistency across orgs, rooms, clientMessageIds, machines & durable runs", async () => {
	await fc.assert(
		fc.asyncProperty(parityCommands, async (commands) => {
			const dir = mkdtempSync(join(tmpdir(), "pupa-pbt-sqlite-self-"));
			const sqlite = await openSqliteStore(join(dir, "pupa.sqlite"));
			try {
				await seedUsers(sqlite);
				await fc.asyncModelRun(
					() => ({ model: freshModel(), real: { sqlite } }),
					commands,
				);
			} finally {
				await sqlite.close();
				rmSync(dir, { recursive: true, force: true });
			}
		}),
		pbtOptions("store.sqlite.self-consistency", { runs: 15 }),
	);
});

test("PBT: SQLite vs PostgreSQL differential store behavioral parity", async (t: TestContext) => {
	const adminUrl = process.env.PUPA_TEST_ADMIN_URL?.trim();
	if (!adminUrl) {
		t.skip(
			"PUPA_TEST_ADMIN_URL is not set; run via scripts/with-test-postgres.ts to verify SQLite vs PostgreSQL parity",
		);
		return;
	}
	const dbName = `t_pbt_${randomBytes(6).toString("hex")}`;
	const admin = new pg.Client({ connectionString: adminUrl });
	await admin.connect();
	let pgStore: Store | undefined;
	let resetClient: pg.Client | undefined;
	try {
		await admin.query(`CREATE DATABASE ${dbName}`);
		const url = new URL(adminUrl);
		url.pathname = `/${dbName}`;
		const pgUrl = url.toString();
		const activePg = await openPostgresStore(pgUrl);
		pgStore = activePg;
		const activeReset = new pg.Client({ connectionString: pgUrl });
		resetClient = activeReset;
		await activeReset.connect();

		await fc.assert(
			fc.asyncProperty(parityCommands, async (commands) => {
				const dir = mkdtempSync(join(tmpdir(), "pupa-pbt-parity-"));
				const sqlite = await openSqliteStore(join(dir, "pupa.sqlite"));
				try {
					await resetPostgresTables(activeReset);
					await seedUsers(sqlite);
					await seedUsers(activePg);
					await fc.asyncModelRun(
						() => ({
							model: freshModel(),
							real: { sqlite, postgres: activePg },
						}),
						commands,
					);
				} finally {
					await sqlite.close();
					rmSync(dir, { recursive: true, force: true });
				}
			}),
			pbtOptions("store.sqlite-vs-postgres.parity", { runs: 20 }),
		);
	} finally {
		await resetClient?.end().catch(() => undefined);
		await pgStore?.close().catch(() => undefined);
		await admin
			.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
			.catch(() => undefined);
		await admin.end().catch(() => undefined);
	}
});
