import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { TimelineEvent } from "../packages/contract/src/events.ts";
import type {
	DeliveryId,
	MemberId,
	WorkspaceId,
} from "../packages/contract/src/ids.ts";
import { versionHeaders } from "../packages/contract/src/version.ts";
import {
	type AddAgentRequest,
	AddAgentResponse,
	CreatedMachine,
	MachineList,
	PostMessageResponse,
	paths,
	SignedUp,
} from "../packages/contract/src/web-api.ts";
import { createLogger } from "../src/runtime/log.ts";
import { createClaudeCodeRunner } from "../src/runtime/runners/claude-code.ts";
import { serverWorkspaceRoot } from "../src/server/modules/workspaces/index.ts";
import { startServer } from "../src/server/start.ts";
import { DeliveryRecord } from "../src/server/store.ts";

const expected = "pupa smoke ok";
const deadline = AbortSignal.timeout(360_000);
const log = createLogger();

const print = (line: string) => process.stdout.write(`${line}\n`);

const handles = new Map<MemberId, string>();

const summarize = (event: TimelineEvent): string => {
	switch (event.kind) {
		case "member.joined":
			handles.set(event.member.id, event.member.handle);
			return `${event.member.kind} @${event.member.handle}`;
		case "message.posted":
			return `@${handles.get(event.message.authorId)}: ${JSON.stringify(event.message.body)}`;
		case "run.queued":
			return `${event.run.id} for @${handles.get(event.run.agentId)}`;
		case "run.started":
			return event.runId;
		case "run.waiting":
			return `${event.runId} waiting until ${event.deadline}`;
		case "run.recovering":
			return `${event.runId} recovering`;
		case "run.resumed":
			return `${event.runId} resumed after ${event.interruptedMs}ms`;
		case "run.progress":
			switch (event.step.kind) {
				case "note":
					return `note ${JSON.stringify(event.step.text)}`;
				case "tool":
					return `tool ${event.step.tool} ${JSON.stringify(event.step.summary)}`;
				case "tool-result":
					return `tool-result ${event.step.callId} ok=${event.step.ok}`;
				default: {
					const _exhaustive: never = event.step;
					return _exhaustive;
				}
			}
		case "run.finished":
			return `${event.runId} ${JSON.stringify(event.outcome)}`;
		case "recovery.failed":
			return `${event.machineName} ${event.cause} ${event.runIds.length}`;
		case "context.patched":
			return `${event.patches.length} field patch(es)`;
		case "artifact.published":
			return `${event.artifact.name} v${event.artifact.version} (${
				event.artifact.source.kind === "file"
					? `${event.artifact.source.bytes} B`
					: event.artifact.source.kind
			})`;
		case "artifact.accepted":
			return `${event.lineageKey} (${event.strategy})`;
		case "check.proposed":
			return `${event.checks.length} check(s) proposed`;
		case "check.decided":
			return `${event.checkId} agreed=${event.agreed}`;
		case "check.ran":
			return `${event.checkId} ${event.outcome.status}`;
		case "command.requested":
			return `${event.command.id} for ${event.runId}: ${JSON.stringify(event.command.command)}`;
		case "command.parked":
			return `${event.commandId} still open`;
		case "command.decided":
			return `${event.commandId} ${event.allowed ? "allowed" : "refused"} by ${event.by}`;
		case "command.claimed":
			return `${event.commandId} claimed by ${event.runId}`;
		case "workspace.updated":
			return `${event.workspaceId} sync=${event.syncMode}${event.remoteRevision === undefined ? "" : ` rev=${event.remoteRevision}`}`;
		case "delivery.review_requested":
			return `review requested by @${handles.get(event.requestedBy)}${event.summary === undefined ? "" : `: ${JSON.stringify(event.summary)}`}`;
		case "edition.finalized":
			return `edition #${event.edition.number} (${event.edition.artifactIds.length} artifact(s)) by @${handles.get(event.finalizedBy)}`;
		case "delivery.reopened":
			return `reopened from ${event.fromEditionId} by @${handles.get(event.reopenedBy)}${event.reason === undefined ? "" : `: ${JSON.stringify(event.reason)}`}`;
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
};

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) {
	throw new Error(
		"DATABASE_URL must be a postgres:// or postgresql:// URL. `docker compose up -d` starts a local database.",
	);
}

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), "pupa-smoke-"));
const machineDir = mkdtempSync(join(tmpdir(), "pupa-smoke-machine-"));
const machineWorkspacesDir = mkdtempSync(
	join(tmpdir(), "pupa-smoke-workspaces-"),
);
const server = await startServer({
	dataDir,
	databaseUrl,
	host: "127.0.0.1",
	publicUrl: undefined,
	port: 0,
	runners: {
		"claude-code": createClaudeCodeRunner({
			denyRead: [dataDir],
			allowRead: [],
			allowDomains: [],
			allowEnv: [],
		}),
	},
	log,
});
const base = server.url;
let cookie = "";

