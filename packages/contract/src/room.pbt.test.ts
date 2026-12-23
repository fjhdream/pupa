import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { applyContext, type ContextPatch } from "./context.ts";
import {
	type EventBody,
	Handle,
	type Member,
	type RunOutcome,
	type RunStep,
	TimelineEvent,
} from "./events.ts";
import {
	ArtifactId,
	DeliveryId,
	EditionId,
	ImageId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
	WorkspaceId,
} from "./ids.ts";
import { pbtOptions } from "./pbt.ts";
import { defaultClaudePermissions } from "./permissions.ts";
import {
	editionContributors,
	effectiveReviewStatus,
	emptyRoom,
	latestArtifactSeq,
	latestArtifacts,
	latestEdition,
	orderedEditions,
	type RoomState,
	reduceRoom,
	resumeNote,
	runsReadBy,
	workspaceOfMember,
} from "./room.ts";
import {
	ArtifactName,
	type ArtifactSource,
	MountName,
	Sha256,
	type SyncMode,
	type WorkspaceBacking,
} from "./workspaces.ts";

const pad = (n: number) =>
	Math.abs(Math.trunc(n)).toString(36).padStart(16, "0").slice(-16);
const idOf = {
	dlv: (n: number) => DeliveryId.parse(`dlv_${pad(n)}`),
	mem: (n: number) => MemberId.parse(`mem_${pad(n)}`),
	msg: (n: number) => MessageId.parse(`msg_${pad(n)}`),
	run: (n: number) => RunId.parse(`run_${pad(n)}`),
	usr: (n: number) => UserId.parse(`usr_${pad(n)}`),
	mch: (n: number) => MachineId.parse(`mch_${pad(n)}`),
	wsp: (n: number) => WorkspaceId.parse(`wsp_${pad(n)}`),
	art: (n: number) => ArtifactId.parse(`art_${pad(n)}`),
	edn: (n: number) => EditionId.parse(`edn_${pad(n)}`),
	img: (n: number) => ImageId.parse(`img_${pad(n)}`),
};
const sha256Of = (n: number) =>
	Sha256.parse(
		Math.abs(Math.trunc(n)).toString(16).padStart(64, "0").slice(-64),
	);

const deliveryId = idOf.dlv(1);
const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
const isoAt = (sec: number) => new Date(baseMs + sec * 1000).toISOString();
const fold = (events: readonly TimelineEvent[], from: RoomState = emptyRoom) =>
	events.reduce(reduceRoom, from);

// Mirrors src/server/room-snapshot.ts Map-entries JSON round-trip without
// crossing the packages/contract -> src/server boundary.
const roundTripSnapshot = (s: RoomState): RoomState => {
	const p = JSON.parse(
		JSON.stringify({
			version: 1,
			lastSeq: s.lastSeq,
			members: s.members,
			items: s.items,
			runs: [...s.runs.entries()],
			context: s.context,
			artifacts: [...s.artifacts.entries()],
			acceptedArtifacts: [...s.acceptedArtifacts.entries()],
			checks: [...s.checks.entries()],
			commands: [...s.commands.entries()],
			workspaces: [...s.workspaces.entries()],
			editions: [...s.editions.entries()],
			deliveryReview: s.deliveryReview,
			hasEditionLifecycle: s.hasEditionLifecycle,
		}),
	);
	return {
		lastSeq: p.lastSeq,
		members: p.members,
		items: p.items,
		runs: new Map(p.runs),
		context: p.context,
		artifacts: new Map(p.artifacts),
		acceptedArtifacts: new Map(p.acceptedArtifacts),
		checks: new Map(p.checks),
		commands: new Map(p.commands),
		workspaces: new Map(p.workspaces),
		editions: new Map(p.editions),
		deliveryReview: p.deliveryReview,
		hasEditionLifecycle: p.hasEditionLifecycle,
	};
};

const toTimeline = (bodies: readonly EventBody[], startSeq = 1) =>
	bodies.map((body, idx) =>
		TimelineEvent.parse({
			deliveryId,
			seq: startSeq + idx,
			at: isoAt(startSeq + idx),
			...body,
		}),
	);

