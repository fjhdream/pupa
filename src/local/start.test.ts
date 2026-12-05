import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { MachineId } from "../../packages/contract/src/ids.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	DeliveryList,
	MachineList,
	paths,
	Session,
} from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	addAgent,
	type Client,
	clientAt,
	collect,
	createDelivery,
	eventually,
	finishedRuns,
	json,
	openEvents,
	outcomeOf,
	queuedRunIds,
	say,
	sessionCookieOf,
	tempDir,
} from "../server/testing.ts";
import { type LocalPupa, startLocal } from "./start.ts";

const replies = {
	claude: "Claude 在这台电脑上看过了。",
	codex: "Codex 在这台电脑上看过了。",
};

const options = (dataDir: string) => ({
	dataDir,
	webDir: join(dataDir, "no-page"),
	port: 0,
	runners: {
		"claude-code": createScriptedRunner({ reply: replies.claude }),
		codex: createScriptedRunner({ reply: replies.codex }),
		cursor: createScriptedRunner(),
	},
	probe: async () => readyReport(),
	workspacesRoot: join(dataDir, "machine-workspaces"),
	machineName: "这台电脑",
	personName: "Ana",
	log: createLogger(() => {}),
});

const enter = async (pupa: LocalPupa): Promise<Client> => {
	const response = await fetch(pupa.entryUrl, { redirect: "manual" });
	assert.equal(response.status, 302);
	return clientAt(pupa.url, sessionCookieOf(response));
};

const readyMachine = async (person: Client) => {
	let id: MachineId | undefined;
	await eventually(async () => {
		const { machines } = MachineList.parse(
			await json(await person.get(paths.machines)),
		);
		const machine = machines.find((item) => item.online);
		id = machine?.id;
		return (
			machine?.programs["claude-code"].state === "ready" &&
			machine.programs.codex.state === "ready"
		);
	}, "this computer is online and Claude Code and Codex are ready");
	if (id === undefined) throw new Error("missing machine");
	return id;
};

test("one person chats with Claude Code and Codex on this computer, with no database of their own and no account", async (t) => {
	const dataDir = tempDir();
	const pupa = await startLocal(options(dataDir));
	t.after(() => pupa.close());
	assert.match(pupa.url, /^http:\/\/127\.0\.0\.1:\d+$/);

	const person = await enter(pupa);
	const session = Session.parse(await json(await person.get(paths.session)));
	assert.ok(session.state === "signed-in");
	assert.equal(session.mode, "local");
	assert.equal(session.user.displayName, "Ana");
	const machineId = await readyMachine(person);

	const delivery = await createDelivery(person);
	const onThisComputer = {
		kind: "machine",
		machineId,
		acceptsRoomCommands: true,
	} as const;
	const agents = {
		claude: await addAgent(person, delivery.id, "claude", onThisComputer, {
			runner: "claude-code",
		}),
		codex: await addAgent(person, delivery.id, "codex", onThisComputer, {
			runner: "codex",
			model: "gpt-6.2-sol",
		}),
	};
	const stream = await openEvents(person, delivery.id);
	await say(person, delivery.id, "@claude 看一下工作目录");
	await say(person, delivery.id, "@codex 也看一下");
	const events = await collect(stream, finishedRuns(2));
	const said = new Map(
		events.flatMap((event) =>
			event.kind === "message.posted"
				? [[event.message.authorId, event.message.body] as const]
				: [],
		),
	);
	assert.equal(said.get(agents.claude), replies.claude);
	assert.equal(said.get(agents.codex), replies.codex);

	await pupa.close();
	await assert.rejects(fetch(`${pupa.url}${paths.session}`));
	const reopened = await startLocal(options(dataDir));
	t.after(() => reopened.close());
	const again = await enter(reopened);
	assert.equal(await readyMachine(again), machineId);
	assert.deepEqual(
		DeliveryList.parse(
			await json(await again.get(paths.deliveries)),
		).deliveries.map((item) => item.id),
		[delivery.id],
	);
});

test("closing Pupa during a run on this computer ends the run as cancelled", async (t) => {
	const dataDir = tempDir();
	const started = Promise.withResolvers<void>();
	const untilStopped: AgentRunner = ({ signal }) => {
		started.resolve();
		return new Promise((_, reject) =>
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			}),
		);
	};
	const pupa = await startLocal({
		...options(dataDir),
		runners: { "claude-code": untilStopped },
	});
	t.after(() => pupa.close());
	const person = await enter(pupa);
	const delivery = await createDelivery(person);
	await addAgent(
		person,
		delivery.id,
		"claude",
		{
			kind: "machine",
			machineId: await readyMachine(person),
			acceptsRoomCommands: true,
		},
		{ runner: "claude-code" },
	);
	await say(person, delivery.id, "@claude 一直做下去");
	await started.promise;
	await pupa.close();

	const reopened = await startLocal(options(dataDir));
	t.after(() => reopened.close());
	const events = await collect(
		await openEvents(await enter(reopened), delivery.id),
		finishedRuns(1),
	);
	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "cancelled",
	});
});