const call = async (
	method: "GET" | "POST",
	path: string,
	body?: unknown,
): Promise<unknown> => {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			...versionHeaders("web"),
			"content-type": "application/json",
			cookie,
		},
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: deadline,
	});
	if (!response.ok) {
		throw new Error(
			`${method} ${path} → ${response.status} ${await response.text()}`,
		);
	}
	const setCookie = response.headers.get("set-cookie");
	if (setCookie !== null) cookie = setCookie.split(";")[0] ?? "";
	return response.json();
};

const send = (path: string, body: unknown) => call("POST", path, body);

const readUntilFinished = async (deliveryId: DeliveryId) => {
	const response = await fetch(`${base}${paths.events(deliveryId)}`, {
		headers: { ...versionHeaders("web"), cookie },
		signal: deadline,
	});
	if (response.body === null) throw new Error("The event stream has no body.");
	const events: TimelineEvent[] = [];
	let buffer = "";
	for await (const chunk of response.body.pipeThrough(
		new TextDecoderStream(),
	)) {
		const frames = `${buffer}${chunk}`.split("\n\n");
		buffer = frames.pop() ?? "";
		for (const frame of frames) {
			const data = frame.split("\n").find((line) => line.startsWith("data: "));
			if (data === undefined) continue;
			const event = TimelineEvent.parse(JSON.parse(data.slice(6)));
			events.push(event);
			print(`#${event.seq} ${event.kind} ${summarize(event)}`);
			if (event.kind === "run.finished") return events;
		}
	}
	throw new Error("The event stream ended before the run finished.");
};

const check = (label: string, passed: boolean) => {
	print(`${passed ? "PASS" : "FAIL"} ${label}`);
	return passed;
};

const readText = (path: string) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

