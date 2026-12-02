import { z } from "zod";
import {
	ContextPatch,
	emptyContext,
	type SharedContext,
} from "../../packages/contract/src/context.ts";
import {
	Member,
	Message,
	RunOutcome,
	RunStep,
} from "../../packages/contract/src/events.ts";
import {
	MachineId,
	MemberId,
	MessageId,
	RunId,
} from "../../packages/contract/src/ids.ts";
import type {
	RoomState,
	Run,
	RunStatus,
	TimelineItem,
} from "../../packages/contract/src/room.ts";
import { Thinking } from "../../packages/contract/src/thinking.ts";

const SharedContextSnapshot = z.object({
	goal: z.string(),
	focus: z.string(),
	summary: z.string(),
	constraints: z.array(z.string()),
	decisions: z.array(z.string()),
	openQuestions: z.array(z.string()),
});

const RunStatusSnapshot: z.ZodType<RunStatus> = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("queued") }),
	z.object({
		kind: z.literal("running"),
		startedAt: z.string(),
		resumedAt: z.string().optional(),
	}),
	z.object({
		kind: z.literal("waiting"),
		startedAt: z.string().nullable(),
		since: z.string(),
		deadline: z.string(),
	}),
	z.object({
		kind: z.literal("recovering"),
		startedAt: z.string().nullable(),
		since: z.string(),
	}),
	z.object({
		kind: z.literal("finished"),
		startedAt: z.string().nullable(),
		finishedAt: z.string(),
		outcome: RunOutcome,
	}),
]);

const RunSnapshot: z.ZodType<Run> = z.object({
	id: RunId,
	agentId: MemberId,
	triggerMessageId: MessageId,
	queuedAt: z.string(),
	steps: z.array(RunStep),
	nextBatch: z.number().int().nonnegative(),
	status: RunStatusSnapshot,
	thinking: Thinking.optional(),
});

const TimelineItemSnapshot: z.ZodType<TimelineItem> = z.discriminatedUnion(
	"kind",
	[
		z.object({
			kind: z.literal("joined"),
			seq: z.number().int().positive(),
			at: z.string(),
			memberId: MemberId,
		}),
		z.object({
			kind: z.literal("message"),
			seq: z.number().int().positive(),
			at: z.string(),
			message: Message,
		}),
		z.object({
			kind: z.literal("run"),
			seq: z.number().int().positive(),
			at: z.string(),
			runId: RunId,
		}),
		z.object({
			kind: z.literal("recovery"),
			seq: z.number().int().positive(),
			at: z.string(),
			machineId: MachineId,
			machineName: z.string(),
			runIds: z.array(RunId),
			cause: z.enum(["timeout", "revoked"]),
		}),
	],
);

const RoomSnapshotPayload = z.object({
	version: z.literal(1),
	lastSeq: z.number().int().nonnegative(),
	members: z.array(Member),
	items: z.array(TimelineItemSnapshot),
	runs: z.array(z.tuple([RunId, RunSnapshot])),
	context: SharedContextSnapshot.default(emptyContext),
});

export const serializeContext = (context: SharedContext): string =>
	JSON.stringify(context);

export const deserializeContext = (raw: string): SharedContext =>
	SharedContextSnapshot.parse(JSON.parse(raw));

export const serializeRoomState = (state: RoomState): string =>
	JSON.stringify({
		version: 1,
		lastSeq: state.lastSeq,
		members: state.members,
		items: state.items,
		runs: [...state.runs.entries()],
		context: state.context,
	});

export const deserializeRoomState = (raw: string): RoomState => {
	const parsed = RoomSnapshotPayload.parse(JSON.parse(raw));
	return {
		lastSeq: parsed.lastSeq,
		members: parsed.members,
		items: parsed.items,
		runs: new Map(parsed.runs),
		context: parsed.context,
	};
};

export { ContextPatch };
