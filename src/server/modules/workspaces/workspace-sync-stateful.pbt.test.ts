import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import {
	type ArtifactId,
	newId,
	type RunId,
	WorkspaceSyncId as SyncId,
} from "../../../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	DisplayName,
	Email,
} from "../../../../packages/contract/src/web-api.ts";
import {
	type ArtifactName as ArtName,
	type WorkspaceFileEntry as FileEntry,
	Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import { executionWorkspace } from "../../../runtime/workspace.ts";
import { defaultOrgId, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { openSqliteStore } from "../../store-sqlite.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { tempDir } from "../../testing.ts";
import { createDirectoryObjectStore } from "../images/object-store.ts";
import {
	WorkspaceSyncAbortedError as AbortErr,
	WorkspaceManifestConflictError as ConflictErr,
	WorkspaceIdempotencyConflictError as IdemErr,
	publishOutboxAndPushServerWorkspace,
	publishRoomArtifact,
	pullServerWorkspace,
} from "./server-workspace.ts";

const t0 = Date.parse("2026-12-09T00:00:00.000Z");
const ttl = 30_000;
const workers = ["worker-a", "worker-b"] as const;
const lineages = ["report.txt", "decks/summary.txt", "data/out.txt"] as const;
const payloads = ["alpha-v1", "beta-v2", "gamma-v3", "delta-v4"] as const;
const deskFiles = [
	["a.txt", "v1"],
	["a.txt", "v2"],
	["b.txt", "v3"],
] as const;

type W = (typeof workers)[number];
type Host = "server" | "machine";
type Mode = "current" | "fenced" | "standalone";
type SSt = "pending" | "running" | "completed" | "failed";
type Lin = (typeof lineages)[number];
type Pay = (typeof payloads)[number];
type OS = ReturnType<typeof createDirectoryObjectStore>;
const iso = (ms: number) => new Date(ms).toISOString();
const t0Iso = iso(t0);
const sha = (x: Uint8Array) =>
	Sha256.parse(createHash("sha256").update(x).digest("hex"));
const sid = (p: string, r: number, s: number) =>
	SyncId.parse(
		`wsy_${p}${r.toString(36).padStart(7, "0")}${s.toString(36).padStart(8, "0")}`,
	);
const ids = <T extends string>(xs: readonly { id: T }[]): T[] =>
	xs.map((x) => x.id).sort();
const { constantFrom: pick, constant: c, tuple: t, nat } = fc;
const b = fc.boolean();

const seedFx = async (store: Store) => {
	const uId = newId.user();
	const dId = newId.delivery();
	const mId = newId.member();
	const mid = newId.machine();
	const conn = newId.machineConnection();
	const sWs = newId.workspace();
	const mWs = newId.workspace();
	const email = Email.parse(`${uId}@pbt.test`);
	const displayName = DisplayName.parse("PBT");
	const user = { id: uId, email, displayName, isAdmin: false };
	await store.insertUser({ user, passwordHash: "x" }, t0Iso);
	const del = { id: dId, orgId: defaultOrgId, title: "P", brief: "" };
	await store.insertDelivery({ ...del, ownerId: mId, createdAt: t0Iso });
	const m = { id: mid, ownerId: uId, name: "m0", createdAt: t0Iso };
	await store.insertMachine(m, sha(Buffer.from(mid)));
	const hb = {
		id: mid,
		connectionId: conn,
		register: true,
		contractVersion: "1",
	};
	await store.heartbeatMachine({ ...hb, programs: readyReport(), at: t0Iso });
	const ws = {
		deliveryId: dId,
		backing: { kind: "remote-desk" as const },
		syncMode: "manual" as const,
		createdAt: t0Iso,
		updatedAt: t0Iso,
	};
	for (const [id, memberId, hostKind, machineId] of [
		[sWs, mId, "server", null],
		[mWs, newId.member(), "machine", mid],
	] as const)
		await store.insertWorkspace({ ...ws, id, memberId, hostKind, machineId });
	return { store, dId, mId, mid, conn, sWs, mWs };
};
type Fx = Awaited<ReturnType<typeof seedFx>>;

const leaseRun = async (r: Fx, mch: boolean, ms: number, s = 1, u?: RunId) => {
	const id = u ?? newId.run();
	if (!u)
		await r.store.insertDurableRun({
			id,
			deliveryId: r.dId,
			agentId: r.mId,
			triggerMessageId: newId.message(),
			queuedSeq: s,
			hostKind: mch ? "machine" : "server",
			machineId: mch ? r.mid : null,
			machineName: mch ? "pbt" : null,
			runner: "claude-code",
			createdAt: iso(ms),
		});
	if (!mch) return { id, leaseEpoch: 0 };
	const [got] = await r.store.claimMachineRuns({
		machineId: r.mid,
		connectionId: r.conn,
		readyRunners: ["claude-code"],
		limit: 1,
		onlyRunId: id,
		nowIso: iso(ms),
		leaseExpiresAtIso: iso(ms + ttl),
	});
	assert.ok(got);
	return got;
};

// --- Suite 1: Workspace Sync + Server Run Mutex, Fencing & Recovery ---

type SRec = { id: SyncId; h: Host; st: SSt; w: W | null; e: number; u: number };
type RRec = { id: RunId; st: "q" | "l" | "f"; e: number; exp: number | null };
type Tok = [SyncId, W, number];
const makeMM = (runIdx: number) => ({
	runIdx,
	now: t0,
	sSeq: 0,
	rSeq: 0,
	syncs: new Map<SyncId, SRec>(),
	runs: new Map<RunId, RRec>(),
	toks: [] as Tok[],
});
type MM = ReturnType<typeof makeMM>;

const activeRun = (m: MM) => [...m.runs.values()].find((u) => u.st === "l");
const srvRun = (m: MM) =>
	[...m.syncs.values()].find((s) => s.h === "server" && s.st === "running");
const openOf = (m: MM, h: Host) =>
	[...m.syncs.values()].filter(
		(s) => s.h === h && (s.st === "pending" || s.st === "running"),
	);

const pickTok = (m: MM, hold: boolean, i: number): Tok | undefined => {
	const cur = srvRun(m);
	if (hold) return cur?.w ? [cur.id, cur.w, cur.e] : undefined;
	const stale = m.toks.filter(([id, w, ep]) => {
		const s = m.syncs.get(id);
		return s?.st !== "running" || s.w !== w || s.e !== ep;
	});
	if (i % 3 === 0 && stale.length) return stale[i % stale.length];
	if (!cur?.w) return undefined;
	const alt: W = cur.w === "worker-a" ? "worker-b" : "worker-a";
	return [cur.id, i % 3 === 1 ? alt : cur.w, i % 3 === 1 ? cur.e : cur.e + 1];
};

const checkMutex = async (m: MM, r: Fx) => {
	const running: NonNullable<Awaited<ReturnType<Store["workspaceSync"]>>>[] =
		[];
	for (const x of m.syncs.values()) {
		const row = await r.store.workspaceSync(x.id);
		assert.ok(row);
		if (x.h === "machine") {
			assert.ok(row.status === x.st && row.updatedAt === iso(x.u));
			assert.equal(row.machineId, r.mid);
			continue;
		}
		assert.ok(row.claimEpoch >= x.e);
		if (row.status === "running") {
			assert.ok(row.claimOwner && row.claimEpoch >= 1);
			assert.ok(Date.parse(row.updatedAt) <= m.now);
			running.push(row);
		}
		if (row.status === "pending") assert.equal(row.claimOwner, null);
		if (x.st === "completed" || x.st === "failed") {
			assert.equal(row.status, x.st);
			assert.ok(row.claimOwner === x.w && row.claimEpoch === x.e);
		}
	}
	let hasRun = false;
	for (const x of m.runs.values()) {
		const row = await r.store.durableRun(x.id);
		assert.ok(row && row.leaseEpoch >= x.e);
		if (row.status === "leased" || row.status === "settling") hasRun = true;
	}
	const fmt = (xs: typeof running) =>
		xs.map((s) => `${s.id}@${s.claimOwner}#${s.claimEpoch}`).join(", ");
	const fresh = running.filter((s) => Date.parse(s.updatedAt) > m.now - ttl);
	assert.ok(fresh.length <= 1, `split-brain unexpired syncs: ${fmt(fresh)}`);
	assert.ok(running.length <= 1, `multiple running syncs: ${fmt(running)}`);
	assert.equal(running.length > 0 && hasRun, false, "sync and run active");
};

const hArb = pick<Host>("server", "server", "machine");
const wArb = pick(...workers);
const pArb = fc.integer({ min: 0, max: 35 }).map((n) => n.toString(36));
const enqArb = t(c("enq"), hArb, wArb, b, pick("pull", "push", "both"), pArb);
const claimArb = t(c("claim"), hArb, wArb, b);
const mutexArb = fc.oneof(
	enqArb,
	enqArb,
	claimArb,
	claimArb,
	t(c("srv"), pick("renew", "release", "complete"), b, b, nat(16)),
	t(c("mch"), pick("abort", "requeue", "complete"), nat(255), b, b),
	t(c("run"), pick("claim", "active", "expired", "stale"), wArb),
	t(c("tick"), pick(1_000, 5_000, 30_000, 35_000)),
);
type MutexAct = typeof mutexArb extends fc.Arbitrary<infer T> ? T : never;

const stepMutex = async (m: MM, r: Fx, a: MutexAct) => {
	const { store, dId, mId, mid, sWs, mWs } = r;
	const at = iso(m.now);
	if (a[0] === "enq") {
		const [, h, w, imm, direction, p] = a;
		m.sSeq += 1;
		const id = sid(p, m.runIdx, m.sSeq);
		const cl =
			h === "server" && imm && !openOf(m, "server").length && !activeRun(m);
		const base = {
			id,
			deliveryId: dId,
			direction,
			requestedBy: mId,
			createdAt: at,
		};
		if (h === "machine") {
			const mOpt = { ...base, workspaceId: mWs, machineId: mid };
			assert.equal((await store.enqueueWorkspaceSync(mOpt)).status, "pending");
		} else {
			const sOpt = {
				...base,
				workspaceId: sWs,
				claimOwner: w,
				claimImmediately: imm,
			};
			const res = await store.enqueueOrClaimServerWorkspaceSync(sOpt);
			assert.equal(res.kind, cl ? "claimed" : "queued");
		}
		const st: SSt = cl ? "running" : "pending";
		const rec: SRec = { id, h, st, w: cl ? w : null, e: cl ? 1 : 0, u: m.now };
		m.syncs.set(id, rec);
		if (cl) m.toks.push([id, w, 1]);
	} else if (a[0] === "claim") {
		const [, h, w, stale] = a;
		const cut = m.now - ttl;
		const stIso = stale ? iso(cut) : undefined;
		const cand = openOf(m, h).filter(
			(s) => s.st === "pending" || (stale && s.u <= cut),
		);
		if (h === "machine") {
			const got = await store.claimPendingWorkspaceSyncs(mid, at, stIso);
			assert.deepEqual(ids(got), ids(cand));
			for (const s of cand) {
				s.st = "running";
				s.u = m.now;
			}
		} else {
			const all = await store.claimPendingServerWorkspaceSyncs(w, at, stIso);
			const got = all.filter((s) => s.workspaceId === sWs);
			const cur = srvRun(m);
			if (activeRun(m) || (cur && (!stale || cur.u > cut)) || !cand.length)
				assert.equal(got.length, 0);
			else {
				const row = got[0];
				const prev = row && m.syncs.get(row.id);
				assert.ok(got.length === 1 && row && prev);
				assert.equal(row.claimEpoch, prev.e + 1);
				prev.st = "running";
				prev.w = w;
				prev.e = row.claimEpoch;
				prev.u = m.now;
				m.toks.push([row.id, w, row.claimEpoch]);
			}
		}
	} else if (a[0] === "srv") {
		const [, op, hold, ok, i] = a;
		const tok = pickTok(m, hold, i);
		if (!tok) return;
		const [syncId, claimOwner, claimEpoch] = tok;
		const before = await store.workspaceSync(syncId);
		assert.ok(before);
		const args = { syncId, claimOwner, claimEpoch, updatedAt: at };
		const done = { ...args, ok, ...(ok ? {} : { error: "fail" }) };
		const res =
			op === "renew"
				? await store.renewServerWorkspaceSync(args)
				: op === "release"
					? await store.releaseServerWorkspaceSync(args)
					: await store.completeServerWorkspaceSync(done);
		if (!hold) {
			assert.equal(res, undefined);
			assert.deepEqual(await store.workspaceSync(syncId), before);
		} else {
			const s = m.syncs.get(syncId);
			assert.ok(res && s);
			s.u =
				op === "renew" ? Math.max(Date.parse(before.updatedAt), m.now) : m.now;
			if (op === "renew") assert.equal(res.updatedAt, iso(s.u));
			else if (op === "release") {
				s.st = "pending";
				s.w = null;
				assert.equal(res.claimEpoch, claimEpoch);
			} else s.st = ok ? "completed" : "failed";
		}
	} else if (a[0] === "mch") {
		const [, op, mask, ok, wrong] = a;
		const ms = [...m.syncs.values()].filter((s) => s.h === "machine");
		const caller = wrong ? newId.machine() : mid;
		if (op !== "complete") {
			const picked =
				op === "abort" ? ms.filter((_, i) => ((mask >> i) & 1) === 1) : ms;
			let want = 0;
			for (const s of picked)
				if (!wrong && s.st === "running") {
					want += 1;
					s.st = "pending";
					s.u = m.now;
				}
			const got =
				op === "abort"
					? await store.releaseWorkspaceSyncs(caller, ids(picked), at)
					: await store.requeueRunningWorkspaceSyncs(caller, at);
			assert.equal(got, want);
		} else if (ms.length) {
			const x = ms[mask % ms.length];
			assert.ok(x);
			const opt = {
				syncId: x.id,
				machineId: caller,
				ok,
				...(ok ? {} : { error: "e" }),
				updatedAt: at,
			};
			const got = await store.completeWorkspaceSync(opt);
			if (!wrong && (x.st === "pending" || x.st === "running")) {
				assert.ok(got);
				x.st = ok ? "completed" : "failed";
				x.u = m.now;
			} else assert.equal(got, undefined);
		}
	} else if (a[0] === "run") {
		const [, op, w] = a;
		if (op === "claim") {
			if (![...m.runs.values()].some((u) => u.st === "q")) {
				m.rSeq += 1;
				const { id } = await leaseRun(r, false, m.now, m.rSeq);
				m.runs.set(id, { id, st: "q", e: 0, exp: null });
			}
			const exp = m.now + ttl;
			const got = await store.claimServerRun(w, at, iso(exp));
			if (srvRun(m) || activeRun(m)) assert.equal(got, undefined);
			else {
				const u = got && m.runs.get(got.id);
				assert.ok(got && u);
				u.st = "l";
				u.e = got.leaseEpoch;
				u.exp = exp;
			}
		} else {
			const u = activeRun(m);
			if (!u) return;
			const exp =
				op === "expired" ? { ifExpired: { kind: "lease" as const, at } } : {};
			const epoch = op === "stale" ? u.e + 1 : u.e;
			const res = await store.settleDurableRun({
				runId: u.id,
				epoch,
				...exp,
				updatedAt: at,
			});
			const ok =
				op === "active" ||
				(op === "expired" && u.exp !== null && m.now >= u.exp);
			if (ok) {
				assert.notEqual(res, "fenced");
				u.st = "f";
				u.exp = null;
			} else assert.equal(res, "fenced");
		}
	} else m.now += a[1];
	await checkMutex(m, r);
};

const drainMutex = async (m: MM, r: Fx) => {
	const { store, sWs, mid } = r;
	const tNow = iso(m.now);
	for (const u of m.runs.values())
		await store.settleDurableRun({ runId: u.id, updatedAt: tNow });
	m.now += ttl + 1_000;
	let drained = 0;
	for (let i = 0; i < m.syncs.size + 2; i += 1) {
		const now = iso(m.now);
		const cut = iso(m.now - ttl);
		const all = await store.claimPendingServerWorkspaceSyncs(
			"worker-a",
			now,
			cut,
		);
		const row = all.find((s) => s.workspaceId === sWs);
		if (!row) break;
		const opt = {
			syncId: row.id,
			claimOwner: "worker-a",
			claimEpoch: row.claimEpoch,
			ok: true,
			updatedAt: now,
		};
		assert.ok(await store.completeServerWorkspaceSync(opt));
		drained += 1;
		m.now += 100;
	}
	assert.equal(drained, openOf(m, "server").length);
	const openM = ids(openOf(m, "machine"));
	const claimM = (ms: number, st?: string) =>
		store.claimPendingWorkspaceSyncs(mid, iso(ms), st);
	assert.deepEqual(ids(await claimM(m.now, iso(m.now - ttl))), openM);
	const req = await store.requeueRunningWorkspaceSyncs(mid, iso(m.now + 1));
	assert.equal(req, openM.length);
	assert.deepEqual(ids(await claimM(m.now + 2)), openM);
};

// --- Suite 2: Manifest Revision CAS & Artifact Publication Fencing ---

type Art = [ArtifactId, number, Sha256];
type Idem = [string, Lin, Pay, ArtifactId, number];
const makeCM = (runId: RunId, ep: number) => ({
	now: t0,
	rev: 0,
	manifest: [] as readonly FileEntry[],
	runId,
	ep,
	cancelled: false,
	fenced: [] as [RunId, number][],
	kSeq: 0,
	byLin: new Map<ArtName, Art[]>(),
	idem: [] as Idem[],
	ev: 0,
});
type CM = ReturnType<typeof makeCM>;
type CR = Fx & { os: OS; root: string };

const actorOf = (m: CM, r: CR, md: Mode, i: number) => {
	const hit = m.fenced[i % Math.max(1, m.fenced.length)];
	const f = md === "fenced";
	const runId = md === "standalone" ? null : f && hit ? hit[0] : m.runId;
	const ep =
		md === "standalone" ? undefined : f ? (hit ? hit[1] : m.ep + 1) : m.ep;
	const fenced = f || (md === "current" && m.cancelled);
	const assertActive =
		runId && ep !== undefined
			? async () => {
					const l = await r.store.durableRun(runId);
					if (l?.deliveryId !== r.dId || l.agentId !== r.mId)
						throw new AbortErr();
					if (
						l.status === "finished" ||
						l.cancelRequested ||
						l.leaseEpoch !== ep
					)
						throw new AbortErr();
				}
			: undefined;
	return { runId, fenced, assertActive };
};

const checkManifest = async (m: CM, r: CR) => {
	const { store, os, dId, sWs } = r;
	const ws = await store.workspace(sWs);
	assert.ok(ws && ws.remoteRevision === m.rev);
	assert.deepEqual(ws.manifest, m.manifest);
	let total = 0;
	const want = new Map<ArtName, Art>();
	for (const [lk, list] of m.byLin) {
		for (let i = 0; i < list.length; i += 1) {
			const e = list[i];
			const row = e && (await store.roomArtifact(dId, e[0]));
			const par = i ? (list[i - 1]?.[0] ?? null) : null;
			assert.ok(e && row && row.lineageKey === lk && row.version === i + 1);
			assert.equal(row.parentArtifactId, par);
			const blob = await os.readObject(row.objectKey);
			assert.ok(blob && sha(blob) === e[2]);
		}
		total += list.length;
		const last = list[list.length - 1];
		if (last) want.set(lk, last);
	}
	assert.equal(m.ev, total);
	const latest = await store.latestRoomArtifacts(dId);
	assert.equal(latest.length, want.size);
	for (const row of latest) {
		const e = want.get(row.lineageKey);
		assert.ok(e && row.id === e[0] && row.version === e[1]);
	}
};

const mdArb = pick<Mode>("current", "fenced", "standalone");
const casArb = fc.oneof(
	t(c("commit"), pick(-1, 0, 1), mdArb, nat(deskFiles.length), nat(8)),
	t(c("retry"), b, mdArb, nat(8)),
	t(c("run"), pick("cancel", "bump")),
	t(
		c("pub"),
		pick(...lineages),
		pick(...payloads),
		pick("fresh", "same", "conflict", "none"),
		mdArb,
		nat(8),
	),
);
type CasAct = typeof casArb extends fc.Arbitrary<infer T> ? T : never;

const stepCas = async (m: CM, r: CR, a: CasAct) => {
	const { store, os, dId, mId, sWs, root, conn } = r;
	m.now += 100;
	const at = iso(m.now);
	if (a[0] === "commit") {
		const [, off, f, v, i] = a;
		const expectedRevision = Math.max(0, m.rev + off);
		const pair = deskFiles[v];
		const files: FileEntry[] = [];
		if (pair) {
			const bytes = Buffer.from(pair[1], "utf8");
			const sha256 = sha(bytes);
			await os.putObject(os.workspaceBlobKey(sWs, sha256), bytes, "text/plain");
			files.push({
				path: pair[0] as ArtName,
				bytes: bytes.byteLength,
				sha256,
				mediaType: "text/plain",
			});
		}
		const actor = actorOf(m, r, f, i);
		const cmt = { id: sWs, expectedRevision, files, syncedAt: at };
		const tx = () =>
			store.transaction(dId, async () => {
				const out = await store.commitWorkspaceManifest(cmt);
				await actor.assertActive?.();
				return out;
			});
		if (actor.fenced) await assert.rejects(tx, AbortErr);
		else {
			const out = await tx();
			if (expectedRevision === m.rev) {
				assert.ok(out.ok && out.workspace.remoteRevision === m.rev + 1);
				m.rev = out.workspace.remoteRevision;
				m.manifest = out.workspace.manifest;
			} else assert.ok(!out.ok && out.currentRevision === m.rev);
		}
	} else if (a[0] === "retry") {
		const [, mut, f, i] = a;
		const ws = await store.workspace(sWs);
		assert.ok(ws);
		const ew = executionWorkspace({ id: sWs, rootPath: root });
		rmSync(root, { recursive: true, force: true });
		const s = { store, objectStore: os, workspace: ws, executionWs: ew };
		await pullServerWorkspace({ ...s, pullDesk: true, pullArtifacts: false });
		mkdirSync(ew.scratchDir, { recursive: true });
		const marker = join(ew.scratchDir, "synced-manifest.json");
		const paths = m.manifest.map((x) => x.path);
		writeFileSync(marker, JSON.stringify({ revision: m.rev - 1, paths }));
		if (mut) writeFileSync(join(ew.rootPath, "div.txt"), "stale");
		const actor = actorOf(m, r, f, i);
		const push = () =>
			publishOutboxAndPushServerWorkspace({
				...s,
				append: async () => {},
				assertActive: actor.assertActive,
				agentId: mId,
				runId: actor.runId,
				publishOutbox: false,
				pushDesk: true,
				forceCommit: true,
				nowIso: at,
			});
		if (actor.fenced || mut)
			await assert.rejects(push, actor.fenced ? AbortErr : ConflictErr);
		else {
			assert.equal((await push()).workspace.remoteRevision, m.rev);
			assert.equal(JSON.parse(readFileSync(marker, "utf8")).revision, m.rev);
		}
	} else if (a[0] === "run") {
		const { runId } = m;
		if (a[1] === "cancel") {
			const got = await store.requestDurableRunCancel(runId, at);
			assert.ok(got?.cancelRequested);
			m.cancelled = true;
			m.fenced.push([runId, m.ep]);
		} else {
			const prev = m.ep;
			const arg = { runId, epoch: prev, connectionId: conn, updatedAt: at };
			assert.equal(await store.releaseDroppedMachineRun(arg), true);
			const rec = await leaseRun(r, true, m.now, 1, runId);
			assert.equal(rec.leaseEpoch, prev + 1);
			m.fenced.push([runId, prev]);
			m.ep = rec.leaseEpoch;
		}
	} else {
		const [, lin, pay, km, f, i] = a;
		const actor = actorOf(m, r, f, i);
		const hit =
			km === "same" || km === "conflict"
				? m.idem[i % m.idem.length]
				: undefined;
		if (km === "fresh") m.kSeq += 1;
		const ik = km === "fresh" ? `k-${m.kSeq}` : hit?.[0];
		const alt: Pay = hit
			? (payloads.find((p) => p !== hit[2]) ?? payloads[0])
			: pay;
		const name = hit ? hit[1] : lin;
		const body = hit ? (km === "same" ? hit[2] : alt) : pay;
		const bytes = Buffer.from(body, "utf8");
		let app = 0;
		const append = async (ev: readonly unknown[]) => {
			app += ev.length;
		};
		const key = ik ? { idempotencyKey: ik } : {};
		const pub = () =>
			publishRoomArtifact({
				store,
				objectStore: os,
				append,
				assertActive: actor.assertActive,
				...key,
				deliveryId: dId,
				name,
				mediaType: "text/plain",
				bytes,
				createdBy: mId,
				runId: actor.runId,
				workspaceId: sWs,
				nowIso: at,
			});
		if (actor.fenced || (hit && km === "conflict")) {
			await assert.rejects(pub, actor.fenced ? AbortErr : IdemErr);
			assert.equal(app, 0);
		} else if (hit) {
			const got = await pub();
			assert.deepEqual([got.id, got.version, app], [hit[3], hit[4], 0]);
		} else {
			const got = await pub();
			assert.equal(app, 1);
			const lk = name as ArtName;
			const list = m.byLin.get(lk) ?? [];
			assert.equal(got.version, list.length + 1);
			list.push([got.id, got.version, sha(bytes)]);
			m.byLin.set(lk, list);
			m.ev += 1;
			if (ik) m.idem.push([ik, name, body, got.id, got.version]);
		}
	}
	await checkManifest(m, r);
};

// --- Runners & Tests ---

const runMutexPbt = (store: Store, label: string, runs: number) => {
	let idx = 0;
	const cmd = mutexArb.map(
		(a): fc.AsyncCommand<MM, Fx> => ({
			check: (m) =>
				a[0] === "enq"
					? m.syncs.size < 8
					: a[0] !== "run" || a[1] !== "claim" || m.runs.size < 5,
			run: (m, r) => stepMutex(m, r, a),
			toString: () => `${a[0]}(${a.slice(1).join(",")})`,
		}),
	);
	return fc.assert(
		fc.asyncProperty(
			fc.commands([cmd], { size: "max", maxCommands: 40 }),
			async (cmds) => {
				idx += 1;
				const real = await seedFx(store);
				const model = makeMM(idx);
				try {
					await fc.asyncModelRun(() => ({ model, real }), cmds);
					await drainMutex(model, real);
				} finally {
					const at = iso(model.now);
					for (const u of model.runs.values())
						await store.settleDurableRun({ runId: u.id, updatedAt: at });
				}
			},
		),
		pbtOptions(label, { runs }),
	);
};

const runManifestPbt = async (store: Store, label: string, runs: number) => {
	const dir = tempDir();
	const os = createDirectoryObjectStore({ dataDir: dir });
	const cmd = casArb.map(
		(a): fc.AsyncCommand<CM, CR> => ({
			check: (m) =>
				a[0] === "retry" ? m.rev > 0 : a[0] === "run" ? !m.cancelled : true,
			run: (m, r) => stepCas(m, r, a),
			toString: () => `${a[0]}(${a.slice(1).join(",")})`,
		}),
	);
	try {
		await fc.assert(
			fc.asyncProperty(
				fc.commands([cmd], { size: "max", maxCommands: 24 }),
				async (cmds) => {
					const fx = await seedFx(store);
					const run = await leaseRun(fx, true, t0);
					const real: CR = { ...fx, os, root: join(dir, "desks", fx.sWs) };
					const model = makeCM(run.id, run.leaseEpoch);
					await fc.asyncModelRun(() => ({ model, real }), cmds);
				},
			),
			pbtOptions(label, { runs }),
		);
	} finally {
		await os.close();
		rmSync(dir, { recursive: true, force: true });
	}
};

const withSqlite = async (name: string, fn: (s: Store) => Promise<void>) => {
	const dir = tempDir();
	const store = await openSqliteStore(join(dir, `${name}.sqlite`));
	try {
		await fn(store);
	} finally {
		await store.close();
		rmSync(dir, { recursive: true, force: true });
	}
};

test("PBT: workspace sync & server run mutex, fencing, recovery (SQLite)", () =>
	withSqlite("mutex", (s) =>
		runMutexPbt(s, "workspace-sync.mutex.sqlite", 35),
	));

test("PBT: manifest CAS, recovery, artifact fencing & idempotency (SQLite)", () =>
	withSqlite("manifest", (s) =>
		runManifestPbt(s, "workspace-sync.manifest-artifacts.sqlite", 30),
	));

test("PBT: workspace sync mutex and manifest/artifact CAS (PostgreSQL)", async (ctx) => {
	if (!process.env.PUPA_TEST_ADMIN_URL?.trim())
		return ctx.skip("PUPA_TEST_ADMIN_URL not set");
	const store = await openPostgresStore(await createTestDatabase());
	try {
		await runMutexPbt(store, "workspace-sync.mutex.postgres", 15);
		await runManifestPbt(
			store,
			"workspace-sync.manifest-artifacts.postgres",
			12,
		);
	} finally {
		await store.close();
	}
});
