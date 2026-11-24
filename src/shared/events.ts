import { z } from "zod";
import {
	DeliveryId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "./ids.ts";

export const Handle = z
	.string()
	.trim()
	.toLowerCase()
	.regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
	.brand<"Handle">();
export type Handle = z.infer<typeof Handle>;

export const handleFromName = (name: string): Handle | null => {
	const parsed = Handle.safeParse(
		name
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^[-_]+|[-_]+$/g, "")
			.slice(0, 32),
	);
	return parsed.success ? parsed.data : null;
};

export const ClaudeModel = z.enum([
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
	"claude-fable-5-2",
]);
export type ClaudeModel = z.infer<typeof ClaudeModel>;

export const AgentHost = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("server") }),
	z.object({
		kind: z.literal("machine"),
		machineId: MachineId,
		machineName: z.string().min(1).max(60),
	}),
]);
export type AgentHost = z.infer<typeof AgentHost>;

export const AgentConfig = z.discriminatedUnion("runner", [
	z.object({
		runner: z.literal("claude-code"),
		model: ClaudeModel,
		host: AgentHost,
	}),
]);
export type AgentConfig = z.infer<typeof AgentConfig>;
export type RunnerKind = AgentConfig["runner"];

export const Role = z.enum(["owner", "member"]);
export type Role = z.infer<typeof Role>;

const memberBase = {
	id: MemberId,
	handle: Handle,
	displayName: z.string().min(1).max(60),
};

export const HumanMember = z.object({
	...memberBase,
	kind: z.literal("human"),
	userId: UserId,
	role: Role,
});
export type HumanMember = z.infer<typeof HumanMember>;

export const AgentMember = z.object({
	...memberBase,
	kind: z.literal("agent"),
	agent: AgentConfig,
});
export type AgentMember = z.infer<typeof AgentMember>;

export const Member = z.discriminatedUnion("kind", [HumanMember, AgentMember]);
export type Member = z.infer<typeof Member>;

export const Message = z.object({
	id: MessageId,
	authorId: MemberId,
	body: z.string().min(1),
	mentions: z.array(MemberId),
});
export type Message = z.infer<typeof Message>;

export const RunStep = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("note"), text: z.string() }),
	z.object({
		kind: z.literal("tool"),
		callId: z.string(),
		tool: z.string(),
		summary: z.string(),
	}),
	z.object({
		kind: z.literal("tool-result"),
		callId: z.string(),
		ok: z.boolean(),
	}),
]);
export type RunStep = z.infer<typeof RunStep>;

const AgentFailure = z.object({
	reason: z.literal("agent"),
	detail: z.string(),
});
const SandboxFailure = z.object({
	reason: z.literal("sandbox-unavailable"),
	detail: z.string(),
});

export const RunnerFailure = z.discriminatedUnion("reason", [
	AgentFailure,
	SandboxFailure,
]);
export type RunnerFailure = z.infer<typeof RunnerFailure>;

export const RunFailure = z.discriminatedUnion("reason", [
	AgentFailure,
	SandboxFailure,
	z.object({ reason: z.literal("no-reply") }),
	z.object({ reason: z.literal("machine-offline"), machineName: z.string() }),
	z.object({
		reason: z.literal("machine-disconnected"),
		machineName: z.string(),
	}),
	z.object({ reason: z.literal("server-restarted") }),
]);
export type RunFailure = z.infer<typeof RunFailure>;

export const RunOutcome = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("succeeded"), replyMessageId: MessageId }),
	z.object({ kind: z.literal("failed"), failure: RunFailure }),
	z.object({ kind: z.literal("cancelled") }),
]);
export type RunOutcome = z.infer<typeof RunOutcome>;

export const EventBody = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("member.joined"), member: Member }),
	z.object({ kind: z.literal("message.posted"), message: Message }),
	z.object({
		kind: z.literal("run.queued"),
		run: z.object({
			id: RunId,
			agentId: MemberId,
			triggerMessageId: MessageId,
		}),
	}),
	z.object({ kind: z.literal("run.started"), runId: RunId }),
	z.object({ kind: z.literal("run.progress"), runId: RunId, step: RunStep }),
	z.object({
		kind: z.literal("run.finished"),
		runId: RunId,
		outcome: RunOutcome,
	}),
]);
export type EventBody = z.infer<typeof EventBody>;

export const EventEnvelope = z.object({
	deliveryId: DeliveryId,
	seq: z.number().int().positive(),
	at: z.iso.datetime(),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const TimelineEvent = EventEnvelope.and(EventBody);
export type TimelineEvent = EventEnvelope & EventBody;
