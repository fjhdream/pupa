import {
	createHash,
	randomBytes,
	type ScryptOptions,
	scrypt,
	timingSafeEqual,
} from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { MachineToken } from "../../../../packages/contract/src/machine-api.ts";
import { InviteToken } from "../../../../packages/contract/src/web-api.ts";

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

const hashPassword = async (password: string): Promise<string> => {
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

const verifyPassword = async (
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

// Signs the one person of a local server in. A new key is made at each
// start, and the server hands it only to the program that started it.
export const EntryKey = z
	.string()
	.regex(/^pek_[A-Za-z0-9_-]{43}$/)
	.brand<"EntryKey">();
export type EntryKey = z.infer<typeof EntryKey>;

export const newToken = {
	session: () => SessionToken.parse(secret("pss")),
	invite: () => InviteToken.parse(secret("inv")),
	machine: () => MachineToken.parse(secret("pmt")),
	entry: () => EntryKey.parse(secret("pek")),
};

export const hashToken = (token: SessionToken | InviteToken | MachineToken) =>
	createHash("sha256").update(token).digest("hex");

export class BusyError extends Error {
	override name = "BusyError";
}

export type Passwords = {
	hash(password: string): Promise<string>;
	verify(password: string, stored: string): Promise<boolean>;
};

export const createPasswords = ({
	concurrency,
	queue,
}: {
	concurrency: number;
	queue: number;
}): Passwords => {
	let running = 0;
	const waiting: Array<() => void> = [];
	const acquire = async () => {
		if (running < concurrency) {
			running += 1;
			return;
		}
		if (waiting.length >= queue) throw new BusyError();
		await new Promise<void>((resolve) => waiting.push(resolve));
	};
	const release = () => {
		const next = waiting.shift();
		if (next === undefined) running -= 1;
		else next();
	};
	const limited = async <T>(work: () => Promise<T>) => {
		await acquire();
		try {
			return await work();
		} finally {
			release();
		}
	};
	return {
		hash: (password) => limited(() => hashPassword(password)),
		verify: (password, stored) =>
			limited(() => verifyPassword(password, stored)),
	};
};

export type Throttle = {
	attempt(key: string, check: () => Promise<boolean>): Promise<boolean>;
	size(): number;
};

type Attempts = { failures: number[]; waiting: number; tail: Promise<unknown> };

export const createThrottle = ({
	freeFailures = 5,
	windowMs = 10 * 60_000,
	firstDelayMs,
	maxDelayMs,
	maxWaiting = 16,
	maxKeys = 10_000,
}: {
	freeFailures?: number;
	windowMs?: number;
	firstDelayMs: number;
	maxDelayMs: number;
	maxWaiting?: number;
	maxKeys?: number;
}): Throttle => {
	const entries = new Map<string, Attempts>();
	const recent = (entry: Attempts) => {
		const now = Date.now();
		return entry.failures.filter((at) => now - at < windowMs);
	};
	const makeRoom = () => {
		for (const [key, entry] of entries) {
			if (entry.waiting === 0 && recent(entry).length === 0) {
				entries.delete(key);
			}
		}
		for (const [key, entry] of entries) {
			if (entries.size < maxKeys) return;
			if (entry.waiting === 0) entries.delete(key);
		}
	};
	const entryFor = (key: string): Attempts | undefined => {
		const existing = entries.get(key);
		if (existing !== undefined) return existing;
		if (entries.size >= maxKeys) makeRoom();
		if (entries.size >= maxKeys) return undefined;
		const created: Attempts = {
			failures: [],
			waiting: 0,
			tail: Promise.resolve(),
		};
		entries.set(key, created);
		return created;
	};
	const delayFor = (failures: number) =>
		failures < freeFailures
			? 0
			: Math.min(firstDelayMs * 2 ** (failures - freeFailures), maxDelayMs);

	return {
		attempt: (key, check) => {
			const entry = entryFor(key);
			if (entry === undefined || entry.waiting >= maxWaiting) {
				return Promise.reject(new BusyError());
			}
			entry.waiting += 1;
			const turn = entry.tail
				.then(async () => {
					const delay = delayFor(recent(entry).length);
					if (delay > 0) await sleep(delay);
					const passed = await check();
					entry.failures = passed ? [] : [...recent(entry), Date.now()];
					return passed;
				})
				.finally(() => {
					entry.waiting -= 1;
				});
			entry.tail = turn.catch(() => undefined);
			return turn;
		},
		size: () => entries.size,
	};
};

const setupAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const newSetupCode = () =>
	Array.from(randomBytes(12), (byte) => setupAlphabet.charAt(byte % 32))
		.join("")
		.replace(/(.{4})(?=.)/g, "$1-");

const digest = (text: string) => createHash("sha256").update(text).digest();

const typedCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, "");

export const isSetupCode = (given: string, code: string) =>
	timingSafeEqual(digest(typedCode(given)), digest(typedCode(code)));

export const isEntryKey = (given: string, key: EntryKey) =>
	timingSafeEqual(digest(given), digest(key));
