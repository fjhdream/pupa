import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Sandbox } from "railway";
import { TimelineEvent } from "../packages/contract/src/events.ts";
import type {
	DeliveryId,
	MemberId,
	MessageId,
} from "../packages/contract/src/ids.ts";
import { versionHeaders } from "../packages/contract/src/version.ts";
import { paths, webApi } from "../packages/contract/src/web-api.ts";

const usage = `node scripts/sandbox-smoke.ts --server <url> [--deadline <seconds>] [--destroy]

Drive a Pupa server that has cloud sandboxes turned on, through its HTTP API only.
Signs up a new user, adds a Claude Code agent in a cloud sandbox, mentions it, waits
until it sleeps, and mentions it again. Prints one PASS or FAIL line per check and
the seconds each stage took. Exits 1 on any failure.

--server <url>        The Pupa server. It must let a new user sign up.
--deadline <seconds>  Give up after this long. Defaults to 900.
--destroy             At the end, destroy the sandboxes this run created. Needs the token below.

With PUPA_SANDBOX_RAILWAY_TOKEN (and PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID when the token
is not a project token) in the environment, it also lists the sandboxes created since it
started and checks that one reads SLEEPING before the second mention.`;

const expected = "pupa smoke ok";

const { values } = parseArgs({
	options: {
		server: { type: "string" },
		deadline: { type: "string", default: "900" },
		destroy: { type: "boolean", default: false },
		help: { type: "boolean", default: false },
	},
});
if (values.help) {
	process.stdout.write(`${usage}\n`);
	process.exit(0);
}
const deadlineSeconds = Number(values.deadline);
if (
	values.server === undefined ||
	!/^https?:\/\//.test(values.server) ||
	!Number.isInteger(deadlineSeconds) ||
	deadlineSeconds <= 0
) {
	process.stderr.write(`${usage}\n`);
	process.exit(2);
}
const base = values.server.replace(/\/+$/, "");
const startedAt = Date.now();
const deadline = AbortSignal.timeout(deadlineSeconds * 1000);

const railwayToken =
	process.env.PUPA_SANDBOX_RAILWAY_TOKEN?.trim() || undefined;
const environmentId =
	process.env.PUPA_SANDBOX_RAILWAY_ENVIRONMENT_ID?.trim() || undefined;
const railway =
	railwayToken === undefined
		? undefined
		: {
				token: railwayToken,
				...(environmentId === undefined
					? { authType: "project-token" as const }
					: { environmentId }),
			};
if (values.destroy && railway === undefined) {
	process.stderr.write(
		"--destroy needs PUPA_SANDBOX_RAILWAY_TOKEN in the environment.\n",
	);
	process.exit(2);
}

function redact(text: string) {
	return railwayToken === undefined
		? text
		: text.replaceAll(railwayToken, "<railway token>");
}

function print(line: string) {
	process.stdout.write(`${redact(line)}\n`);
}

