import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stopGroup } from "./process-group.ts";

interface ChildRecord {
	pid: number;
	command: string;
	startedAt: string;
	notedAt: number;
}

const childRecordLifetimeMs = 24 * 60 * 60 * 1000;

export function userDataDir() {
	if (process.platform === "darwin") {
		return join(homedir(), "Library", "Application Support", "Pupa");
	}
	if (process.platform === "win32") {
		const base = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
		return join(base, "Pupa");
	}
	return join(
		process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
		"pupa",
	);
}

function manifestDir(dir?: string) {
	return dir ?? userDataDir();
}

function childrenPath(dir?: string) {
	return join(manifestDir(dir), "machine-children.json");
}

function isRecord(item: unknown): item is ChildRecord {
	return (
		item !== null &&
		typeof item === "object" &&
		typeof (item as { pid?: unknown }).pid === "number" &&
		typeof (item as { command?: unknown }).command === "string" &&
		typeof (item as { startedAt?: unknown }).startedAt === "string" &&
		typeof (item as { notedAt?: unknown }).notedAt === "number"
	);
}

function readChildren(dir?: string): ChildRecord[] {
	try {
		const parsed = JSON.parse(
			readFileSync(childrenPath(dir), "utf8"),
		) as unknown;
		return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
	} catch {
		return [];
	}
}

function writeChildren(children: ChildRecord[], dir = userDataDir()) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const temp = join(dir, `.machine-children.${process.pid}.tmp`);
	writeFileSync(temp, `${JSON.stringify(children)}\n`, { mode: 0o600 });
	renameSync(temp, childrenPath(dir));
	chmodSync(childrenPath(dir), 0o600);
}

interface ProcessIdentity {
	ppid: number;
	startedAt: string;
	command: string;
}

function identityOf(pid: number): ProcessIdentity | undefined {
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const commandEnd = stat.lastIndexOf(")");
			const fields = stat.slice(commandEnd + 2).split(" ");
			const ppid = Number(fields[1]);
			const startedAt = fields[19];
			if (!Number.isFinite(ppid) || startedAt === undefined) return undefined;
			const command = readFileSync(`/proc/${pid}/cmdline`)
				.toString("utf8")
				.replaceAll("\0", " ")
				.trim();
			return { ppid, startedAt, command };
		} catch {
			return undefined;
		}
	}
	const listed = spawnSync(
		"ps",
		["-o", "ppid=,lstart=,command=", "-p", String(pid)],
		{ encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
	);
	if (listed.status !== 0) return undefined;
	const line = listed.stdout.trim();
	const match = /^(\d+)\s+(.+?\d{4})\s+(.*)$/.exec(line);
	if (match === null) return undefined;
	const ppid = Number(match[1]);
	const startedAt = match[2];
	const command = match[3];
	if (
		!Number.isFinite(ppid) ||
		startedAt === undefined ||
		command === undefined
	) {
		return undefined;
	}
	return { ppid, startedAt: startedAt.trim(), command };
}

export function rememberChild(pid: number, command: string, dir?: string) {
	try {
		const live = identityOf(pid);
		const children = readChildren(dir).filter((child) => child.pid !== pid);
		children.push({
			pid,
			command,
			startedAt: live?.startedAt ?? "",
			notedAt: Date.now(),
		});
		writeChildren(children, manifestDir(dir));
	} catch {
		// The manifest is optional. The caller already watches the child.
	}
}

export function forgetChild(pid: number, dir?: string) {
	try {
		writeChildren(
			readChildren(dir).filter((child) => child.pid !== pid),
			manifestDir(dir),
		);
	} catch {
		// Closing a child must not fail because the manifest cannot be updated.
	}
}

function sameChild(record: ChildRecord, live: ProcessIdentity) {
	return (
		live.startedAt === record.startedAt &&
		(live.command.includes(record.command) ||
			record.command.includes(live.command))
	);
}

// A crashed machine leaves detached children. The next start stops only a
// process that is still the one we spawned: same pid, start time, and command,
// and already reparented. A recycled pid or a child of a live machine is kept.
// Resolves when they have ended, so that no new agent works beside an old one.
export async function stopRememberedChildren(dir?: string): Promise<void> {
	const left: ChildRecord[] = [];
	const orphans: ChildRecord[] = [];
	const now = Date.now();
	for (const child of readChildren(dir)) {
		const live = identityOf(child.pid);
		const expired = now - child.notedAt > childRecordLifetimeMs;
		if (live === undefined) continue;
		if (!sameChild(child, live)) {
			if (!expired) left.push(child);
			continue;
		}
		(live.ppid === 1 ? orphans : left).push(child);
	}
	await Promise.all(
		orphans.map(async (child) => {
			if (!(await stopGroup(child.pid))) left.push(child);
		}),
	);
	try {
		writeChildren(left, manifestDir(dir));
	} catch {
		// Stopping the orphans already happened. A later start can try again.
	}
}
