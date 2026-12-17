import type { AgentMember } from "@pupa/contract/events.ts";
import type { UserId } from "@pupa/contract/ids.ts";

export type AvatarMember =
	| { kind: "human"; userId: UserId | undefined; displayName: string }
	| AgentMember;

export function avatarSeed(member: AvatarMember) {
	const id = member.kind === "human" ? member.userId : member.id;
	if (!id) return;
	const key = `pupa/1/${member.kind}/${id}`;
	let state = 2166136261;
	for (let i = 0; i < key.length; i++) {
		state = Math.imul(state ^ key.charCodeAt(i), 16777619);
	}
	function draw() {
		state = (state + 0x9e3779b9) | 0;
		let x = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
		x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
		return ((x ^ (x >>> 15)) >>> 0) / 4294967296;
	}
	function edge() {
		return [draw(), draw(), draw(), draw(), draw()] as const;
	}
	return [draw(), ...edge(), draw(), ...edge(), draw(), draw()] as const;
}

export type AvatarSeed = NonNullable<ReturnType<typeof avatarSeed>>;

export function avatarInk(seed: AvatarSeed) {
	const slot = Math.floor(seed[6] * 8);
	return ["ink", "muted", "umber", "rust"][Math.min(slot, 7 - slot)];
}
