import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { z } from "zod";
import { Handle, handleFromName } from "../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	MachineId,
	MemberId,
	OrgId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import {
	Email,
	MachinePrograms,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { MachineMount } from "../../packages/contract/src/workspaces.ts";
import { machineNameOfThisComputer } from "../machine/computer-names.ts";

export const meshOrgId = OrgId.parse("org_tailnetmesh00000");
export const meshProtocolVersion = "1.0.0";

export function deterministicBase36Suffix(seed: string): string {
	const digest = createHash("sha256").update(seed).digest();
	let suffix = "";
	for (let index = 0; index < 16; index += 1) {
		const byte = digest[index] ?? 0;
		suffix += (byte % 36).toString(36);
	}
	return suffix;
}

export function deterministicUserId(seed: string): UserId {
	return UserId.parse(`usr_${deterministicBase36Suffix(`user:${seed}`)}`);
}

export function deterministicMachineId(seed: string): MachineId {
	return MachineId.parse(`mch_${deterministicBase36Suffix(`machine:${seed}`)}`);
}

export function deterministicHumanMemberId(
	deliveryId: DeliveryId,
	userId: UserId,
): MemberId {
	return MemberId.parse(
		`mem_${deterministicBase36Suffix(`member:${deliveryId}:${userId}`)}`,
	);
}

export function normalizeMeshEmail(raw: string, fallbackHost: string): Email {
	const trimmed = raw.trim().toLowerCase();
	const direct = Email.safeParse(trimmed);
	if (direct.success) {
		return direct.data;
	}
	const localPart =
		trimmed
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^[-._]+|[-._]+$/g, "")
			.slice(0, 48) || "pupa";
	const hostPart =
		fallbackHost
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "local";
	return Email.parse(`${localPart}@${hostPart}.tailnet`);
}

export function displayNameFromEmailOrHost(
	email: string,
	fallback: string,
): string {
	const local = email.split("@")[0]?.trim() ?? "";
	const candidate = (local !== "" ? local : fallback).trim().slice(0, 60);
	return candidate !== "" ? candidate : "Pupa 用户";
}

export function handleForHuman(
	displayName: string,
	email: string,
	userId: UserId,
): Handle {
	return (
		handleFromName(displayName) ??
		handleFromName(email.split("@")[0] ?? "") ??
		Handle.parse(`u-${userId.slice(4, 12)}`)
	);
}

const persistedNodeIdentitySchema = z.object({
	nodeId: z.string().min(1).max(128),
	fallbackSeed: z.string().min(1).max(128),
	createdAt: z.iso.datetime(),
});

export interface LocalNodeIdentity {
	readonly nodeId: string;
	readonly machineId: MachineId;
	readonly machineName: string;
	readonly userId: UserId;
	readonly userEmail: Email;
	readonly userDisplayName: string;
	readonly tailnetName: string;
	readonly tailscaleStableId: string | null;
	readonly tailscaleNodeKey: string | null;
	readonly tailscaleUserLogin: string | null;
	readonly tailscaleDnsName: string | null;
	readonly tailscaleIps: readonly string[];
	readonly createdAt: string;
}

export interface TailscaleSelfInfo {
	readonly stableId?: string;
	readonly nodeKey?: string;
	readonly hostName?: string;
	readonly dnsName?: string;
	readonly userLogin?: string;
	readonly userDisplayName?: string;
	readonly tailnetName?: string;
	readonly tailscaleIps?: readonly string[];
}

