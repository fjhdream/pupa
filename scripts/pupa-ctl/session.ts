import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "../..");
export const entryFile = join(repoRoot, "scripts/pupa-ctl.ts");
export const sessionsDir = join(repoRoot, ".verify", "ctl");

export const SessionName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

export const sessionDir = (name: string) => join(sessionsDir, name);
export const sessionFile = (name: string) =>
	join(sessionDir(name), "session.json");
export const lockFile = (name: string) => join(sessionDir(name), "daemon.lock");
export const daemonLog = (name: string) => join(sessionDir(name), "daemon.log");

export const administrator = {
	email: "operator@example.com",
	displayName: "Operator",
};
export const defaultPassword = "pupa-ctl-password";

export type Role = "daemon" | "server" | "vite";
export const processTitle = (name: string, role: Role) =>
	`pupa-ctl:${name}:${role}`;

const carriesTitle = (command: string, title: string) =>
	command.trim() === title ||
	new RegExp(`(^|\\s)--title=${title}(\\s|$)`).test(command);

export const commandOf = (pid: number) => {
	const found = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
	});
	return found.status === 0 ? found.stdout : "";
};

export const isSessionProcess = (pid: number, name: string, role: Role) =>
	carriesTitle(commandOf(pid), processTitle(name, role));

export const sessionProcesses = (
	name: string,
	roles: readonly Role[],
): number[] =>
	spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
		.stdout.split("\n")
		.flatMap((line) => {
			const [, pid, command = ""] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
			return pid !== undefined &&
				roles.some((role) => carriesTitle(command, processTitle(name, role)))
				? [Number(pid)]
				: [];
		});

const signalAll = (pids: readonly number[], signal: NodeJS.Signals) => {
	for (const pid of pids) {
		try {
			process.kill(pid, signal);
		} catch {}
	}
};

export const endSessionProcesses = async (
	name: string,
	roles: readonly Role[],
) => {
	const found = sessionProcesses(name, roles);
	signalAll(found, "SIGTERM");
	for (
		let attempt = 0;
		attempt < 30 && sessionProcesses(name, roles).length > 0;
		attempt += 1
	) {
		await delay(100);
	}
	signalAll(sessionProcesses(name, roles), "SIGKILL");
	return found.length;
};

export const isLinked = (path: string) =>
	lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

const isSafePostgresDir = (dir: string | undefined): dir is string => {
	if (dir === undefined) return false;
	const prefix = join(tmpdir(), "pupa-postgres-");
	if (!dir.startsWith(prefix)) return false;
	const normalized = resolve(dir);
	const normalizedPrefix = join(resolve(tmpdir()), "pupa-postgres-");
	return (
		normalized.startsWith(normalizedPrefix) &&
		normalized.length > normalizedPrefix.length &&
		dirname(normalized) === resolve(tmpdir()) &&
		!isLinked(normalized)
	);
};

const readPostmasterPid = (dir: string): number | undefined => {
	try {
		const firstLine = readFileSync(join(dir, "postmaster.pid"), "utf8")
			.split("\n", 1)[0]
			?.trim();
		if (firstLine === undefined || !/^\d+$/.test(firstLine)) return undefined;
		const parsed = Number(firstLine);
		return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
	} catch {
		return undefined;
	}
};

const isOwnedPostgres = (
	pid: number,
	dir: string | undefined,
	safeDir: string | null,
) => {
	const command = commandOf(pid).trim();
	if (!/(^|\/)postgres(\s|$)/.test(command)) return false;
	if (safeDir !== null) {
		return (
			command.includes(safeDir) || (dir !== undefined && command.includes(dir))
		);
	}
	if (dir !== undefined) return false;
	return command.includes("pupa-postgres-");
};

export const stopPostgresProcess = async (
	pid: number | undefined,
	dir: string | undefined,
): Promise<boolean> => {
	const safeDir = isSafePostgresDir(dir) ? resolve(dir) : null;
	const targetPid =
		pid ?? (safeDir !== null ? readPostmasterPid(safeDir) : undefined);
	let stopped = false;
	if (
		targetPid !== undefined &&
		Number.isInteger(targetPid) &&
		targetPid > 0 &&
		isOwnedPostgres(targetPid, dir, safeDir)
	) {
		const waitGone = async (attempts: number) => {
			for (let attempt = 0; attempt < attempts; attempt += 1) {
				if (!isOwnedPostgres(targetPid, dir, safeDir)) return true;
				await delay(100);
			}
			return !isOwnedPostgres(targetPid, dir, safeDir);
		};
		signalAll([targetPid], "SIGINT");
		if (!(await waitGone(30)) && isOwnedPostgres(targetPid, dir, safeDir)) {
			signalAll([targetPid], "SIGTERM");
			if (!(await waitGone(15)) && isOwnedPostgres(targetPid, dir, safeDir)) {
				signalAll([targetPid], "SIGKILL");
				await waitGone(5);
			}
		}
		stopped = true;
	}
	let removed = false;
	if (safeDir !== null && existsSync(safeDir) && !isLinked(safeDir)) {
		rmSync(safeDir, { recursive: true, force: true });
		removed = true;
	}
	return stopped || removed;
};

export const SessionRecord = z.object({
	name: SessionName,
	pid: z.number().int().positive(),
	port: z.number().int().positive(),
	token: z.string().min(16),
	codeHash: z.string().min(1),
	startedAt: z.string().min(1),
	postgresPid: z.number().int().positive().optional(),
	postgresDir: z.string().min(1).optional(),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

export const Target = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("managed"),
		agent: z.enum(["scripted", "live"]),
		web: z.enum(["dev", "prod"]).default("dev"),
	}),
	z.object({ kind: z.literal("attached"), url: z.string().min(1) }),
	z.object({ kind: z.literal("cdp"), cdpUrl: z.string().min(1) }),
]);
export type Target = z.infer<typeof Target>;

export const Status = z.object({
	name: z.string(),
	target: Target,
	appUrl: z.string(),
	apiUrl: z.string().nullable(),
	headed: z.boolean(),
	codeHash: z.string(),
	pids: z.object({
		daemon: z.number(),
		server: z.number().nullable(),
		vite: z.number().nullable(),
		postgres: z.number().nullable(),
	}),
	browserConnected: z.boolean(),
	pageUrl: z.string(),
	pageResponsive: z.boolean(),
});
export type Status = z.infer<typeof Status>;

export const Call = z.object({
	command: z.string().min(1),
	args: z.array(z.string()),
	flags: z.record(z.string(), z.union([z.string(), z.boolean()])),
});
export type Call = z.infer<typeof Call>;

export const Frame = z.union([
	z.object({ out: z.string() }),
	z.object({ exit: z.number().int() }),
]);
export type Frame = z.infer<typeof Frame>;

export const tokenHeader = "x-pupa-ctl-token";

export const codeHash = () => {
	const hash = createHash("sha256").update(readFileSync(entryFile));
	for (const name of readdirSync(here).sort()) {
		if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
			hash.update(name).update(readFileSync(join(here, name)));
		}
	}
	return hash.digest("hex").slice(0, 12);
};
