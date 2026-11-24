#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
	booleanFlags,
	check,
	type Flags,
	help,
	isCommand,
	stringFlags,
} from "./pupa-ctl/catalog.ts";
import {
	type Call,
	codeHash,
	daemonLog,
	daemonMarker,
	Frame,
	lockFile,
	repoRoot,
	SessionName,
	SessionRecord,
	Status,
	sessionDir,
	sessionFile,
	tokenHeader,
} from "./pupa-ctl/session.ts";

class Refusal extends Error {}

type Creation = { live: boolean; url: string | undefined; headed: boolean };

const say = (line: string) => process.stdout.write(`${line}\n`);
const note = (line: string) => process.stderr.write(`${line}\n`);

const readRecord = (name: string): SessionRecord | null => {
	if (!existsSync(sessionFile(name))) return null;
	const parsed = SessionRecord.safeParse(
		JSON.parse(readFileSync(sessionFile(name), "utf8")),
	);
	return parsed.success ? parsed.data : null;
};

const commandOf = (pid: number) => {
	const found = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
	});
	return found.status === 0 ? found.stdout : "";
};

const isDaemon = (pid: number, name: string) =>
	commandOf(pid).includes(daemonMarker(name));

const isAlive = (pid: number | null) => pid !== null && commandOf(pid) !== "";

const ask = (record: SessionRecord, path: string) =>
	fetch(`http://127.0.0.1:${record.port}${path}`, {
		headers: { [tokenHeader]: record.token },
		signal: AbortSignal.timeout(4000),
	});