function messageOf(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function secondsSince(fromMs: number) {
	return ((Date.now() - fromMs) / 1000).toFixed(1);
}

let failures = 0;

function check(label: string, passed: boolean, detail?: string) {
	print(
		`${passed ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` (${detail})`}`,
	);
	if (!passed) failures += 1;
	return passed;
}

async function stage<T>(name: string, work: () => Promise<T>): Promise<T> {
	const from = Date.now();
	try {
		return await work();
	} finally {
		print(`stage ${name}: ${secondsSince(from)} s`);
	}
}

async function until<T>(
	what: string,
	probe: () => Promise<T | undefined>,
	everyMs: number,
): Promise<T> {
	for (;;) {
		const found = await probe();
		if (found !== undefined) return found;
		if (deadline.aborted) {
			throw new Error(`The deadline passed before ${what}.`);
		}
		await sleep(everyMs, undefined, { signal: deadline }).catch(() => {});
	}
}

let cookie = "";

async function request(
	method: "GET" | "POST",
	path: string,
	body?: unknown,
): Promise<Response> {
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
	const setCookie = response.headers.get("set-cookie");
	if (setCookie !== null) cookie = setCookie.split(";")[0] ?? "";
	return response;
}

async function call(
	method: "GET" | "POST",
	path: string,
	body?: unknown,
): Promise<unknown> {
	const response = await request(method, path, body);
	if (!response.ok) {
		throw new Error(
			`${method} ${path} → ${response.status} ${await response.text()}`,
		);
	}
	return response.json();
}

type Standing =
	| { state: "preparing" | "asleep" | "ready" }
	| { state: "revoked" | "offline" | "checking" | "not-ready"; hint: string };

async function standingOf(
	deliveryId: DeliveryId,
	memberId: MemberId,
): Promise<Standing> {
	const { blocked, resting } = webApi.agentReadiness.reply.parse(
		await call("GET", paths.agentReadiness(deliveryId)),
	);
	const asleep = resting?.find((agent) => agent.memberId === memberId);
	if (asleep !== undefined) return { state: asleep.state };
	const stuck = blocked.find((agent) => agent.memberId === memberId);
	if (stuck !== undefined) return { state: stuck.state, hint: stuck.hint };
	return { state: "ready" };
}

async function mention(deliveryId: DeliveryId, body: string) {
	return until(
		"the server took the mention",
		async () => {
			const response = await request("POST", paths.messages(deliveryId), {
				body,
			});
			if (response.ok) {
				return webApi.postMessage.reply.parse(await response.json()).messageId;
			}
			const text = await response.text();
			if (response.status === 409) {
				print(`the server asked to wait: ${text}`);
				return undefined;
			}
			throw new Error(
				`POST ${paths.messages(deliveryId)} → ${response.status} ${text}`,
			);
		},
		2_000,
	);
}

async function runFor(deliveryId: DeliveryId, messageId: MessageId) {
	const stop = new AbortController();
	const response = await fetch(`${base}${paths.events(deliveryId)}`, {
		headers: { ...versionHeaders("web"), cookie },
		signal: AbortSignal.any([deadline, stop.signal]),
	});
	if (response.body === null) throw new Error("The event stream has no body.");
	const events: TimelineEvent[] = [];
	let runId: string | undefined;
	let buffer = "";
	try {
		for await (const chunk of response.body.pipeThrough(
			new TextDecoderStream(),
		)) {
			const frames = `${buffer}${chunk}`.split("\n\n");
			buffer = frames.pop() ?? "";
			for (const frame of frames) {
				const data = frame
					.split("\n")
					.find((line) => line.startsWith("data: "));
				if (data === undefined) continue;
				const event = TimelineEvent.parse(JSON.parse(data.slice(6)));
				events.push(event);
				if (
					event.kind === "run.queued" &&
					event.run.triggerMessageId === messageId
				) {
					runId = event.run.id;
				}
				if (event.kind === "run.waiting" && event.runId === runId) {
					print(`${runId} is waiting for the sandbox until ${event.deadline}`);
				}
				if (event.kind === "run.finished" && event.runId === runId) {
					return { runId, outcome: event.outcome, events };
				}
			}
		}
	} finally {
		stop.abort();
	}
	throw new Error("The event stream ended before the run finished.");
}

async function mentionAndCheck(
	label: string,
	deliveryId: DeliveryId,
	memberId: MemberId,
	fileName: string,
) {
	const messageId = await mention(
		deliveryId,
		`@claude Create a file named ${fileName} in your working directory whose entire content is exactly "${expected}" with no trailing newline. Then tell me its length in bytes.`,
	);
	const { runId, outcome, events } = await runFor(deliveryId, messageId);
	const reply =
		outcome.kind === "succeeded"
			? events.find(
					(event) =>
						event.kind === "message.posted" &&
						event.message.id === outcome.replyMessageId,
				)
			: undefined;
	const replyText = reply?.kind === "message.posted" ? reply.message.body : "";
	check(
		`${label}: the run succeeded`,
		outcome.kind === "succeeded",
		outcome.kind === "succeeded" ? undefined : JSON.stringify(outcome),
	);
	check(
		`${label}: at least one tool step arrived`,
		events.some(
			(event) =>
				event.kind === "run.progress" &&
				event.runId === runId &&
				event.step.kind === "tool",
		),
	);
	check(
		`${label}: the agent's reply is in the timeline`,
		reply?.kind === "message.posted" && reply.message.authorId === memberId,
	);
	check(
		`${label}: the reply gives the file's length, ${expected.length} bytes`,
		new RegExp(`\\b${expected.length}\\b`).test(replyText),
		JSON.stringify(replyText.slice(0, 200)),
	);
	return events.some(
		(event) => event.kind === "run.waiting" && event.runId === runId,
	);
}

const clockSkewMarginMs = 60_000;

async function ourSandboxes() {
	if (railway === undefined) return [];
	const listed = await Sandbox.list(railway);
	return listed.filter(
		(sandbox) => Date.parse(sandbox.createdAt) >= startedAt - clockSkewMarginMs,
	);
}

async function listSandboxes() {
	const ours = await ourSandboxes();
	for (const sandbox of ours) {
		print(
			`sandbox ${sandbox.id} ${sandbox.status} created ${sandbox.createdAt}`,
		);
	}
	return ours;
}

async function destroySandboxes() {
	for (const sandbox of await ourSandboxes()) {
		if (sandbox.status === "DESTROYED" || sandbox.status === "DESTROYING") {
			continue;
		}
		try {
			await (await Sandbox.connect(sandbox.id, railway)).destroy();
			print(`destroyed sandbox ${sandbox.id}`);
		} catch (error) {
			check(`destroy sandbox ${sandbox.id}`, false, messageOf(error));
		}
	}
}

try {
	const email = `sandbox-smoke-${startedAt}@example.com`;
	const { orgId } = await stage("sign up", async () =>
		webApi.signup.reply.parse(
			await call("POST", paths.signup, {
				email,
				displayName: "Sandbox Smoke",
				password: "sandbox smoke password",
				orgName: "Sandbox Smoke",
			}),
		),
	);
	print(`signed in as ${email}`);
	const { orgs } = webApi.orgs.reply.parse(await call("GET", paths.orgs));
	check(
		"the server offers cloud sandboxes",
		orgs.find((org) => org.id === orgId)?.sandboxAgents === true,
	);
	const delivery = webApi.createOrgDelivery.reply.parse(
		await call("POST", paths.orgDeliveries(orgId), {
			title: "Sandbox smoke test",
			brief: "Prove that an agent in a cloud sandbox can work, sleep and wake.",
		}),
	);
	const { memberId } = await stage("add agent", async () =>
		webApi.addAgent.reply.parse(
			await call("POST", paths.agents(delivery.id), {
				handle: "claude",
				displayName: "Claude",
				model: "claude-haiku-5-5",
				host: { kind: "sandbox" },
			}),
		),
	);
	const first = await stage("prepare", async () => {
		check(
			"the new agent reads preparing",
			(await standingOf(delivery.id, memberId)).state === "preparing",
		);
		return until(
			"the agent stopped preparing",
			async () => {
				const standing = await standingOf(delivery.id, memberId);
				return standing.state === "preparing" || standing.state === "checking"
					? undefined
					: standing;
			},
			1_000,
		);
	});
	check(
		"the agent is ready or asleep after preparing",
		first.state === "ready" || first.state === "asleep",
		"hint" in first ? `${first.state}: ${first.hint}` : first.state,
	);
	await listSandboxes();
	await stage("first mention", () =>
		mentionAndCheck("first mention", delivery.id, memberId, "smoke-1.txt"),
	);
	await stage("fall asleep", async () => {
		print(
			"The machine program exits after 120 s with no work, then the sandbox sleeps.",
		);
		await until(
			"the agent read asleep",
			async () =>
				(await standingOf(delivery.id, memberId)).state === "asleep"
					? true
					: undefined,
			2_000,
		);
		check("the agent reads asleep", true);
	});
	if (railway !== undefined) {
		await stage("sandbox sleeps", async () => {
			const sleeping = await until(
				"a sandbox of this run read SLEEPING",
				async () => {
					const ours = await listSandboxes();
					return ours.find((sandbox) => sandbox.status === "SLEEPING");
				},
				10_000,
			).catch((error: unknown) => {
				print(messageOf(error));
				return undefined;
			});
			check(
				"a sandbox of this run reads SLEEPING before the second mention",
				sleeping !== undefined,
			);
		});
	}
	const waited = await stage("second mention", () =>
		mentionAndCheck("second mention", delivery.id, memberId, "smoke-2.txt"),
	);
	check("the second mention waited for the sandbox to wake", waited);
} catch (error) {
	check(
		"the run went to the end",
		false,
		deadline.aborted
			? `the ${deadlineSeconds} s deadline passed: ${messageOf(error)}`
			: messageOf(error),
	);
} finally {
	if (railway !== undefined) {
		try {
			await listSandboxes();
			if (values.destroy) await destroySandboxes();
		} catch (error) {
			check("list the sandboxes on Railway", false, messageOf(error));
		}
	}
}

print(`total: ${secondsSince(startedAt)} s`);
print(failures === 0 ? "sandbox smoke passed" : "sandbox smoke failed");
process.exit(failures === 0 ? 0 : 1);