const owner: Member = {
	id: idOf.mem(1),
	kind: "human",
	handle: Handle.parse("ana"),
	displayName: "Ana",
	userId: idOf.usr(1),
	role: "owner",
};

const humanOfIdx = (i: number): Member => ({
	id: idOf.mem(i),
	kind: "human",
	handle: Handle.parse(`human_${i}`),
	displayName: `Human ${i}`,
	userId: idOf.usr(i),
	role: "member",
});

const agentOfIdx = (i: number, withWs: boolean): Member => {
	const host =
		i % 2 === 0
			? ({ kind: "server" } as const)
			: ({
					kind: "machine",
					machineId: idOf.mch(i),
					machineName: `Box-${i}`,
				} as const);
	const backing: WorkspaceBacking =
		i % 2 === 0
			? { kind: "remote-desk" }
			: { kind: "host-mount", mountName: MountName.parse(`mount_${i}`) };
	return {
		id: idOf.mem(10 + i),
		kind: "agent",
		handle: Handle.parse(`agent_${i}`),
		displayName: `Agent ${i}`,
		agent: {
			runner: "claude-code",
			model: "claude-sonnet-5-5",
			host,
			permissions: defaultClaudePermissions,
			...(withWs
				? { workspace: { id: idOf.wsp(i), backing, syncMode: "auto" as const } }
				: {}),
		},
	};
};

const int = (min: number, max: number) => fc.integer({ min, max });
const opt = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined });
const textArb = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,16}$/);
const listArb = fc.constantFrom(
	"constraints" as const,
	"decisions" as const,
	"openQuestions" as const,
);
const slotArb = int(1, 4);
const lineages = [
	ArtifactName.parse("report.md"),
	ArtifactName.parse("slides/deck.pptx"),
	ArtifactName.parse("data/summary.csv"),
];

const patchArb: fc.Arbitrary<ContextPatch> = fc.oneof(
	fc.record({
		op: fc.constant("set" as const),
		field: fc.constantFrom(
			"goal" as const,
			"focus" as const,
			"summary" as const,
		),
		value: fc.oneof(fc.constant(""), textArb),
	}),
	fc.record({
		op: fc.constant("set-list" as const),
		field: listArb,
		value: fc.array(textArb, { maxLength: 4 }),
	}),
	fc.record({
		op: fc.constant("append" as const),
		field: listArb,
		value: textArb,
	}),
	fc.record({
		op: fc.constant("replace" as const),
		field: listArb,
		index: int(0, 5),
		value: textArb,
	}),
	fc.record({
		op: fc.constant("remove" as const),
		field: listArb,
		index: int(0, 5),
	}),
	fc.record({ op: fc.constant("advance-focus" as const), focus: textArb }),
	fc.constant<ContextPatch>({ op: "complete-focus" }),
);

const stepArb: fc.Arbitrary<RunStep> = fc.oneof(
	textArb.map((text): RunStep => ({ kind: "note", text })),
	fc.tuple(int(1, 20), fc.constantFrom("Read", "Edit", "Bash"), textArb).map(
		([n, tool, summary]): RunStep => ({
			kind: "tool",
			callId: `call_${n}`,
			tool,
			summary,
		}),
	),
	fc
		.tuple(int(1, 20), fc.boolean())
		.map(
			([n, ok]): RunStep => ({ kind: "tool-result", callId: `call_${n}`, ok }),
		),
);

const outcomeArb: fc.Arbitrary<RunOutcome> = fc.oneof(
	int(100, 999).map(
		(n): RunOutcome => ({ kind: "succeeded", replyMessageId: idOf.msg(n) }),
	),
	fc.constant<RunOutcome>({ kind: "cancelled" }),
	fc.constantFrom<RunOutcome>(
		{ kind: "failed", failure: { reason: "no-reply" } },
		{ kind: "failed", failure: { reason: "server-restarted" } },
		{ kind: "failed", failure: { reason: "agent", detail: "boom" } },
		{
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "Box-1" },
		},
		{
			kind: "failed",
			failure: { reason: "machine-revoked", machineName: "Box-1" },
		},
	),
);

