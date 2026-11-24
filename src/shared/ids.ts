import { z } from "zod";

const prefixed = <Brand extends string>(prefix: string) =>
	z
		.string()
		.regex(new RegExp(`^${prefix}_[0-9a-z]{16}$`))
		.brand<Brand>();

export const DeliveryId = prefixed<"DeliveryId">("dlv");
export type DeliveryId = z.infer<typeof DeliveryId>;

export const MemberId = prefixed<"MemberId">("mem");
export type MemberId = z.infer<typeof MemberId>;

export const MessageId = prefixed<"MessageId">("msg");
export type MessageId = z.infer<typeof MessageId>;

export const RunId = prefixed<"RunId">("run");
export type RunId = z.infer<typeof RunId>;

export const idPrefix = {
	delivery: "dlv",
	member: "mem",
	message: "msg",
	run: "run",
} as const;