export function loadOrCreateLocalNodeIdentity(options: {
	readonly identityFile: string;
	readonly machineName?: string;
	readonly userDisplayName?: string;
	readonly userEmail?: string;
	readonly tailscaleSelf?: TailscaleSelfInfo;
}): LocalNodeIdentity {
	let persisted: z.infer<typeof persistedNodeIdentitySchema> | undefined;
	if (existsSync(options.identityFile)) {
		try {
			persisted = persistedNodeIdentitySchema.parse(
				JSON.parse(readFileSync(options.identityFile, "utf8")),
			);
		} catch (error) {
			// Replace unreadable local identity file cleanly.
			void error;
			persisted = undefined;
		}
	}
	if (persisted === undefined) {
		const fallbackSeed = randomBytes(16).toString("hex");
		persisted = {
			nodeId: `node_${deterministicBase36Suffix(fallbackSeed)}`,
			fallbackSeed,
			createdAt: new Date().toISOString(),
		};
		mkdirSync(dirname(options.identityFile), { recursive: true });
		writeFileSync(
			options.identityFile,
			`${JSON.stringify(persisted, null, 2)}\n`,
			{ mode: 0o600 },
		);
	}

	let osUsername = "pupa";
	try {
		osUsername = userInfo().username || "pupa";
	} catch (error) {
		void error;
	}

	const self = options.tailscaleSelf;
	const stableNodeSeed =
		self?.stableId !== undefined && self.stableId.trim() !== ""
			? `ts:${self.stableId.trim()}`
			: `local:${persisted.nodeId}`;
	const nodeId =
		self?.stableId !== undefined && self.stableId.trim() !== ""
			? `ts_${self.stableId.trim()}`
			: persisted.nodeId;
	const machineId = deterministicMachineId(stableNodeSeed);

	const rawMachineName =
		options.machineName?.trim() ||
		self?.hostName?.trim() ||
		machineNameOfThisComputer();
	const machineName = rawMachineName.slice(0, 60) || "这台电脑";

	const tailnetName = self?.tailnetName?.trim() || "Tailscale 联机";
	const rawEmailSource =
		options.userEmail?.trim() || self?.userLogin?.trim() || osUsername;
	const userEmail = normalizeMeshEmail(rawEmailSource, machineName);

	// Same Tailscale userLogin (or explicit userEmail) maps to the exact same
	// UserId across all hosts belonging to that person.
	const userIdentitySeed =
		options.userEmail?.trim().toLowerCase() ||
		self?.userLogin?.trim().toLowerCase() ||
		`local:${persisted.fallbackSeed}`;
	const userId = deterministicUserId(userIdentitySeed);

	const userDisplayName = (
		options.userDisplayName?.trim() ||
		self?.userDisplayName?.trim() ||
		displayNameFromEmailOrHost(userEmail, osUsername)
	).slice(0, 60);

	return {
		nodeId,
		machineId,
		machineName,
		userId,
		userEmail,
		userDisplayName,
		tailnetName,
		tailscaleStableId: self?.stableId?.trim() || null,
		tailscaleNodeKey: self?.nodeKey?.trim() || null,
		tailscaleUserLogin: self?.userLogin?.trim() || null,
		tailscaleDnsName: self?.dnsName?.trim() || null,
		tailscaleIps: self?.tailscaleIps ? [...self.tailscaleIps] : [],
		createdAt: persisted.createdAt,
	};
}

export function userFromNodeIdentity(identity: LocalNodeIdentity): User {
	return {
		id: identity.userId,
		email: identity.userEmail,
		displayName: identity.userDisplayName,
		isAdmin: true,
	};
}

export const nodeAdvertisementSchema = z.object({
	meshVersion: z.string().min(1).max(32),
	nodeId: z.string().min(1).max(128),
	machineId: MachineId,
	machineName: z.string().min(1).max(60),
	userId: UserId,
	userEmail: Email,
	userDisplayName: z.string().min(1).max(60),
	tailnetName: z.string().min(1).max(120),
	tailscaleStableId: z.string().min(1).max(128).nullable(),
	tailscaleNodeKey: z.string().min(1).max(128).nullable(),
	tailscaleUserLogin: z.string().min(1).max(254).nullable(),
	meshUrl: z.string().min(1).max(512),
	programs: MachinePrograms,
	mounts: z.array(MachineMount),
	createdAt: z.iso.datetime(),
	observedAt: z.iso.datetime(),
});

export type NodeAdvertisement = z.infer<typeof nodeAdvertisementSchema>;
