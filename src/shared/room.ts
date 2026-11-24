import type { Member, Message, RunOutcome, RunStep } from "./events.ts";
import type { MemberId, MessageId, RunId } from "./ids.ts";

export type RunStatus =
	| { kind: "queued" }
	| { kind: "running"; startedAt: string }
	| {
			kind: "finished";
			startedAt: string | null;
			finishedAt: string;
			outcome: RunOutcome;
	  };

export type Run = {
	id: RunId;
	agentId: MemberId;
	triggerMessageId: MessageId;
	queuedAt: string;
	steps: readonly RunStep[];
	status: RunStatus;
};

export type TimelineItem =
	| { kind: "joined"; seq: number; at: string; memberId: MemberId }
	| { kind: "message"; seq: number; at: string; message: Message }
	| { kind: "run"; seq: number; at: string; runId: RunId };

export type RoomState = {
	lastSeq: number;
	members: readonly Member[];
	items: readonly TimelineItem[];
	runs: ReadonlyMap<RunId, Run>;
};