const queuedOf = (rId: RunId, ag = 1): EventBody => ({
	kind: "run.queued",
	run: { id: rId, agentId: idOf.mem(10 + ag), triggerMessageId: idOf.msg(1) },
});
const resumedOf = (
	rId: RunId,
	interruptedMs: number,
	reran: boolean,
): EventBody => ({
	kind: "run.resumed",
	runId: rId,
	interruptedMs,
	reran,
});
const progressOf = (rId: RunId, step: RunStep, batch?: number): EventBody => ({
	kind: "run.progress",
	runId: rId,
	step,
	...(batch === undefined ? {} : { batch }),
});
const waitingOf = (rId: RunId, sinceSec: number, grace: number): EventBody => ({
	kind: "run.waiting",
	runId: rId,
	since: isoAt(sinceSec),
	deadline: isoAt(sinceSec + grace),
});
const msgOf = (n: number, withImg: boolean, body: string): EventBody => ({
	kind: "message.posted",
	message: {
		id: idOf.msg(n),
		authorId: owner.id,
		body,
		mentions: [idOf.mem(11)],
		...(withImg
			? {
					images: [
						{
							id: idOf.img(n),
							name: `shot_${n}.png`,
							mediaType: "image/png" as const,
							bytes: 128,
						},
					],
				}
			: {}),
	},
});
const lineageAt = (li: number) => {
	const lineage = lineages[li] ?? lineages[0];
	assert.ok(lineage !== undefined);
	return lineage;
};
function artifactSourceOf(idx: number, kindIdx: number): ArtifactSource {
	switch (kindIdx) {
		case 1:
			return {
				kind: "code-ref",
				provider: "github",
				repo: "org/pupa",
				ref: `branch-${idx}`,
				prNumber: idx,
				url: `https://github.com/org/pupa/pull/${idx}`,
			};
		case 2:
			return {
				kind: "check",
				command: "pnpm test",
				status: idx % 2 === 0 ? "passed" : "failed",
				summary: `check-${idx}`,
			};
		case 3:
			return {
				kind: "link",
				url: `https://staging.example.com/${idx}`,
				category: "deploy",
			};
		case 4:
			return {
				kind: "decision",
				statement: `decision-${idx}`,
			};
		default:
			return {
				kind: "file",
				mediaType: "text/markdown",
				bytes: 42,
				sha256: sha256Of(idx),
			};
	}
}

const artifactPublishedOf = (
	idx: number,
	li: number,
	version: number,
	kindIdx = 0,
): EventBody => ({
	kind: "artifact.published",
	artifact: {
		id: idOf.art(idx),
		lineageKey: lineageAt(li),
		name: lineageAt(li),
		version,
		parentArtifactId: null,
		source: artifactSourceOf(idx, kindIdx),
		createdBy: idx % 2 === 0 ? owner.id : idOf.mem(11),
		runId: null,
		workspaceId: null,
	},
});
const artifactAcceptedOf = (
	idx: number,
	li: number,
	strategy: "manual" | "lead-agent" | "auto-merge",
	note?: string,
): EventBody => ({
	kind: "artifact.accepted",
	artifactId: idOf.art(idx),
	lineageKey: lineageAt(li),
	acceptedBy: owner.id,
	strategy,
	...(note === undefined ? {} : { note }),
});
const workspaceUpdatedOf = (
	ws: number,
	backing: WorkspaceBacking | undefined,
	syncMode: SyncMode,
	remoteRevision?: number,
	lastSyncedAt?: string | null,
): EventBody => ({
	kind: "workspace.updated",
	workspaceId: idOf.wsp(ws),
	memberId: idOf.mem(10 + ws),
	...(backing === undefined ? {} : { backing }),
	syncMode,
	...(remoteRevision === undefined ? {} : { remoteRevision }),
	...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
});