const readStatus = async (record: SessionRecord): Promise<Status | null> => {
	try {
		const parsed = Status.safeParse(
			await (await ask(record, "/status")).json(),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
};

const logTail = (name: string) =>
	existsSync(daemonLog(name))
		? readFileSync(daemonLog(name), "utf8")
				.trim()
				.split("\n")
				.slice(-15)
				.join("\n")
		: "";

const start = async (name: string, creation: Creation) => {
	mkdirSync(sessionDir(name), { recursive: true });
	const log = openSync(daemonLog(name), "a");
	const child = spawn(
		process.execPath,
		[
			"scripts/pupa-ctl.ts",
			"__daemon",
			`--session=${name}`,
			...(creation.live ? ["--live"] : []),
			...(creation.url === undefined ? [] : [`--url=${creation.url}`]),
			...(creation.headed ? ["--headed"] : []),
		],
		{ cwd: repoRoot, detached: true, stdio: ["ignore", log, log] },
	);
	let failed = false;
	child.once("exit", (code) => {
		failed = code !== 0;
	});
	child.unref();
	note(`starting session ${name}…`);
	for (let attempt = 0; attempt < 480 && !failed; attempt += 1) {
		const record = readRecord(name);
		if (record !== null && (await readStatus(record)) !== null) return record;
		await delay(250);
	}
	throw new Refusal(`Session ${name} did not start.\n${logTail(name)}`);
};

const describeTarget = (status: Status) =>
	status.target.kind === "managed"
		? `a managed dev server with a ${status.target.agent} agent`
		: `the app at ${status.target.url}`;

const ensure = async (name: string, creation: Creation) => {
	const existing = readRecord(name);
	const status = existing === null ? null : await readStatus(existing);
	if (existing === null || status === null) return start(name, creation);
	const { target } = status;
	const wanted =
		(creation.url === undefined ||
			(target.kind === "attached" &&
				target.url === creation.url.replace(/\/$/, ""))) &&
		(!creation.live ||
			(target.kind === "managed" && target.agent === "live")) &&
		(!creation.headed || status.headed);
	if (!wanted) {
		throw new Refusal(
			`Session ${name} already runs ${describeTarget(status)}${status.headed ? ", headed" : ""}. Run \`pupa-ctl cleanup\` first, or name another session with --session.`,
		);
	}
	if (existing.codeHash !== codeHash()) {
		note(
			"note: this session runs older pupa-ctl code. Run `pupa-ctl cleanup` to reload it.",
		);
	}
	return existing;
};

const call = (record: SessionRecord, body: Call) =>
	new Promise<number>((done, fail) => {
		const outgoing = request(
			{
				host: "127.0.0.1",
				port: record.port,
				method: "POST",
				path: "/",
				headers: { [tokenHeader]: record.token },
			},
			(response) => {
				let rest = "";
				let exit = 1;
				response.setEncoding("utf8").on("data", (chunk: string) => {
					const lines = `${rest}${chunk}`.split("\n");
					rest = lines.pop() ?? "";
					for (const line of lines.filter((text) => text !== "")) {
						const frame = Frame.parse(JSON.parse(line));
						if ("out" in frame) say(frame.out);
						else exit = frame.exit;
					}
				});
				response.on("end", () => done(exit));
				response.on("error", fail);
			},
		);
		outgoing.on("error", fail);
		outgoing.end(JSON.stringify(body));
	});

const doctor = async (name: string) => {
	const record = readRecord(name);
	if (record === null) {
		say(`No session named ${name} is running. Any command starts one.`);
		return 0;
	}
	const status = await readStatus(record);
	const appAnswers =
		status !== null &&
		(await fetch(`${status.appUrl}/api/deliveries`, {
			signal: AbortSignal.timeout(3000),
		}).then(
			(response) => response.ok,
			() => false,
		));
	const managed = status?.target.kind === "managed";
	const checks: [name: string, ok: boolean, detail: string][] = [
		[
			"daemon",
			isDaemon(record.pid, name) && status !== null,
			status === null
				? `pid ${record.pid} does not answer. Run \`pupa-ctl cleanup\`.`
				: `pid ${record.pid} answers`,
		],
		[
			"code",
			record.codeHash === codeHash(),
			record.codeHash === codeHash()
				? "the session runs the pupa-ctl code on disk"
				: "pupa-ctl changed since the session started. Run `pupa-ctl cleanup`.",
		],
		[
			"browser",
			status?.browserConnected === true && status.pageResponsive,
			status === null
				? "unknown"
				: status.pageResponsive
					? `page at ${status.pageUrl}`
					: `the page at ${status.pageUrl} does not respond`,
		],
		[
			"app",
			appAnswers,
			status === null
				? "unknown"
				: `${status.appUrl} ${appAnswers ? "answers" : "does not answer"}, ${describeTarget(status)}`,
		],
		...(managed
			? ([
					["server", isAlive(status.pids.server), `pid ${status.pids.server}`],
					["vite", isAlive(status.pids.vite), `pid ${status.pids.vite}`],
				] satisfies [string, boolean, string][])
			: []),
	];
	for (const [label, ok, detail] of checks) {
		say(`${ok ? "ok  " : "FAIL"} ${label}: ${detail}`);
	}
	return checks.every(([, ok]) => ok) ? 0 : 1;
};

const untilGone = async (pid: number, name: string, attempts: number) => {
	for (
		let attempt = 0;
		attempt < attempts && isDaemon(pid, name);
		attempt += 1
	) {
		await delay(100);
	}
	return !isDaemon(pid, name);
};

const lockHolder = (name: string) =>
	existsSync(lockFile(name))
		? Number(readFileSync(lockFile(name), "utf8"))
		: null;

const cleanup = async (name: string) => {
	const record = readRecord(name);
	const pid = record?.pid ?? lockHolder(name);
	if (pid !== null && isDaemon(pid, name)) {
		if (record !== null) await ask(record, "/shutdown").catch(() => undefined);
		if (!(await untilGone(pid, name, 100))) {
			process.kill(-pid, "SIGTERM");
			if (!(await untilGone(pid, name, 50))) process.kill(-pid, "SIGKILL");
		}
		say(`stopped   session ${name}`);
	} else {
		say(`No session named ${name} is running.`);
	}
	for (const scratch of [
		join(sessionDir(name), "data"),
		sessionFile(name),
		lockFile(name),
	]) {
		rmSync(scratch, { recursive: true, force: true });
	}
	const artifacts = join(sessionDir(name), "artifacts");
	if (existsSync(artifacts)) say(`artifacts ${relative(repoRoot, artifacts)}`);
	return 0;
};

const main = async () => {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			...Object.fromEntries(
				stringFlags.map((name) => [name, { type: "string" as const }]),
			),
			...Object.fromEntries(
				booleanFlags.map((name) => [name, { type: "boolean" as const }]),
			),
		},
	});
	const [command, ...args] = positionals;
	const named = SessionName.safeParse(
		values.session ?? process.env.PUPA_CTL_SESSION ?? "default",
	);
	if (!named.success) {
		throw new Refusal(
			"A session name is lowercase letters, digits, and dashes.",
		);
	}
	const creation: Creation = {
		live: values.live === true,
		url: typeof values.url === "string" ? values.url : undefined,
		headed: values.headed === true,
	};
	if (command === "__daemon") {
		const { runDaemon } = await import("./pupa-ctl/daemon.ts");
		return runDaemon({ name: named.data, ...creation });
	}
	if (command === undefined || command === "help") {
		say(help());
		return;
	}
	if (!isCommand(command)) {
		throw new Refusal(`${command} is not a command.\n\n${help()}`);
	}
	const flags: Flags = Object.fromEntries(
		[...stringFlags, ...booleanFlags].flatMap((name) => {
			const value = values[name];
			return value === undefined ? [] : [[name, value]];
		}),
	);
	const problem = check(command, args, flags);
	if (problem !== null) throw new Refusal(problem);
	if (command === "doctor") {
		process.exitCode = await doctor(named.data);
		return;
	}
	if (command === "cleanup") {
		process.exitCode = await cleanup(named.data);
		return;
	}
	const record = await ensure(named.data, creation);
	process.exitCode = await call(record, { command, args, flags });
};

main().catch((error: unknown) => {
	if (!(error instanceof Refusal)) throw error;
	note(error.message);
	process.exitCode = 1;
});
