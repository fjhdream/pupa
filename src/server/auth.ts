import {
	createHash,
	randomBytes,
	type ScryptOptions,
	scrypt,
	timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { type Email, InviteToken, MachineToken } from "../shared/api.ts";

const keyLength = 32;
const cost: Required<Pick<ScryptOptions, "N" | "r" | "p">> = {
	N: 16384,
	r: 8,
	p: 1,
};

const derive = (
	password: string,
	salt: Buffer,
	options: ScryptOptions,
	length: number,
) =>
	new Promise<Buffer>((resolve, reject) => {
		scrypt(password, salt, length, options, (error, key) =>
			error === null ? resolve(key) : reject(error),
		);
	});

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

const StoredPassword = z
	.tuple([
		z.literal("scrypt"),
		z.coerce.number().int().positive(),
		z.coerce.number().int().positive(),
		z.coerce.number().int().positive(),
		base64url,
		base64url,
	])
	.transform(([, N, r, p, salt, key]) => ({
		options: { N, r, p },
		salt: Buffer.from(salt, "base64url"),
		key: Buffer.from(key, "base64url"),
	}));

export const hashPassword = async (password: string): Promise<string> => {
	const salt = randomBytes(16);
	const key = await derive(password, salt, cost, keyLength);
	return [
		"scrypt",
		cost.N,
		cost.r,
		cost.p,
		salt.toString("base64url"),
		key.toString("base64url"),
	].join("$");
};

export const verifyPassword = async (
	password: string,
	stored: string,
): Promise<boolean> => {
	const parsed = StoredPassword.safeParse(stored.split("$"));
	if (!parsed.success) return false;
	const { options, salt, key } = parsed.data;
	const candidate = await derive(password, salt, options, key.length);
	return timingSafeEqual(candidate, key);
};

export const SessionToken = z
	.string()
	.regex(/^pss_[A-Za-z0-9_-]{43}$/)
	.brand<"SessionToken">();
export type SessionToken = z.infer<typeof SessionToken>;

const secret = (prefix: string) =>
	`${prefix}_${randomBytes(32).toString("base64url")}`;

export const newToken = {
	session: () => SessionToken.parse(secret("pss")),
	invite: () => InviteToken.parse(secret("inv")),
	machine: () => MachineToken.parse(secret("pmt")),
};

export const hashToken = (token: SessionToken | InviteToken | MachineToken) =>
	createHash("sha256").update(token).digest("hex");

type Attempts = { at: number[]; lockedUntil: number };

export type LoginThrottle = {
	attempt(email: Email): boolean;
	succeeded(email: Email): void;
};

export const createLoginThrottle = ({
	limit,
	windowMs,
}: {
	limit: number;
	windowMs: number;
}): LoginThrottle => {
	const attempts = new Map<Email, Attempts>();
	const recent = (entry: Attempts, now: number) =>
		entry.at.filter((at) => now - at < windowMs);

	const forgetStale = (now: number) => {
		for (const [email, entry] of attempts) {
			if (entry.lockedUntil <= now && recent(entry, now).length === 0) {
				attempts.delete(email);
			}
		}
	};

	return {
		attempt: (email) => {
			const now = Date.now();
			forgetStale(now);
			const entry = attempts.get(email) ?? { at: [], lockedUntil: 0 };
			if (entry.lockedUntil > now) return false;
			const at = [...recent(entry, now), now];
			attempts.set(email, {
				at,
				lockedUntil: at.length >= limit ? now + windowMs : 0,
			});
			return true;
		},
		succeeded: (email) => {
			attempts.delete(email);
		},
	};
};