const runStepEventsFor = (
	rIdArb: fc.Arbitrary<RunId>,
	includeStart: boolean,
	includeFinish: boolean,
): fc.Arbitrary<EventBody> =>
	fc.oneof(
		...(includeStart
			? [rIdArb.map((r): EventBody => ({ kind: "run.started", runId: r }))]
			: []),
		fc
			.tuple(rIdArb, stepArb, opt(int(0, 10)))
			.map(([r, s, b]) => progressOf(r, s, b)),
		fc.tuple(rIdArb, int(10, 180)).map(([r, g]) => waitingOf(r, 50, g)),
		rIdArb.map((r): EventBody => ({ kind: "run.recovering", runId: r })),
		fc
			.tuple(rIdArb, int(0, 120_000), fc.boolean())
			.map(([r, ms, reran]) => resumedOf(r, ms, reran)),
		...(includeFinish
			? [
					fc.tuple(rIdArb, outcomeArb).map(
						([r, outcome]): EventBody => ({
							kind: "run.finished",
							runId: r,
							outcome,
						}),
					),
				]
			: []),
	);

const backingChoice = fc.constantFrom<WorkspaceBacking>(
	{ kind: "remote-desk" },
	{ kind: "host-mount", mountName: MountName.parse("mount_1") },
);
const strategyChoice = fc.constantFrom(
	"manual" as const,
	"lead-agent" as const,
	"auto-merge" as const,
);
const eventBodyArb: fc.Arbitrary<EventBody> = fc.oneof(
	int(2, 4).map(
		(i): EventBody => ({ kind: "member.joined", member: humanOfIdx(i) }),
	),
	fc.tuple(int(1, 3), fc.boolean()).map(
		([i, ws]): EventBody => ({
			kind: "member.joined",
			member: agentOfIdx(i, ws),
		}),
	),
	fc
		.tuple(int(1, 20), fc.boolean(), textArb)
		.map(([n, img, b]) => msgOf(n, img, b)),
	fc.array(patchArb, { minLength: 1, maxLength: 4 }).map(
		(patches): EventBody => ({
			kind: "context.patched",
			authorId: owner.id,
			patches,
		}),
	),
	fc.tuple(slotArb, int(1, 3)).map(([s, ag]) => queuedOf(idOf.run(s), ag)),
	runStepEventsFor(slotArb.map(idOf.run), true, true),
	fc
		.tuple(slotArb, fc.constantFrom("timeout" as const, "revoked" as const))
		.map(
			([s, cause]): EventBody => ({
				kind: "recovery.failed",
				machineId: idOf.mch(1),
				machineName: "Box-1",
				runIds: [idOf.run(s)],
				cause,
			}),
		),
	fc
		.tuple(int(1, 15), int(0, lineages.length - 1), int(1, 6), int(0, 4))
		.map(([i, l, v, k]) => artifactPublishedOf(i, l, v, k)),
	fc
		.tuple(
			int(1, 15),
			int(0, lineages.length - 1),
			strategyChoice,
			opt(textArb),
		)
		.map(([i, l, st, note]) => artifactAcceptedOf(i, l, st, note)),
	fc
		.tuple(
			slotArb,
			opt(backingChoice),
			fc.constantFrom<SyncMode>("auto", "manual"),
			opt(int(0, 10)),
			opt(fc.constantFrom(null, isoAt(500))),
		)
		.map(([ws, b, m, r, t]) => workspaceUpdatedOf(ws, b, m, r, t)),
	opt(textArb).map(
		(summary): EventBody => ({
			kind: "delivery.review_requested",
			requestedBy: owner.id,
			...(summary === undefined ? {} : { summary }),
		}),
	),
	fc
		.tuple(
			int(1, 8),
			textArb,
			fc.array(int(1, 15), { maxLength: 3 }),
			strategyChoice,
		)
		.map(
			([edIdx, summary, artIdxs, strategy]): EventBody => ({
				kind: "edition.finalized",
				edition: {
					id: idOf.edn(edIdx),
					number: edIdx,
					summary,
					artifactIds: [...new Set(artIdxs)].map(idOf.art),
					basedOnEditionId: null,
				},
				finalizedBy: owner.id,
				strategy,
			}),
		),
	fc.tuple(int(1, 8), opt(textArb)).map(
		([edIdx, reason]): EventBody => ({
			kind: "delivery.reopened",
			reopenedBy: owner.id,
			fromEditionId: idOf.edn(edIdx),
			...(reason === undefined ? {} : { reason }),
		}),
	),
);

