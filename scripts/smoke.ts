import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { createApp } from "../src/server/app.ts";
import { createLogger } from "../src/server/log.ts";
import { claudeCodeRunner } from "../src/server/runners/claude-code.ts";
import {
	AddAgentResponse,
	Delivery,
	PostMessageResponse,
	paths,
} from "../src/shared/api.ts";
import { TimelineEvent } from "../src/shared/events.ts";
import type { DeliveryId, MemberId } from "../src/shared/ids.ts";

const fileName = "smoke.txt";
const expected = "pupa smoke ok";
const deadline = AbortSignal.timeout(180_000);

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
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
};

const dataDir = mkdtempSync(join(tmpdir(), "pupa-smoke-"));
const pupa = createApp({
	dataDir,
	runners: { "claude-code": claudeCodeRunner },
	userName: "Smoke Test",
	log: createLogger(),
});
const { server, port } = await new Promise<{
	server: ServerType;
	port: number;
}>((resolve) => {
	const server = serve(
		{ fetch: pupa.app.fetch, hostname: "127.0.0.1", port: 0 },
		(info) => resolve({ server, port: info.port }),
	);
});
const base = `http://127.0.0.1:${port}`;

const send = async (path: string, body: unknown): Promise<unknown> => {
	const response = await fetch(`${base}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: deadline,
	});
	if (!response.ok) {
		throw new Error(
			`POST ${path} → ${response.status} ${await response.text()}`,
		);
	}
	return response.json();
};

const readUntilFinished = async (deliveryId: DeliveryId) => {
	const response = await fetch(`${base}${paths.events(deliveryId)}`, {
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

let passed = false;
try {
	const delivery = Delivery.parse(
		await send(paths.deliveries, {
			title: "Smoke test",
			brief: "Prove that an agent can work in this delivery's workspace.",
		}),
	);
	const { memberId } = AddAgentResponse.parse(
		await send(paths.members(delivery.id), {
			handle: "claude",
			displayName: "Claude",
			agent: { runner: "claude-code", model: "claude-haiku-5-5" },
		}),
	);
	PostMessageResponse.parse(
		await send(paths.messages(delivery.id), {
			authorId: delivery.ownerId,
			body: `@claude Create a file named ${fileName} in your working directory whose entire content is exactly "${expected}" with no trailing newline. Then tell me its length in bytes.`,
		}),
	);
	const events = await readUntilFinished(delivery.id);

	const finished = events.at(-1);
	const outcome = finished?.kind === "run.finished" ? finished.outcome : null;
	const replyId = outcome?.kind === "succeeded" ? outcome.replyMessageId : null;
	const reply = events.find(
		(event) => event.kind === "message.posted" && event.message.id === replyId,
	);
	const filePath = join(delivery.workspaceDir, fileName);
	const content = (() => {
		try {
			return readFileSync(filePath, "utf8");
		} catch {
			return null;
		}
	})();
	print(`file ${filePath}: ${JSON.stringify(content)}`);

	passed = [
		check("the run succeeded", outcome?.kind === "succeeded"),
		check(
			"at least one tool step arrived",
			events.some(
				(event) => event.kind === "run.progress" && event.step.kind === "tool",
			),
		),
		check(
			"the agent's reply is in the timeline",
			reply?.kind === "message.posted" && reply.message.authorId === memberId,
		),
		check(
			"the file holds the requested content",
			content === expected || content === `${expected}\n`,
		),
	].every(Boolean);
} catch (error) {
	print(`FAIL ${error instanceof Error ? error.message : String(error)}`);
} finally {
	server.close();
	if ("closeAllConnections" in server) server.closeAllConnections();
	await pupa.close();
	rmSync(dataDir, { recursive: true, force: true });
}

print(passed ? "smoke passed" : "smoke failed");
process.exit(passed ? 0 : 1);
