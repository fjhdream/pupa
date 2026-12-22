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

export const ClientMessageId = prefixed<"ClientMessageId">("cmsg");
export type ClientMessageId = z.infer<typeof ClientMessageId>;

export const ImageId = prefixed<"ImageId">("img");
export type ImageId = z.infer<typeof ImageId>;

export const RunId = prefixed<"RunId">("run");
export type RunId = z.infer<typeof RunId>;

export const UserId = prefixed<"UserId">("usr");
export type UserId = z.infer<typeof UserId>;

export const MachineId = prefixed<"MachineId">("mch");
export type MachineId = z.infer<typeof MachineId>;

export const MachineConnectionId = prefixed<"MachineConnectionId">("mcn");
export type MachineConnectionId = z.infer<typeof MachineConnectionId>;

export const WorkspaceId = prefixed<"WorkspaceId">("wsp");
export type WorkspaceId = z.infer<typeof WorkspaceId>;

export const ArtifactId = prefixed<"ArtifactId">("art");
export type ArtifactId = z.infer<typeof ArtifactId>;

export const CheckId = prefixed<"CheckId">("chk");
export type CheckId = z.infer<typeof CheckId>;

export const OwnerCommandId = prefixed<"OwnerCommandId">("ocm");
export type OwnerCommandId = z.infer<typeof OwnerCommandId>;

export const EditionId = prefixed<"EditionId">("edn");
export type EditionId = z.infer<typeof EditionId>;

export const WorkspaceSyncId = prefixed<"WorkspaceSyncId">("wsy");
export type WorkspaceSyncId = z.infer<typeof WorkspaceSyncId>;

export const OrgId = prefixed<"OrgId">("org");
export type OrgId = z.infer<typeof OrgId>;

export const MachineToken = z
	.string()
	.regex(/^pmt_[A-Za-z0-9_-]{43}$/)
	.brand<"MachineToken">();
export type MachineToken = z.infer<typeof MachineToken>;

export const TraceId = z
	.string()
	.regex(/^trc_[0-9A-Za-z_-]{12,32}$/)
	.brand<"TraceId">();
export type TraceId = z.infer<typeof TraceId>;

export const RequestId = z
	.string()
	.regex(/^req_[0-9A-Za-z_-]{10,32}$/)
	.brand<"RequestId">();
export type RequestId = z.infer<typeof RequestId>;

export const idPrefix = {
	delivery: "dlv",
	member: "mem",
	message: "msg",
	clientMessage: "cmsg",
	image: "img",
	run: "run",
	user: "usr",
	machine: "mch",
	machineConnection: "mcn",
	workspace: "wsp",
	artifact: "art",
	check: "chk",
	ownerCommand: "ocm",
	edition: "edn",
	workspaceSync: "wsy",
	org: "org",
	trace: "trc",
	request: "req",
} as const;

const randomSuffix = () =>
	Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		(byte % 36).toString(36),
	).join("");

// The page makes only these two ids. As functions of their own they let the web
// build leave out the rest of `newId`.
export function newTraceId(): TraceId {
	return TraceId.parse(`trc_${randomSuffix()}`);
}

export function newClientMessageId(): ClientMessageId {
	return ClientMessageId.parse(`cmsg_${randomSuffix()}`);
}

export const newId = {
	delivery: () => DeliveryId.parse(`${idPrefix.delivery}_${randomSuffix()}`),
	member: () => MemberId.parse(`${idPrefix.member}_${randomSuffix()}`),
	message: () => MessageId.parse(`${idPrefix.message}_${randomSuffix()}`),
	clientMessage: newClientMessageId,
	image: () => ImageId.parse(`${idPrefix.image}_${randomSuffix()}`),
	run: () => RunId.parse(`${idPrefix.run}_${randomSuffix()}`),
	user: () => UserId.parse(`${idPrefix.user}_${randomSuffix()}`),
	machine: () => MachineId.parse(`${idPrefix.machine}_${randomSuffix()}`),
	machineConnection: () =>
		MachineConnectionId.parse(
			`${idPrefix.machineConnection}_${randomSuffix()}`,
		),
	workspace: () => WorkspaceId.parse(`${idPrefix.workspace}_${randomSuffix()}`),
	artifact: () => ArtifactId.parse(`${idPrefix.artifact}_${randomSuffix()}`),
	check: () => CheckId.parse(`${idPrefix.check}_${randomSuffix()}`),
	ownerCommand: () =>
		OwnerCommandId.parse(`${idPrefix.ownerCommand}_${randomSuffix()}`),
	edition: () => EditionId.parse(`${idPrefix.edition}_${randomSuffix()}`),
	workspaceSync: () =>
		WorkspaceSyncId.parse(`${idPrefix.workspaceSync}_${randomSuffix()}`),
	org: () => OrgId.parse(`${idPrefix.org}_${randomSuffix()}`),
	trace: newTraceId,
	request: () => RequestId.parse(`${idPrefix.request}_${randomSuffix()}`),
};