const runKinds = new Set([
	"run.started",
	"run.progress",
	"run.waiting",
	"run.recovering",
	"run.resumed",
	"run.finished",
]);
const buildValidTimeline = (
	rawBodies: readonly EventBody[],
): TimelineEvent[] => {
	const bodies: EventBody[] = [{ kind: "member.joined", member: owner }];
	const joined = new Set<string>([owner.id]);
	const queued = new Set<string>();
	let editionCount = 0;
	let lastEditionId: EditionId | null = null;
	for (const body of rawBodies) {
		if (body.kind === "member.joined") {
			if (joined.has(body.member.id)) continue;
			joined.add(body.member.id);
		} else if (body.kind === "run.queued") {
			if (queued.has(body.run.id)) continue;
			queued.add(body.run.id);
		} else if (
			runKinds.has(body.kind) &&
			"runId" in body &&
			!queued.has(body.runId)
		) {
			continue;
		} else if (body.kind === "edition.finalized") {
			editionCount += 1;
			const editionId = idOf.edn(editionCount);
			bodies.push({
				...body,
				edition: {
					...body.edition,
					id: editionId,
					number: editionCount,
					basedOnEditionId: lastEditionId,
				},
			});
			lastEditionId = editionId;
			continue;
		} else if (body.kind === "delivery.reopened") {
			if (lastEditionId === null) {
				continue;
			}
			bodies.push({
				...body,
				fromEditionId: lastEditionId,
			});
			continue;
		}
		bodies.push(body);
	}
	return toTimeline(bodies);
};

const targetRun = idOf.run(1);

test("Property: fold associativity and snapshot hydration equivalence (fold(all) === fold(tail, hydrate(fold(head))))", () => {
	const historicalBodies: EventBody[] = [
		{ kind: "member.joined", member: agentOfIdx(1, true) },
		msgOf(1, false, "go"),
		{
			kind: "context.patched",
			authorId: owner.id,
			patches: [{ op: "set", field: "focus", value: "ship_v2" }],
		},
		queuedOf(targetRun),
		{ kind: "run.started", runId: targetRun },
		progressOf(targetRun, { kind: "note", text: "b0" }, 0),
		waitingOf(targetRun, 10, 120),
		{ kind: "run.recovering", runId: targetRun },
		resumedOf(targetRun, 4000, true),
		{ kind: "run.finished", runId: targetRun, outcome: { kind: "cancelled" } },
		workspaceUpdatedOf(1, undefined, "manual", 3, isoAt(99)),
		{ kind: "delivery.review_requested", requestedBy: owner.id },
		{
			kind: "edition.finalized",
			edition: {
				id: idOf.edn(1),
				number: 1,
				summary: "shipped",
				artifactIds: [],
				basedOnEditionId: null,
			},
			finalizedBy: owner.id,
			strategy: "manual",
		},
		{
			kind: "delivery.reopened",
			reopenedBy: owner.id,
			fromEditionId: idOf.edn(1),
			reason: "round2",
		},
	];

	fc.assert(
		fc.property(
			fc.array(eventBodyArb, { maxLength: 40, size: "max" }),
			fc.nat(),
			(rawBodies, rawSplit) => {
				const events = buildValidTimeline(rawBodies);
				const split = events.length === 0 ? 0 : rawSplit % (events.length + 1);
				const head = events.slice(0, split);
				const tail = events.slice(split);
				const full = fold(events);
				const prefix = fold(head);
				assert.deepEqual(fold(tail, prefix), full);
				assert.deepEqual(fold(events, prefix), full);
				assert.deepEqual(fold(tail, roundTripSnapshot(prefix)), full);
				assert.equal(full.lastSeq, events.at(-1)?.seq ?? 0);
			},
		),
		pbtOptions("room.fold-associativity-and-snapshot", {
			runs: 150,
			examples: [
				[historicalBodies, 0],
				[historicalBodies, 5],
				[historicalBodies, 12],
			],
		}),
	);
});