const runAgent = async ({
	title,
	handle,
	host,
	fileName,
	workingDir,
}: {
	title: string;
	handle: string;
	host: AddAgentRequest["host"];
	fileName: string;
	workingDir: (workspaceId: WorkspaceId) => string;
}) => {
	print(`--- ${title}`);
	const delivery = DeliveryRecord.parse(
		await send(paths.deliveries, {
			title,
			brief: "Prove that an agent can work in its working directory.",
		}),
	);
	const { memberId } = AddAgentResponse.parse(
		await send(paths.agents(delivery.id), {
			handle,
			displayName: "Claude",
			model: "claude-haiku-5-5",
			host,
		}),
	);
	PostMessageResponse.parse(
		await send(paths.messages(delivery.id), {
			body: `@${handle} Create a file named ${fileName} in your working directory whose entire content is exactly "${expected}" with no trailing newline. Then tell me its length in bytes.`,
		}),
	);
	const events = await readUntilFinished(delivery.id);

	const finished = events.at(-1);
	const outcome = finished?.kind === "run.finished" ? finished.outcome : null;
	const replyId = outcome?.kind === "succeeded" ? outcome.replyMessageId : null;
	const reply = events.find(
		(event) => event.kind === "message.posted" && event.message.id === replyId,
	);
	const joined = events.find(
		(event) =>
			event.kind === "member.joined" &&
			event.member.kind === "agent" &&
			event.member.id === memberId,
	);
	const workspaceId =
		joined?.kind === "member.joined" && joined.member.kind === "agent"
			? joined.member.agent.workspace?.id
			: undefined;
	const filePath =
		workspaceId === undefined
			? undefined
			: join(workingDir(workspaceId), fileName);
	const content = filePath === undefined ? null : readText(filePath);
	print(
		`file ${filePath ?? "<missing workspace>"}: ${JSON.stringify(content)}`,
	);

	return {
		delivery,
		passed: [
			check(`${title}: the run succeeded`, outcome?.kind === "succeeded"),
			check(
				`${title}: at least one tool step arrived`,
				events.some(
					(event) =>
						event.kind === "run.progress" && event.step.kind === "tool",
				),
			),
			check(
				`${title}: the agent's reply is in the timeline`,
				reply?.kind === "message.posted" && reply.message.authorId === memberId,
			),
			check(
				`${title}: the file holds the requested content`,
				content === expected || content === `${expected}\n`,
			),
		].every(Boolean),
	};
};

const waitUntilOnline = async (program: ChildProcess) => {
	while (!deadline.aborted && program.exitCode === null) {
		const { machines } = MachineList.parse(await call("GET", paths.machines));
		if (
			machines.some(
				(machine) =>
					machine.online && machine.programs["claude-code"].state === "ready",
			)
		) {
			return;
		}
		await sleep(100);
	}
};

let stopMachine = async () => {};
let passed = false;
try {
	const { user } = SignedUp.parse(
		await send(paths.signup, {
			email: "smoke@example.com",
			displayName: "Smoke Test",
			password: "smoke test password",
			orgName: "Smoke Test",
		}),
	);
	print(`signed in as ${user.email}`);

	const onServer = await runAgent({
		title: "Smoke test",
		handle: "claude",
		host: { kind: "server" },
		fileName: "smoke.txt",
		workingDir: (workspaceId) => serverWorkspaceRoot(dataDir, workspaceId),
	});

	const created = CreatedMachine.parse(
		await send(paths.machines, { name: "smoke machine" }),
	);
	const program = spawn(
		"pnpm",
		[
			"-C",
			repoRoot,
			"machine",
			"--server",
			base,
			"--dir",
			machineWorkspacesDir,
		],
		{
			cwd: machineDir,
			stdio: ["pipe", "inherit", "inherit"],
		},
	);
	const exited = once(program, "exit");
	program.stdin.end(`${created.token}\n`);
	stopMachine = async () => {
		program.kill("SIGINT");
		const [code] = await exited;
		if (code !== 0) print(`FAIL the machine program exited with code ${code}`);
	};
	await waitUntilOnline(program);
	const fileName = "machine-smoke.txt";
	const onMachine = await runAgent({
		title: "Smoke test on a machine",
		handle: "laptop",
		host: {
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		fileName,
		workingDir: (workspaceId) => join(machineWorkspacesDir, workspaceId),
	});
	const ranOnMachine = check(
		"Smoke test on a machine: the file is not in the directory where the machine started",
		!existsSync(join(machineDir, fileName)),
	);

	passed = onServer.passed && onMachine.passed && ranOnMachine;
} catch (error) {
	print(`FAIL ${error instanceof Error ? error.message : String(error)}`);
} finally {
	await stopMachine();
	await server.close();
	rmSync(dataDir, { recursive: true, force: true });
	rmSync(machineDir, { recursive: true, force: true });
	rmSync(machineWorkspacesDir, { recursive: true, force: true });
}

print(passed ? "smoke passed" : "smoke failed");
process.exit(passed ? 0 : 1);
