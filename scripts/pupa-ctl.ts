#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { versionHeaders } from "../packages/contract/src/version.ts";
import {
	booleanFlags,
	type CommandName,
	catalog,
	check,
	type Flags,
	help,
	helpTopic,
	isCommand,
	stringFlags,
} from "./pupa-ctl/catalog.ts";
import {
	type Call,
	codeHash,
	commandOf,
	daemonLog,
	endSessionProcesses,
	Frame,
	isLinked,
	isSessionProcess,
	lockFile,
	processTitle,
	repoRoot,
	SessionName,
	SessionRecord,
	Status,
	sessionDir,
	sessionFile,
	sessionProcesses,
	tokenHeader,
} from "./pupa-ctl/session.ts";

class Refusal extends Error {}

type Creation = { live: boolean; url: string | undefined; headed: boolean };

const say = (line: string) => process.stdout.write(`${line}\n`);
const note = (line: string) => process.stderr.write(`${line}\n`);

const readRecord = (name: string): SessionRecord | null => {
	try {
		const parsed = SessionRecord.safeParse(
			JSON.parse(readFileSync(sessionFile(name), "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
};

const isDaemon = (pid: number, name: string) =>
	isSessionProcess(pid, name, "daemon");

const isAlive = (pid: number | null) => pid !== null && commandOf(pid) !== "";

const ask = (record: SessionRecord, path: string) =>
	fetch(`http://127.0.0.1:${record.port}${path}`, {
		headers: { [tokenHeader]: record.token },
		signal: AbortSignal.timeout(4000),
	});

const answers = (url: string) =>
	fetch(url, {
		headers: versionHeaders("web"),
		signal: AbortSignal.timeout(3000),
	}).then(
		(response) => response.ok,
		() => false,
	);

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

const spawnDaemon = (name: string, creation: Creation) => {
	const log = openSync(daemonLog(name), "a");
	const child = spawn(
		process.execPath,
		[
			`--title=${processTitle(name, "daemon")}`,
			"scripts/pupa-ctl.ts",
			"__daemon",
			`--session=${name}`,
			...(creation.live ? ["--live"] : []),
			...(creation.url === undefined ? [] : [`--url=${creation.url}`]),
			...(creation.headed ? ["--headed"] : []),
		],
		{ cwd: repoRoot, detached: true, stdio: ["ignore", log, log] },
	);
	const outcome: { exited: boolean; failed: boolean } = {
		exited: false,
		failed: false,
	};
	child.once("exit", (code) => {
		outcome.exited = true;
		outcome.failed = code !== 0;
	});
	child.unref();
	return outcome;
};

const start = async (name: string, creation: Creation) => {
	mkdirSync(sessionDir(name), { recursive: true });
	note(`starting session ${name}…`);
	const deadline = Date.now() + 120_000;
	let daemon = spawnDaemon(name, creation);
	while (Date.now() < deadline && !daemon.failed) {
		const record = readRecord(name);
		if (record !== null && (await readStatus(record)) !== null) return record;
		await delay(250);
		if (daemon.exited && !daemon.failed) daemon = spawnDaemon(name, creation);
	}
	throw new Refusal(`Session ${name} did not start.\n${logTail(name)}`);
};

const describeTarget = (status: Status) =>
	status.target.kind === "managed"
		? `a managed dev server with a ${status.target.agent} agent`
		: `the app at ${status.target.url}`;

const fits = ({ target, headed }: Status, creation: Creation) =>
	(creation.url === undefined ||
		(target.kind === "attached" && target.url === creation.url)) &&
	(!creation.live || (target.kind === "managed" && target.agent === "live")) &&
	(!creation.headed || headed);

const ensure = async (name: string, creation: Creation) => {
	const existing = readRecord(name);
	const answering = existing === null ? null : await readStatus(existing);
	const record =
		existing !== null && answering !== null
			? existing
			: await start(name, creation);
	const status = answering ?? (await readStatus(record));
	if (status === null) {
		throw new Refusal(
			`Session ${name} stopped answering. Run \`pupa-ctl cleanup\`.`,
		);
	}
	if (!fits(status, creation)) {
		throw new Refusal(
			`Session ${name} already runs ${describeTarget(status)}${status.headed ? ", headed" : ""}. Run \`pupa-ctl cleanup\` first, or name another session with --session.`,
		);
	}
	if (record.codeHash !== codeHash()) {
		note(
			"note: this session runs older pupa-ctl code. Run `pupa-ctl cleanup` to reload it.",
		);
	}
	return record;
};

const call = (record: SessionRecord, body: Call) =>
	new Promise<number>((done) => {
		let exit: number | null = null;
		let settled = false;
		const settle = () => {
			if (settled) return;
			settled = true;
			if (exit === null) note("The session ended while this command ran.");
			done(exit ?? 1);
		};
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
				response.setEncoding("utf8").on("data", (chunk: string) => {
					const lines = `${rest}${chunk}`.split("\n");
					rest = lines.pop() ?? "";
					for (const line of lines.filter((text) => text !== "")) {
						const frame = Frame.parse(JSON.parse(line));
						if ("out" in frame) say(frame.out);
						else exit = frame.exit;
					}
				});
				response.on("end", settle);
				response.on("error", settle);
				response.on("close", settle);
			},
		);
		outgoing.on("error", settle);
		outgoing.end(JSON.stringify(body));
	});

const sayChecks = (
	json: boolean,
	checks: { name: string; ok: boolean; detail: string }[],
) => {
	const ok = checks.every((check) => check.ok);
	if (json) say(JSON.stringify({ ok, checks }, null, 2));
	else {
		for (const check of checks) {
			say(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
		}
	}
	return ok ? 0 : 1;
};

const doctor = async (name: string, json: boolean) => {
	const record = readRecord(name);
	if (record === null) {
		const left = sessionProcesses(name, ["daemon", "server", "vite"]).length;
		if (left === 0) {
			const detail = `No session named ${name} is running. Any command starts one.`;
			if (json) return sayChecks(true, [{ name: "session", ok: true, detail }]);
			say(detail);
			return 0;
		}
		const detail = `${left} processes of session ${name} are left with no session record. Run \`pupa-ctl cleanup\`.`;
		if (json) return sayChecks(true, [{ name: "session", ok: false, detail }]);
		say(`FAIL session: ${detail}`);
		return 1;
	}
	const status = await readStatus(record);
	const appAnswers =
		status !== null && (await answers(`${status.appUrl}/api/session`));
	const serverAnswers =
		status !== null &&
		status.apiUrl !== null &&
		isAlive(status.pids.server) &&
		(await answers(`${status.apiUrl}/api/session`));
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
					: `the page at ${status.pageUrl} does not respond. Run \`pupa-ctl cleanup\`.`,
		],
		[
			"app",
			appAnswers,
			status === null
				? "unknown"
				: `${status.appUrl} ${appAnswers ? "answers" : "does not answer"}, ${describeTarget(status)}`,
		],
		...(status?.target.kind === "managed"
			? ([
					[
						"server",
						serverAnswers,
						serverAnswers
							? `pid ${status.pids.server} answers at ${status.apiUrl}`
							: `${isAlive(status.pids.server) ? `the managed server at ${status.apiUrl} does not answer` : `the managed server process ${status.pids.server} is gone`}. Run \`pupa-ctl watch --restart --for 1\`.`,
					],
					["vite", isAlive(status.pids.vite), `pid ${status.pids.vite}`],
				] satisfies [string, boolean, string][])
			: []),
	];
	return sayChecks(
		json,
		checks.map(([label, passed, detail]) => ({
			name: label,
			ok: passed,
			detail,
		})),
	);
};

const cleanupPlan = (name: string) => {
	const record = readRecord(name);
	const pid = record?.pid ?? lockHolder(name);
	const present = (path: string) =>
		existsSync(path) ? relative(repoRoot, path) : null;
	return {
		command: "cleanup",
		session: name,
		dryRun: true,
		changed: false,
		daemonAnswers: pid !== null && isDaemon(pid, name),
		wouldStopPids: sessionProcesses(name, ["daemon", "server", "vite"]),
		wouldDelete: [
			present(join(sessionDir(name), "data")),
			present(sessionFile(name)),
			present(lockFile(name)),
		].filter((path) => path !== null),
		wouldKeep: present(join(sessionDir(name), "artifacts")),
	};
};

const dryRunPlan = (
	command: CommandName,
	args: readonly string[],
	name: string,
) =>
	command === "cleanup"
		? cleanupPlan(name)
		: {
				command,
				session: name,
				dryRun: true,
				changed: false,
				would: catalog[command].summary,
				arguments: command === "change-password" ? ["<redacted>"] : [...args],
				note: "Nothing was opened and nothing was changed.",
			};

const lockHolder = (name: string) => {
	try {
		const pid = Number(readFileSync(lockFile(name), "utf8"));
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
};

const cleanup = async (name: string) => {
	const record = readRecord(name);
	const pid = record?.pid ?? lockHolder(name);
	const daemonUp = pid !== null && isDaemon(pid, name);
	if (daemonUp) {
		if (record !== null) await ask(record, "/shutdown").catch(() => undefined);
		for (let attempt = 0; attempt < 100 && isDaemon(pid, name); attempt += 1) {
			await delay(100);
		}
	}
	const left = await endSessionProcesses(name, ["daemon", "server", "vite"]);
	if (daemonUp) say(`stopped   session ${name}`);
	else if (left > 0)
		say(`stopped   ${left} leftover processes of session ${name}`);
	else say(`No session named ${name} is running.`);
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

const appOrigin = (given: string) => {
	const parsed = URL.canParse(given) ? new URL(given) : null;
	if (parsed === null || !/^https?:$/.test(parsed.protocol)) {
		throw new Refusal(
			"--url takes an http or https address, such as http://127.0.0.1:8787.",
		);
	}
	return parsed.origin;
};

const readArguments = () => {
	try {
		return parseArgs({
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
	} catch (error) {
		throw new Refusal(
			`${error instanceof Error ? error.message : String(error)}\nRun \`pupa-ctl help\` for each command's flags.`,
		);
	}
};

const main = async () => {
	const { values, positionals } = readArguments();
	const [command, ...args] = positionals;
	if (values.help === true || command === undefined || command === "help") {
		if (command === "help" && args.length > 1) {
			throw new Refusal(
				"`help` takes one command or one group.\nRun `pupa-ctl help`.",
			);
		}
		const topic =
			command === "help" ? args[0] : values.help === true ? command : undefined;
		if (topic === undefined) {
			say(help());
			return;
		}
		const text = helpTopic(topic);
		if (text === null) {
			throw new Refusal(`${topic} is not a command or a group.\n\n${help()}`);
		}
		say(text);
		return;
	}
	const named = SessionName.safeParse(
		values.session ?? process.env.PUPA_CTL_SESSION ?? "default",
	);
	if (!named.success) {
		throw new Refusal(
			"A session name is lowercase letters, digits, and dashes.",
		);
	}
	const name = named.data;
	if (isLinked(sessionDir(name))) {
		throw new Refusal(
			`${relative(repoRoot, sessionDir(name))} is a symbolic link. Remove it first.`,
		);
	}
	const creation: Creation = {
		live: values.live === true,
		url: typeof values.url === "string" ? appOrigin(values.url) : undefined,
		headed: values.headed === true,
	};
	if (command === "__daemon") {
		const { runDaemon } = await import("./pupa-ctl/daemon.ts");
		return runDaemon({ name, ...creation });
	}
	if (!isCommand(command)) {
		throw new Refusal(
			`${command} is not a command.\nRun \`pupa-ctl help\`.\n\n${help()}`,
		);
	}
	const flags: Flags = Object.fromEntries(
		[...stringFlags, ...booleanFlags].flatMap((flag) => {
			const value = values[flag];
			return value === undefined ? [] : [[flag, value]];
		}),
	);
	const problem = check(command, args, flags);
	if (problem !== null) throw new Refusal(problem);
	if (values["dry-run"] === true) {
		say(JSON.stringify(dryRunPlan(command, args, name), null, 2));
		return;
	}
	if (command === "doctor") {
		process.exitCode = await doctor(name, values.json === true);
		return;
	}
	if (command === "cleanup") {
		process.exitCode = await cleanup(name);
		return;
	}
	const record = await ensure(name, creation);
	process.exitCode = await call(record, { command, args, flags });
};

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EPIPE") process.exit(0);
	throw error;
});

main().catch((error: unknown) => {
	if (!(error instanceof Refusal)) throw error;
	note(error.message);
	process.exitCode = 1;
});