test("Property: lastSeq strictly tracks max seq and stale-seq replay is a referential no-op", () => {
	const msgBody = (idx: number, body: string): EventBody => ({
		kind: "message.posted",
		message: { id: idOf.msg(idx), authorId: owner.id, body, mentions: [] },
	});
	fc.assert(
		fc.property(
			fc.array(
				fc.record({
					seq: fc.integer({ min: 1, max: 30 }),
					body: fc.oneof(
						fc.constant(msgBody(1, "hi")),
						fc.array(patchArb, { minLength: 1, maxLength: 2 }).map(
							(patches): EventBody => ({
								kind: "context.patched",
								authorId: owner.id,
								patches,
							}),
						),
					),
				}),
				{ maxLength: 30, size: "max" },
			),
			(rawEntries) => {
				const events = rawEntries.map((entry, idx) =>
					TimelineEvent.parse({
						deliveryId,
						seq: entry.seq,
						at: isoAt(idx + 1),
						...entry.body,
					}),
				);
				let state = emptyRoom;
				let maxSeq = 0;
				for (const event of events) {
					const before = state;
					state = reduceRoom(state, event);
					if (event.seq <= maxSeq) assert.equal(state, before);
					else {
						maxSeq = event.seq;
						assert.equal(state.lastSeq, maxSeq);
					}
				}
				assert.equal(state.lastSeq, maxSeq);
				assert.equal(fold(events, state), state);
			},
		),
		pbtOptions("room.lastseq-monotonic-and-idempotent", {
			runs: 150,
			examples: [
				[
					[
						{ seq: 5, body: msgBody(1, "first") },
						{ seq: 3, body: msgBody(2, "stale") },
						{ seq: 5, body: msgBody(3, "dup") },
					],
				],
			],
		}),
	);
});

test("Property: nextBatch is monotonic within a job, resets to 0 on reran=true, and is preserved on reran=false (67e43bb)", () => {
	// Historical 67e43bb repro: batches 0 & 1, reran=false keeps nextBatch=2,
	// then reran=true resets nextBatch=0, then batch 0 advances to 1.
	const historical67e43bb: EventBody[] = [
		{ kind: "run.started", runId: targetRun },
		progressOf(targetRun, { kind: "note", text: "b0" }, 0),
		progressOf(targetRun, { kind: "note", text: "b1" }, 1),
		waitingOf(targetRun, 10, 120),
		resumedOf(targetRun, 3000, false),
		progressOf(targetRun, { kind: "note", text: "unbatched" }),
		{ kind: "run.recovering", runId: targetRun },
		resumedOf(targetRun, 9000, true),
		progressOf(targetRun, { kind: "note", text: "rerun_b0" }, 0),
	];

	fc.assert(
		fc.property(
			fc.array(runStepEventsFor(fc.constant(targetRun), true, false), {
				maxLength: 30,
				size: "max",
			}),
			(steps) => {
				const events = toTimeline([
					{ kind: "member.joined", member: owner },
					{ kind: "member.joined", member: agentOfIdx(1, false) },
					queuedOf(targetRun),
					...steps,
				]);
				let state = emptyRoom;
				let expectedNextBatch = 0;
				for (const event of events) {
					const prev = state.runs.get(targetRun)?.nextBatch ?? 0;
					state = reduceRoom(state, event);
					const run = state.runs.get(targetRun);
					if (run === undefined) continue;
					if (event.kind === "run.queued") {
						expectedNextBatch = 0;
						assert.equal(run.nextBatch, 0);
					} else if (event.kind === "run.progress") {
						if (event.batch !== undefined) {
							expectedNextBatch = Math.max(expectedNextBatch, event.batch + 1);
							assert.ok(run.nextBatch >= event.batch + 1);
						}
						assert.ok(run.nextBatch >= prev);
						assert.equal(run.nextBatch, expectedNextBatch);
					} else if (event.kind === "run.resumed") {
						assert.deepEqual(run.steps.at(-1), {
							kind: "note",
							text: resumeNote(event.interruptedMs, event.reran),
						});
						expectedNextBatch = event.reran ? 0 : prev;
						assert.equal(run.nextBatch, expectedNextBatch);
					} else {
						assert.equal(run.nextBatch, prev);
					}
				}
			},
		),
		pbtOptions("room.nextbatch-67e43bb", {
			runs: 150,
			examples: [[historical67e43bb]],
		}),
	);
});

