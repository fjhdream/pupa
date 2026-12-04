import { createHash } from "node:crypto";
import { z } from "zod";
import {
	type AgentConfig,
	type AgentMember,
	type EventBody,
	Handle,
	type HumanMember,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import { claudePermissionsDefault } from "../../packages/contract/src/permissions.ts";
import { emptyRoom, reduceRoom } from "../../packages/contract/src/room.ts";
import { Email, type User } from "../../packages/contract/src/web-api.ts";
import { hashToken, newToken } from "../../src/server/auth.ts";
import { defaultOrgId, type Store } from "../../src/server/store.ts";
import { openPostgresStore } from "../../src/server/store-postgres.ts";
import { openSqliteStore } from "../../src/server/store-sqlite.ts";
import { buildBenchReply, buildBenchStep } from "./bench-runner.ts";

export const FixtureProfile = z.object({
	name: z.string().min(1),
	rooms: z.number().int().min(1).max(32),
	messagesPerRoom: z.number().int().min(1).max(5000),
	completedRunsPerRoom: z.number().int().min(0).max(100),
	stepsPerCompletedRun: z.number().int().min(0).max(500),
	streamingSteps: z.number().int().min(1).max(2000),
	streamingIntervalMs: z.number().int().min(0).max(1000),
	concurrentAgents: z.number().int().min(1).max(8),
});
export type FixtureProfile = z.infer<typeof FixtureProfile>;

export const fixturePresets = {
	standard: FixtureProfile.parse({
		name: "standard",
		rooms: 3,
		messagesPerRoom: 60,
		completedRunsPerRoom: 2,
		stepsPerCompletedRun: 25,
		streamingSteps: 120,
		streamingIntervalMs: 8,
		concurrentAgents: 1,
	}),
	heavy: FixtureProfile.parse({
		name: "heavy",
		rooms: 4,
		messagesPerRoom: 500,
		completedRunsPerRoom: 10,
		stepsPerCompletedRun: 100,
		streamingSteps: 240,
		streamingIntervalMs: 4,
		concurrentAgents: 4,
	}),
} as const satisfies Record<string, FixtureProfile>;

export type FixturePresetName = keyof typeof fixturePresets;

export const resolveFixtureProfile = (
	name: string,
	overrides?: Partial<Omit<FixtureProfile, "name">>,
): FixtureProfile => {
	const preset = Object.hasOwn(fixturePresets, name)
		? fixturePresets[name as FixturePresetName]
		: undefined;
	if (preset === undefined) {
		throw new Error(
			`Unknown fixture profile "${name}". Expected one of: ${Object.keys(fixturePresets).join(", ")}.`,
		);
	}
	const definedOverrides: Record<string, unknown> = {};
	if (overrides !== undefined) {
		for (const [key, value] of Object.entries(overrides)) {
			if (value !== undefined) definedOverrides[key] = value;
		}
	}
	return FixtureProfile.parse({ ...preset, ...definedOverrides });
};

export type SeededDataset = {
	profile: FixtureProfile;
	userId: UserId;
	email: Email;
	sessionToken: string;
	primaryDeliveryId: DeliveryId;
	deliveryIds: DeliveryId[];
	agentHandles: string[];
	eventCountPerRoom: number;
};

export type SeedStoreOptions = {
	profile: FixtureProfile;
	mode: "local" | "shared";
	workspaceDir: string;
	machineId?: MachineId;
	machineName?: string;
};

const dummyPasswordHash =
	"scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const eventBatchSize = 500;
const snapshotCadence = 50;
const seedEpochMs = Date.UTC(2026, 0, 15, 9, 0, 0);

const deterministicSuffix = (seed: string): string => {
	const digest = createHash("sha256").update(seed).digest();
	let suffix = "";
	for (let index = 0; index < 16; index += 1) {
		suffix += ((digest[index] ?? 0) % 36).toString(36);
	}
	return suffix;
};

const deterministicId = {
	user: (seed: string) => UserId.parse(`usr_${deterministicSuffix(seed)}`),
	delivery: (seed: string) =>
		DeliveryId.parse(`dlv_${deterministicSuffix(seed)}`),
	member: (seed: string) => MemberId.parse(`mem_${deterministicSuffix(seed)}`),
	message: (seed: string) =>
		MessageId.parse(`msg_${deterministicSuffix(seed)}`),
	run: (seed: string) => RunId.parse(`run_${deterministicSuffix(seed)}`),
	machine: (seed: string) =>
		MachineId.parse(`mch_${deterministicSuffix(seed)}`),
};

const messageTemplates = [
	(roomIdx: number, msgIdx: number) =>
		[
			`### Room ${roomIdx + 1} Checkpoint ${msgIdx + 1}`,
			"",
			`Checking **timeline replay** and \`room_snapshots\` hydration for batch \`#${msgIdx + 1}\`.`,
			"",
			"- Verify `eventsAfter` tail stays bounded",
			"- Measure `requestAnimationFrame` p95 during streaming",
			"- Keep rendered DOM node count predictable",
		].join("\n"),
	(roomIdx: number, msgIdx: number) =>
		[
			`Profiling snapshot serialization for **room ${roomIdx + 1}** message ${msgIdx + 1}:`,
			"",
			"```ts",
			`export const sample_${roomIdx}_${msgIdx} = {`,
			`	room: ${roomIdx + 1},`,
			`	seqOffset: ${msgIdx + 1},`,
			'	phase: "replay",',
			"} as const;",
			"```",
		].join("\n"),
	(roomIdx: number, msgIdx: number) =>
		[
			`#### Latency Breakdown #${msgIdx + 1} (Room ${roomIdx + 1})`,
			"",
			"| Stage | p50 (ms) | p95 (ms) | Status |",
			"| --- | ---: | ---: | --- |",
			`| DB replay | ${(4.2 + (msgIdx % 5)).toFixed(1)} | ${(8.5 + (msgIdx % 7)).toFixed(1)} | ok |`,
			`| Reduce room | ${(1.8 + (msgIdx % 4)).toFixed(1)} | ${(3.6 + (msgIdx % 5)).toFixed(1)} | ok |`,
			`| Markdown render | ${(6.1 + (msgIdx % 6)).toFixed(1)} | ${(12.4 + (msgIdx % 8)).toFixed(1)} | ok |`,
		].join("\n"),
	(roomIdx: number, msgIdx: number) =>
		[
			`1. Inspect [room.ts](src/server/room.ts) snapshot loading in room ${roomIdx + 1}.`,
			`2. Compare **SQLite** and **PostgreSQL** query timing on message \`#${msgIdx + 1}\`.`,
			"3. Confirm zero leaked credentials in trace output.",
		].join("\n"),
	(roomIdx: number, msgIdx: number) =>
		[
			`> Note #${msgIdx + 1}: Room ${roomIdx + 1} keeps deterministic seed timestamps so diffs remain reproducible.`,
			"",
			"Observed **steady heap size** after snapshot compaction with `roomSnapshotEveryEvents = 50`.",
		].join("\n"),
] as const;

const buildMessageBody = (
	roomIndex: number,
	msgIndex: number,
	mentionHandle?: string,
): string => {
	const template =
		messageTemplates[(roomIndex + msgIndex) % messageTemplates.length] ??
		messageTemplates[0];
	const base = template(roomIndex, msgIndex);
	return mentionHandle === undefined
		? base
		: `@${mentionHandle} please review this benchmark step:\n\n${base}`;
};

const pickTriggerMessageIndices = (
	messagesPerRoom: number,
	completedRunsPerRoom: number,
): Map<number, number[]> => {
	const byMessageIndex = new Map<number, number[]>();
	if (completedRunsPerRoom <= 0) return byMessageIndex;
	const directCount = Math.min(messagesPerRoom, completedRunsPerRoom);
	for (let runIndex = 0; runIndex < directCount; runIndex += 1) {
		const msgIndex = Math.floor(
			((runIndex + 1) * messagesPerRoom) / (directCount + 1),
		);
		const existing = byMessageIndex.get(msgIndex) ?? [];
		existing.push(runIndex);
		byMessageIndex.set(msgIndex, existing);
	}
	const lastMessageIndex = messagesPerRoom - 1;
	for (
		let runIndex = directCount;
		runIndex < completedRunsPerRoom;
		runIndex += 1
	) {
		const existing = byMessageIndex.get(lastMessageIndex) ?? [];
		existing.push(runIndex);
		byMessageIndex.set(lastMessageIndex, existing);
	}
	return byMessageIndex;
};

const buildAgentConfig = (
	mode: "local" | "shared",
	machineId: MachineId,
	machineName: string,
): AgentConfig => ({
	runner: "claude-code",
	model: "claude-opus-5-5",
	host:
		mode === "shared"
			? { kind: "server" }
			: { kind: "machine", machineId, machineName },
	permissions: claudePermissionsDefault(),
});

export const seedStore = async (
	store: Store,
	options: SeedStoreOptions,
): Promise<SeededDataset> => {
	const profile = FixtureProfile.parse(options.profile);
	const userId = deterministicId.user(`bench:user:${options.mode}`);
	const email = Email.parse(
		options.mode === "local" ? "local@pupa.localhost" : "bench@pupa.example",
	);
	const user: User = {
		id: userId,
		email,
		displayName: "Bench Owner",
		isAdmin: true,
	};
	const userCreatedAt = new Date(seedEpochMs).toISOString();
	const created = await store.createInitialAdmin(
		{ user, passwordHash: dummyPasswordHash },
		userCreatedAt,
	);
	if (!created) throw new Error("seedStore needs a store with no accounts.");

	let sessionToken = "";
	if (options.mode === "shared") {
		const token = newToken.session();
		const now = new Date();
		const expiresAt = new Date(
			now.getTime() + 24 * 60 * 60 * 1000,
		).toISOString();
		await store.insertSession({
			tokenHash: hashToken(token),
			userId,
			createdAt: now.toISOString(),
			expiresAt,
		});
		sessionToken = token;
	}

	const resolvedMachineId =
		options.machineId ??
		deterministicId.machine(`bench:machine:${options.mode}`);
	const resolvedMachineName = options.machineName ?? "Bench Machine";
	const agentHandles = Array.from(
		{ length: profile.concurrentAgents },
		(_, index) => `bench${index + 1}`,
	);
	const triggerPlan = pickTriggerMessageIndices(
		profile.messagesPerRoom,
		profile.completedRunsPerRoom,
	);

	const deliveryIds: DeliveryId[] = [];
	let eventCountPerRoom = 0;

	for (let roomIndex = 0; roomIndex < profile.rooms; roomIndex += 1) {
		const deliveryId = deterministicId.delivery(`bench:room:${roomIndex}`);
		const humanMemId = deterministicId.member(`bench:room:${roomIndex}:human`);
		const newestFirstRoomStartMs =
			seedEpochMs + (profile.rooms - roomIndex) * 600_000;
		const roomCreatedAt = new Date(newestFirstRoomStartMs).toISOString();

		await store.insertDelivery({
			id: deliveryId,
			title:
				roomIndex === 0
					? `Benchmark Room 1 (${profile.name})`
					: `Benchmark Room ${roomIndex + 1} (${profile.name})`,
			brief: `Deterministic ${profile.name} benchmark fixture room ${roomIndex + 1}.`,
			workspaceDir: options.workspaceDir,
			ownerId: humanMemId,
			createdAt: roomCreatedAt,
			orgId: defaultOrgId,
		});
		deliveryIds.push(deliveryId);

		const humanMember: HumanMember = {
			kind: "human",
			id: humanMemId,
			handle: Handle.parse("owner"),
			displayName: "Bench Owner",
			userId,
			role: "owner",
		};
		const agentMembers: AgentMember[] = agentHandles.map(
			(handle, agentIndex) => ({
				kind: "agent",
				id: deterministicId.member(
					`bench:room:${roomIndex}:agent:${agentIndex}`,
				),
				handle: Handle.parse(handle),
				displayName: `Bench Agent ${agentIndex + 1}`,
				agent: buildAgentConfig(
					options.mode,
					resolvedMachineId,
					resolvedMachineName,
				),
			}),
		);

		const events: TimelineEvent[] = [];
		const pushEvent = (body: EventBody) => {
			const seq = events.length + 1;
			events.push({
				deliveryId,
				seq,
				at: new Date(newestFirstRoomStartMs + seq * 1_000).toISOString(),
				...body,
			});
		};

		pushEvent({ kind: "member.joined", member: humanMember });
		for (const agent of agentMembers) {
			pushEvent({ kind: "member.joined", member: agent });
		}

		for (let msgIndex = 0; msgIndex < profile.messagesPerRoom; msgIndex += 1) {
			const scheduledRuns = triggerPlan.get(msgIndex) ?? [];
			const primaryRunIndex = scheduledRuns[0];
			const mentionedAgents = [
				...new Set(
					scheduledRuns
						.map((runIndex) => agentMembers[runIndex % agentMembers.length])
						.filter((agent): agent is AgentMember => agent !== undefined),
				),
			];
			const triggerMessageId = deterministicId.message(
				`bench:room:${roomIndex}:msg:${msgIndex}`,
			);
			const primaryAgent =
				primaryRunIndex === undefined
					? undefined
					: agentMembers[primaryRunIndex % agentMembers.length];

			pushEvent({
				kind: "message.posted",
				message: {
					id: triggerMessageId,
					authorId: humanMemId,
					body: buildMessageBody(roomIndex, msgIndex, primaryAgent?.handle),
					mentions: mentionedAgents.map((agent) => agent.id),
				},
			});

			for (const runIndex of scheduledRuns) {
				const agent = agentMembers[runIndex % agentMembers.length];
				if (agent === undefined) continue;
				const runId = deterministicId.run(
					`bench:room:${roomIndex}:run:${runIndex}`,
				);
				const replyMessageId = deterministicId.message(
					`bench:room:${roomIndex}:run:${runIndex}:reply`,
				);

				pushEvent({
					kind: "run.queued",
					run: {
						id: runId,
						agentId: agent.id,
						triggerMessageId,
					},
				});
				pushEvent({ kind: "run.started", runId });
				for (
					let stepIndex = 0;
					stepIndex < profile.stepsPerCompletedRun;
					stepIndex += 1
				) {
					pushEvent({
						kind: "run.progress",
						runId,
						step: buildBenchStep(
							stepIndex,
							profile.stepsPerCompletedRun,
							`r${roomIndex}-run${runIndex}`,
						),
					});
				}
				pushEvent({
					kind: "message.posted",
					message: {
						id: replyMessageId,
						authorId: agent.id,
						body: `@owner\n\n${buildBenchReply(profile.stepsPerCompletedRun)}`,
						mentions: [humanMemId],
					},
				});
				pushEvent({
					kind: "run.finished",
					runId,
					outcome: { kind: "succeeded", replyMessageId },
				});
			}
		}

		for (let offset = 0; offset < events.length; offset += eventBatchSize) {
			await store.insertEvents(events.slice(offset, offset + eventBatchSize));
		}

		const snapshotIndex =
			events.length > snapshotCadence
				? Math.floor((events.length - 1) / snapshotCadence) * snapshotCadence
				: events.length;
		const checkpointEvents = events.slice(0, snapshotIndex);
		const lastCheckpoint = checkpointEvents.at(-1);
		if (lastCheckpoint !== undefined) {
			const checkpointState = checkpointEvents.reduce(reduceRoom, emptyRoom);
			await store.saveRoomSnapshot(
				deliveryId,
				lastCheckpoint.seq,
				checkpointState,
				lastCheckpoint.at,
			);
		}
		eventCountPerRoom = events.length;
	}

	await store.backfillReadModels();

	const primaryDeliveryId = deliveryIds[0];
	if (primaryDeliveryId === undefined) {
		throw new Error("Fixture profile produced zero deliveries.");
	}

	return {
		profile,
		userId,
		email,
		sessionToken,
		primaryDeliveryId,
		deliveryIds,
		agentHandles,
		eventCountPerRoom,
	};
};

export type SeedFileOptions = Omit<SeedStoreOptions, "mode"> & {
	mode?: "local" | "shared";
};

export const seedSqliteFile = async (
	sqlitePath: string,
	options: SeedFileOptions,
): Promise<SeededDataset> => {
	const store = await openSqliteStore(sqlitePath);
	try {
		return await seedStore(store, {
			...options,
			mode: options.mode ?? "local",
		});
	} finally {
		await store.close();
	}
};

export const seedPostgresDatabase = async (
	databaseUrl: string,
	options: SeedFileOptions,
): Promise<SeededDataset> => {
	const store = await openPostgresStore(databaseUrl);
	try {
		return await seedStore(store, {
			...options,
			mode: options.mode ?? "shared",
		});
	} finally {
		await store.close();
	}
};
