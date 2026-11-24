import { z } from "zod";
import { AgentConfig, Handle } from "./events.ts";
import { DeliveryId, MemberId, MessageId, type RunId } from "./ids.ts";

export const Delivery = z.object({
	id: DeliveryId,
	title: z.string().min(1),
	brief: z.string(),
	workspaceDir: z.string().min(1),
	ownerId: MemberId,
	createdAt: z.iso.datetime(),
});
export type Delivery = z.infer<typeof Delivery>;

export const CreateDeliveryRequest = z.object({
	title: z.string().trim().min(1).max(120),
	brief: z.string().trim().max(4000).default(""),
	workspaceDir: z.string().trim().min(1).nullable().default(null),
});
export type CreateDeliveryRequest = z.infer<typeof CreateDeliveryRequest>;

export const AddAgentRequest = z.object({
	handle: Handle,
	displayName: z.string().trim().min(1).max(60),
	agent: AgentConfig,
});
export type AddAgentRequest = z.infer<typeof AddAgentRequest>;

export const PostMessageRequest = z.object({
	authorId: MemberId,
	body: z.string().trim().min(1).max(20000),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequest>;

export const DeliveryList = z.object({ deliveries: z.array(Delivery) });
export const AddAgentResponse = z.object({ memberId: MemberId });
export const PostMessageResponse = z.object({ messageId: MessageId });

export const ApiErrorCode = z.enum([
	"invalid_request",
	"not_found",
	"handle_taken",
	"author_not_human_member",
	"workspace_not_a_directory",
	"forbidden_origin",
	"internal",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const ApiError = z.object({
	error: z.object({ code: ApiErrorCode, message: z.string() }),
});
export type ApiError = z.infer<typeof ApiError>;

export const paths = {
	deliveries: "/api/deliveries",
	events: (id: DeliveryId) => `/api/deliveries/${id}/events`,
	members: (id: DeliveryId) => `/api/deliveries/${id}/members`,
	messages: (id: DeliveryId) => `/api/deliveries/${id}/messages`,
	cancelRun: (id: DeliveryId, runId: RunId) =>
		`/api/deliveries/${id}/runs/${runId}/cancel`,
} as const;