test("Property: once a run reaches finished, subsequent started/progress/waiting/recovering/resumed/finished events do not corrupt its terminal outcome", () => {
	fc.assert(
		fc.property(
			fc.boolean(),
			outcomeArb,
			fc.array(runStepEventsFor(fc.constant(targetRun), true, true), {
				minLength: 1,
				maxLength: 10,
			}),
			(wasStarted, terminalOutcome, trailing) => {
				const prefix = toTimeline([
					{ kind: "member.joined", member: owner },
					{ kind: "member.joined", member: agentOfIdx(1, false) },
					queuedOf(targetRun),
					...(wasStarted
						? [{ kind: "run.started" as const, runId: targetRun }]
						: []),
					{ kind: "run.finished", runId: targetRun, outcome: terminalOutcome },
				]);
				const finishedState = fold(prefix);
				const expectedStatus = finishedState.runs.get(targetRun)?.status;
				assert.ok(expectedStatus?.kind === "finished");
				const afterState = fold(
					toTimeline(trailing, prefix.length + 1),
					finishedState,
				);
				assert.deepEqual(
					afterState.runs.get(targetRun)?.status,
					expectedStatus,
				);
			},
		),
		pbtOptions("room.finished-terminal-outcome-immutability", {
			runs: 150,
			examples: [
				[
					true,
					{ kind: "cancelled" },
					[
						waitingOf(targetRun, 100, 60),
						{ kind: "run.recovering", runId: targetRun },
						resumedOf(targetRun, 5000, true),
						progressOf(targetRun, { kind: "note", text: "late" }, 2),
					],
				],
				[
					true,
					{ kind: "cancelled" },
					[
						{
							kind: "run.finished",
							runId: targetRun,
							outcome: { kind: "succeeded", replyMessageId: idOf.msg(100) },
						},
					],
				],
			],
		}),
	);
});

test("Property: latestArtifacts, context.patched, workspaceOfMember, and runsReadBy maintain projection invariants", () => {
	fc.assert(
		fc.property(
			fc.array(eventBodyArb, { minLength: 1, maxLength: 35, size: "max" }),
			(raw) => {
				let state = emptyRoom;
				let publishedSeq = 0;
				for (const event of buildValidTimeline(raw)) {
					const before = state;
					state = reduceRoom(state, event);
					if (event.kind === "artifact.published") publishedSeq = event.seq;
					assert.deepEqual(
						state.items.slice(0, before.items.length),
						before.items,
					);
					if (
						event.kind === "artifact.published" &&
						before.deliveryReview.kind === "review"
					) {
						assert.deepEqual(state.deliveryReview, before.deliveryReview);
					}
					if (event.kind === "run.recovering") {
						const was = before.runs.get(event.runId)?.status;
						const is = state.runs.get(event.runId)?.status;
						if (is?.kind === "recovering") {
							const isAway =
								was?.kind === "waiting" || was?.kind === "recovering";
							assert.equal(is.since, isAway ? was.since : event.at);
						}
					}
					if (event.kind === "context.patched") {
						assert.equal(state.items.length, before.items.length);
						const applied = applyContext(before.context, event.patches);
						assert.deepEqual(
							state.context,
							applied.ok ? applied.context : before.context,
						);
					}
					if (
						before.deliveryReview.kind === "final" &&
						(event.kind === "message.posted" ||
							event.kind === "context.patched" ||
							event.kind === "delivery.review_requested" ||
							runKinds.has(event.kind) ||
							event.kind === "run.queued")
					) {
						assert.deepEqual(state.deliveryReview, before.deliveryReview);
					}
				}
				const latest = latestArtifacts(state);
				const expectedReview = state.hasEditionLifecycle
					? state.deliveryReview.kind
					: latest.length === 0
						? "working"
						: latest.every(
									(item) =>
										state.acceptedArtifacts.get(item.lineageKey)?.artifactId ===
										item.id,
								)
							? "final"
							: "review";
				assert.equal(effectiveReviewStatus(state), expectedReview);
				const editions = orderedEditions(state);
				for (let i = 1; i < editions.length; i += 1) {
					const prev = editions[i - 1];
					const cur = editions[i];
					assert.ok(prev !== undefined && cur !== undefined);
					assert.ok(
						prev.number < cur.number ||
							(prev.number === cur.number && prev.seq <= cur.seq),
					);
				}
				assert.equal(latestEdition(state), editions.at(-1));
				const contributors = editionContributors(state);
				const reversed = {
					...state,
					artifacts: new Map([...state.artifacts].reverse()),
					editions: new Map([...state.editions].reverse()),
				};
				assert.equal(latestArtifactSeq(state), publishedSeq);
				assert.equal(latestArtifactSeq(reversed), publishedSeq);
				assert.deepEqual(latestArtifacts(reversed), latest);
				assert.deepEqual(orderedEditions(reversed), editions);
				for (const { seq } of [...editions, { seq: state.lastSeq }]) {
					assert.deepEqual(
						editionContributors(reversed, seq),
						editionContributors(state, seq),
					);
				}
				assert.deepEqual(
					contributors,
					editionContributors(state, state.lastSeq),
				);
				assert.equal(
					contributors.authoredBy.reduce((sum, entry) => sum + entry.count, 0),
					state.artifacts.size,
				);
				assert.equal(
					contributors.discussedBy.reduce((sum, entry) => sum + entry.count, 0),
					state.items.filter((item) => item.kind === "message").length,
				);
				assert.equal(
					contributors.agentRunBy.reduce((sum, entry) => sum + entry.count, 0),
					[...state.runs.values()].filter(
						(run) =>
							run.status.kind === "finished" &&
							run.status.outcome.kind === "succeeded",
					).length,
				);
				const seen = new Set<string>();
				for (let i = 0; i < latest.length; i += 1) {
					const cur = latest[i];
					assert.ok(cur !== undefined);
					assert.equal(seen.has(cur.lineageKey), false);
					seen.add(cur.lineageKey);
					if (i > 0) assert.ok((latest[i - 1]?.seq ?? 0) < cur.seq);
					for (const c of state.artifacts.values()) {
						if (c.lineageKey !== cur.lineageKey) continue;
						assert.ok(
							cur.version > c.version ||
								(cur.version === c.version && cur.seq >= c.seq),
						);
					}
				}
				for (const ws of state.workspaces.values()) {
					assert.equal(
						workspaceOfMember(state, ws.memberId)?.memberId,
						ws.memberId,
					);
				}
				for (const asker of state.runs.values()) {
					const visible = runsReadBy(state, asker);
					if (
						asker.status.kind === "queued" ||
						asker.status.startedAt === null
					) {
						assert.deepEqual(visible, []);
					} else {
						for (const other of visible) {
							assert.notEqual(other.id, asker.id);
							assert.notEqual(other.agentId, asker.agentId);
						}
					}
				}
			},
		),
		pbtOptions("room.projections-invariants", {
			runs: 120,
			examples: [
				[
					[
						queuedOf(targetRun),
						{ kind: "run.started", runId: targetRun },
						{ kind: "run.recovering", runId: targetRun },
						{ kind: "run.recovering", runId: targetRun },
						waitingOf(targetRun, 50, 60),
						{ kind: "run.recovering", runId: targetRun },
					],
				],
			],
		}),
	);
});
