import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Hono } from "hono";
import pg from "pg";
import { contextLimits } from "../../packages/contract/src/context.ts";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { emptyRoom, reduceRoom } from "../../packages/contract/src/room.ts";
import {
	AcceptedInvite,
	type AddAgentRequest,
	DeliveryList,
	InviteToken,
	InviteView,
	paths,
} from "../../packages/contract/src/web-api.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import {
	addAgent,
	type Client,
	clientFor,
	collect,
	createDelivery,
	createMachine,
	expectError,
	finishedRuns,
	hasMessage,
	invite,
	inviteToJoin,
	json,
	openEvents,
	openReadyMachine,
	outcomeOf,
	type Person,
	password,
	queuedRunIds,
	readEvents,
	say,
	setUpAdmin,
	signUp,
	startedRuns,
	startPupa,
	tempDir,
} from "./testing.ts";

const waitForAbort: AgentRunner = ({ signal }) =>
	new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});

const deliveryIds = async (client: Client) =>
	DeliveryList.parse(
		await json(await client.get(paths.deliveries)),
	).deliveries.map((delivery) => delivery.id);

const view = async (app: Hono, token: InviteToken) => {
	const response = await clientFor(app).get(paths.invite(token));
	assert.equal(response.status, 200);
	return InviteView.parse(await json(response));
};

test("someone outside a delivery cannot patch its agreement", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const shared = await createDelivery(ana.client, { title: "Shared" });
	const secret = await createDelivery(ana.client, { title: "Secret" });
	const bo = await inviteToJoin(pupa.app, ana.client, shared.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});

	const missing = newId.delivery();
	const refusal = async (id: typeof secret.id) => {
		const response = await bo.client.post(paths.context(id), {
			patches: [{ op: "set", field: "focus", value: "别人的下一步" }],
		});
		assert.equal(response.status, 404);
		const { error } = ApiError.parse(await json(response));
		return [error.code, error.message.replaceAll(id, "<id>")];
	};
	assert.deepEqual(await refusal(secret.id), await refusal(missing));
	const events = await readEvents(ana.client, secret.id, (timeline) =>
		timeline.some((event) => event.kind === "member.joined"),
	);
	assert.equal(
		events.some(
			(event) =>
				event.kind === "context.patched" &&
				event.patches.some(
					(patch) =>
						patch.op === "set" &&
						patch.field === "focus" &&
						patch.value === "别人的下一步",
				),
		),
		false,
	);
});

test("two next steps cannot both pass when only one decision slot remains", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "One slot" });
	const decisions = Array.from(
		{ length: contextLimits.items - 1 },
		(_, index) => `定了 ${index}`,
	);
	const filled = await ana.client.post(paths.context(delivery.id), {
		patches: [
			{ op: "set", field: "focus", value: "旧焦点" },
			{ op: "set-list", field: "decisions", value: decisions },
		],
		base: { focus: "One slot", decisions: [] },
	});
	assert.equal(filled.status, 204);

	const [first, second] = await Promise.all([
		ana.client.post(paths.messages(delivery.id), { body: "下一步：先发布甲" }),
		ana.client.post(paths.messages(delivery.id), { body: "下一步：先发布乙" }),
	]);
	const responses = [first, second];
	assert.deepEqual(
		responses.map((response) => response.status).sort(),
		[201, 400],
	);
	const rejected = responses.find((response) => response.status === 400);
	assert.ok(rejected);
	assert.equal(
		ApiError.parse(await json(rejected)).error.code,
		"invalid_request",
	);

	const events = await readEvents(ana.client, delivery.id, (timeline) => {
		const room = timeline.reduce(reduceRoom, emptyRoom);
		return (
			room.context.decisions.length === contextLimits.items &&
			room.context.focus !== "旧焦点"
		);
	});
	const posted = events.filter((event) => event.kind === "message.posted");
	assert.equal(posted.length, 1);
	const body =
		posted[0]?.kind === "message.posted" ? posted[0].message.body : "";
	const focus = body === "下一步：先发布甲" ? "先发布甲" : "先发布乙";
	const room = events.reduce(reduceRoom, emptyRoom);
	assert.equal(room.context.focus, focus);
	assert.equal(room.context.decisions.length, contextLimits.items);
	assert.equal(room.context.decisions.at(-1), "旧焦点");
	assert.equal(room.context.decisions.includes(focus), false);
	assert.equal(
		events.filter((event) => event.kind === "context.patched").length,
		3,
	);
});

test("a context patch that no longer fits is refused and not stored", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Full" });
	const almost = Array.from(
		{ length: contextLimits.items - 1 },
		(_, index) => `限制 ${index}`,
	);
	const filled = await ana.client.post(paths.context(delivery.id), {
		patches: [{ op: "set-list", field: "constraints", value: almost }],
		base: { constraints: [] },
	});
	assert.equal(filled.status, 204);

	const [first, second] = await Promise.all([
		ana.client.post(paths.context(delivery.id), {
			patches: [{ op: "append", field: "constraints", value: "甲" }],
			base: { constraints: almost },
		}),
		ana.client.post(paths.context(delivery.id), {
			patches: [{ op: "append", field: "constraints", value: "乙" }],
			base: { constraints: almost },
		}),
	]);
	const responses = [first, second];
	assert.deepEqual(
		responses.map((response) => response.status).sort(),
		[204, 409],
	);
	const rejected = responses.find((response) => response.status === 409);
	assert.ok(rejected);
	assert.equal(
		ApiError.parse(await json(rejected)).error.code,
		"stale_context",
	);

	const events = await readEvents(ana.client, delivery.id, (timeline) => {
		const room = timeline.reduce(reduceRoom, emptyRoom);
		return room.context.constraints.length === contextLimits.items;
	});
	assert.equal(
		events.filter((event) => event.kind === "context.patched").length,
		3,
	);
	const room = events.reduce(reduceRoom, emptyRoom);
	assert.equal(room.context.constraints.length, contextLimits.items);
	assert.equal(
		room.context.constraints.includes("甲") !==
			room.context.constraints.includes("乙"),
		true,
	);
});

test("a stale edit is rejected inside the write and the newer field stays", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Race" });
	const post = (
		patches: {
			op: string;
			field: string;
			value?: unknown;
			index?: number;
		}[],
		base: Record<string, unknown>,
	) =>
		ana.client.post(paths.context(delivery.id), {
			patches,
			base,
		});

	assert.equal(
		(
			await post([{ op: "set", field: "focus", value: "旧焦点" }], {
				focus: "Race",
			})
		).status,
		204,
	);
	assert.equal(
		(
			await post(
				[{ op: "set-list", field: "constraints", value: ["A", "B"] }],
				{ constraints: [] },
			)
		).status,
		204,
	);
	assert.equal(
		(
			await post([{ op: "append", field: "constraints", value: "C" }], {
				constraints: ["A", "B"],
			})
		).status,
		204,
	);
	assert.equal(
		(
			await post([{ op: "set", field: "focus", value: "别人的焦点" }], {
				focus: "旧焦点",
			})
		).status,
		204,
	);

	const staleList = await post(
		[{ op: "set-list", field: "constraints", value: ["B"] }],
		{ constraints: ["A", "B"] },
	);
	const staleReplace = await post(
		[{ op: "replace", field: "constraints", index: 1, value: "Z" }],
		{ constraints: ["A", "B"] },
	);
	const staleText = await post(
		[{ op: "set", field: "focus", value: "我的旧稿" }],
		{ focus: "旧焦点" },
	);
	for (const response of [staleList, staleReplace, staleText]) {
		assert.equal(response.status, 409);
		assert.equal(
			ApiError.parse(await json(response)).error.code,
			"stale_context",
		);
	}

	const invalid = await post(
		[{ op: "remove", field: "constraints", index: 9 }],
		{ constraints: ["A", "B", "C"] },
	);
	assert.equal(invalid.status, 400);
	assert.equal(
		ApiError.parse(await json(invalid)).error.code,
		"invalid_request",
	);

	const events = await readEvents(ana.client, delivery.id, (timeline) => {
		const room = timeline.reduce(reduceRoom, emptyRoom);
		return (
			room.context.focus === "别人的焦点" &&
			room.context.constraints.includes("C")
		);
	});
	assert.equal(
		events.filter((event) => event.kind === "context.patched").length,
		5,
	);
	const room = events.reduce(reduceRoom, emptyRoom);
	assert.deepEqual(room.context.constraints, ["A", "B", "C"]);
	assert.equal(room.context.focus, "别人的焦点");
});

test("a delivery is invisible to anyone who is not its member", async (t) => {
	const pupa = await startPupa({ runner: waitForAbort });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const shared = await createDelivery(ana.client, { title: "Shared" });
	const bo = await inviteToJoin(pupa.app, ana.client, shared.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const secret = await createDelivery(ana.client, { title: "Secret" });
	await addAgent(ana.client, secret.id, "claude");
	await say(ana.client, secret.id, "@claude think");
	const [runId] = queuedRunIds(
		await readEvents(ana.client, secret.id, startedRuns(1)),
	);
	assert.ok(runId);

	assert.deepEqual(await deliveryIds(bo.client), [shared.id]);
	assert.deepEqual(await deliveryIds(ana.client), [secret.id, shared.id]);
	const routes = (id: typeof secret.id) => [
		() => bo.client.get(paths.events(id)),
		() =>
			bo.client.post(paths.agents(id), {
				handle: "spy",
				displayName: "Spy",
				model: "claude-haiku-5-5",
				host: { kind: "server" },
			}),
		() => bo.client.post(paths.agents(id), { handle: "" }),
		() => bo.client.post(paths.messages(id), { body: "hello?" }),
		() => bo.client.post(paths.invites(id), { email: "eve@example.com" }),
		() => bo.client.post(paths.cancelRun(id, runId)),
	];
	const missing = newId.delivery();
	const bodies = async (id: typeof secret.id) =>
		Promise.all(
			routes(id).map(async (call) => {
				const response = await call();
				assert.equal(response.status, 404);
				const { error } = ApiError.parse(await json(response));
				return [error.code, error.message.replace(id, "<id>")];
			}),
		);
	assert.deepEqual(await bodies(secret.id), await bodies(missing));
	const marker = await say(ana.client, secret.id, "still private");
	const events = await readEvents(ana.client, secret.id, hasMessage(marker));
	assert.deepEqual(
		events.map((event) => event.kind),
		[
			"member.joined",
			"context.patched",
			"member.joined",
			"message.posted",
			"run.queued",
			"run.started",
			"message.posted",
		],
	);
});

test("only an administrator receives a delivery's workspace path", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const shared = await createDelivery(ana.client, { title: "Shared" });
	const bo = await inviteToJoin(pupa.app, ana.client, shared.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const bos = await createDelivery(bo.client, { title: "Bo's" });
	const { token } = await invite(bo.client, bos.id, "ana@example.com");
	assert.equal((await ana.client.post(paths.acceptInvite(token))).status, 200);
	const workspaces = async (client: Client) =>
		Object.fromEntries(
			DeliveryList.parse(
				await json(await client.get(paths.deliveries)),
			).deliveries.map((delivery) => [delivery.title, delivery.workspaceDir]),
		);

	assert.equal(bos.workspaceDir, null);
	assert.match(shared.workspaceDir ?? "", /workspaces\/dlv_/);
	assert.deepEqual(await workspaces(bo.client), {
		Shared: null,
		"Bo's": null,
	});
	assert.deepEqual(await workspaces(ana.client), {
		Shared: shared.workspaceDir,
		"Bo's": shared.workspaceDir?.replace(shared.id, bos.id),
	});
});

test("a chosen directory's server path stays out of the shared step", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const root = tempDir();
	const project = join(root, "night-mode");
	mkdirSync(project);
	const delivery = await createDelivery(ana.client, {
		title: "日间夜间模式",
		brief: "",
		workspaceDir: project,
	});
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});

	const events = await readEvents(bo.client, delivery.id, (timeline) =>
		timeline.some((event) => event.kind === "context.patched"),
	);
	const room = events.reduce(reduceRoom, emptyRoom);
	const real = realpathSync(project);
	assert.equal(room.context.focus, "在 night-mode：日间夜间模式");
	assert.equal(JSON.stringify(events).includes(dirname(real)), false);
	assert.equal(JSON.stringify(events).includes(root), false);
	assert.equal(
		DeliveryList.parse(await json(await bo.client.get(paths.deliveries)))
			.deliveries[0]?.workspaceDir,
		null,
	);
});

test("signup through an invite joins the room, which both people then share live", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Beta launch" });
	const issuedAt = Date.now();

	const created = await invite(ana.client, delivery.id, "Bo@Example.com");

	assert.equal(created.email, "bo@example.com");
	const lifetime = Date.parse(created.expiresAt) - issuedAt;
	assert.ok(Math.abs(lifetime - 7 * 24 * 60 * 60 * 1000) < 60_000);
	assert.deepEqual(await view(pupa.app, created.token), {
		state: "open",
		email: "bo@example.com",
		deliveryTitle: "Beta launch",
		inviterName: "Ana Lima",
		hasAccount: false,
	});

	const bo = await signUp(pupa.app, created.token, "Bo Chen");

	assert.equal(bo.deliveryId, delivery.id);
	assert.deepEqual(bo.user, {
		id: bo.user.id,
		email: "bo@example.com",
		displayName: "Bo Chen",
		isAdmin: false,
	});
	assert.deepEqual(await view(pupa.app, created.token), { state: "accepted" });
	await expectError(
		await clientFor(pupa.app).post(paths.signupWithInvite(created.token), {
			displayName: "Mallory",
			password,
		}),
		410,
		"invite_not_usable",
	);
	assert.deepEqual(await deliveryIds(bo.client), [delivery.id]);

	const bosStream = await openEvents(bo.client, delivery.id);
	const fromAna = await say(ana.client, delivery.id, "Welcome, @bo-chen");
	const seenByBo = await collect(bosStream, hasMessage(fromAna));
	const fromBo = await say(bo.client, delivery.id, "Thanks, @ana-lima");
	const seenByAna = await readEvents(
		ana.client,
		delivery.id,
		hasMessage(fromBo),
	);

	const boJoined = seenByBo.find(
		(event) =>
			event.kind === "member.joined" &&
			event.member.kind === "human" &&
			event.member.userId === bo.user.id,
	);
	assert.ok(boJoined?.kind === "member.joined");
	assert.deepEqual(boJoined.member, {
		id: boJoined.member.id,
		kind: "human",
		handle: "bo-chen",
		displayName: "Bo Chen",
		userId: bo.user.id,
		role: "member",
	});
	const posted = (events: typeof seenByAna, id: string) =>
		events.find(
			(event) => event.kind === "message.posted" && event.message.id === id,
		);
	const anasMessage = posted(seenByBo, fromAna);
	const bosMessage = posted(seenByAna, fromBo);
	assert.ok(anasMessage?.kind === "message.posted");
	assert.ok(bosMessage?.kind === "message.posted");
	assert.equal(anasMessage.message.authorId, delivery.ownerId);
	assert.equal(bosMessage.message.authorId, boJoined.member.id);
	assert.deepEqual(bosMessage.message.mentions, [delivery.ownerId]);
});

test("an existing account accepts an invite with its own email only", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const first = await createDelivery(ana.client, { title: "First" });
	const bo = await inviteToJoin(pupa.app, ana.client, first.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const second = await createDelivery(ana.client, { title: "Second" });
	const forBo = await invite(ana.client, second.id, "bo@example.com");
	const forCarol = await invite(ana.client, second.id, "carol@example.com");

	assert.deepEqual(await view(pupa.app, forBo.token), {
		state: "open",
		email: "bo@example.com",
		deliveryTitle: "Second",
		inviterName: "Ana Lima",
		hasAccount: true,
	});
	await expectError(
		await clientFor(pupa.app).post(paths.signupWithInvite(forBo.token), {
			displayName: "Bo again",
			password,
		}),
		409,
		"email_taken",
	);
	await expectError(
		await clientFor(pupa.app).post(paths.acceptInvite(forBo.token)),
		401,
		"unauthenticated",
	);
	await expectError(
		await bo.client.post(paths.acceptInvite(forCarol.token)),
		403,
		"forbidden",
	);
	assert.deepEqual(await deliveryIds(bo.client), [first.id]);

	const accepted = await bo.client.post(paths.acceptInvite(forBo.token));

	assert.equal(accepted.status, 200);
	assert.deepEqual(AcceptedInvite.parse(await json(accepted)), {
		deliveryId: second.id,
	});
	assert.deepEqual(await deliveryIds(bo.client), [second.id, first.id]);
	await expectError(
		await bo.client.post(paths.acceptInvite(forBo.token)),
		410,
		"invite_not_usable",
	);
	await expectError(
		await ana.client.post(paths.invites(second.id), {
			email: "bo@example.com",
		}),
		409,
		"invite_not_usable",
	);
	const unknown = InviteToken.parse(`inv_${"a".repeat(43)}`);
	await expectError(
		await clientFor(pupa.app).get(paths.invite(unknown)),
		404,
		"not_found",
	);
	await expectError(
		await bo.client.post(paths.acceptInvite(unknown)),
		404,
		"not_found",
	);
});

test("an invite expires after seven days", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const first = await createDelivery(ana.client, { title: "First" });
	const bo = await inviteToJoin(pupa.app, ana.client, first.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const second = await createDelivery(ana.client, { title: "Second" });
	const forBo = await invite(ana.client, second.id, "bo@example.com");
	const forCarol = await invite(ana.client, second.id, "carol@example.com");

	t.mock.timers.tick(7 * 24 * 60 * 60 * 1000);

	assert.deepEqual(await view(pupa.app, forCarol.token), { state: "expired" });
	await expectError(
		await clientFor(pupa.app).post(paths.signupWithInvite(forCarol.token), {
			displayName: "Carol",
			password,
		}),
		410,
		"invite_not_usable",
	);
	await expectError(
		await bo.client.post(paths.acceptInvite(forBo.token)),
		410,
		"invite_not_usable",
	);
	assert.deepEqual(await deliveryIds(bo.client), [first.id]);
});

type Who = "owner" | "member" | "outsider";
const everyone: Who[] = ["owner", "member", "outsider"];

test("who may act in a delivery", async (t) => {
	const pupa = await startPupa({ runner: waitForAbort });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const elsewhere = await createDelivery(ana.client, { title: "Elsewhere" });
	const carol = await inviteToJoin(pupa.app, ana.client, elsewhere.id, {
		email: "carol@example.com",
		displayName: "Carol",
	});
	const people: Record<Who, Person> = {
		owner: ana,
		member: bo,
		outsider: carol,
	};
	const machineOf = async (person: Person) => {
		const created = await createMachine(
			person.client,
			`${person.user.displayName}'s`,
		);
		const close = await openReadyMachine(pupa.app, created.token);
		t.after(close);
		return created.machine.id;
	};
	const machines: Record<Who, Awaited<ReturnType<typeof machineOf>>> = {
		owner: await machineOf(ana),
		member: await machineOf(bo),
		outsider: await machineOf(carol),
	};
	const revoked = await machineOf(bo);
	assert.equal((await bo.client.delete(paths.machine(revoked))).status, 204);
	await addAgent(ana.client, delivery.id, "worker");
	const runIdFor = async (who: Who) => {
		const trigger = await say(ana.client, delivery.id, `@worker for ${who}`);
		const events = await readEvents(ana.client, delivery.id, (seen) =>
			seen.some(
				(event) =>
					event.kind === "run.queued" && event.run.triggerMessageId === trigger,
			),
		);
		const queued = events.find(
			(event) =>
				event.kind === "run.queued" && event.run.triggerMessageId === trigger,
		);
		assert.ok(queued?.kind === "run.queued");
		return queued.run.id;
	};
	let agents = 0;
	const agent = (host: AddAgentRequest["host"]) => {
		agents += 1;
		return {
			handle: `agent-${agents}`,
			displayName: "Agent",
			model: "claude-haiku-5-5",
			host,
		};
	};

	const rules: Record<string, (who: Who) => Promise<Response>> = {
		"add a server agent": (who) =>
			people[who].client.post(
				paths.agents(delivery.id),
				agent({ kind: "server" }),
			),
		"add an agent on their own machine": (who) =>
			people[who].client.post(
				paths.agents(delivery.id),
				agent({
					kind: "machine",
					machineId: machines[who],
					acceptsRoomCommands: true,
				}),
			),
		"add an agent on the owner's machine": (who) =>
			people[who].client.post(
				paths.agents(delivery.id),
				agent({
					kind: "machine",
					machineId: machines.owner,
					acceptsRoomCommands: true,
				}),
			),
		"add an agent on a revoked machine": (who) =>
			people[who].client.post(
				paths.agents(delivery.id),
				agent({
					kind: "machine",
					machineId: revoked,
					acceptsRoomCommands: true,
				}),
			),
		"add an agent on a machine that does not exist": (who) =>
			people[who].client.post(
				paths.agents(delivery.id),
				agent({
					kind: "machine",
					machineId: newId.machine(),
					acceptsRoomCommands: true,
				}),
			),
		"invite someone": (who) =>
			people[who].client.post(paths.invites(delivery.id), {
				email: `friend-of-${who}@example.com`,
			}),
		"mention an agent": (who) =>
			people[who].client.post(paths.messages(delivery.id), {
				body: `@worker hello from ${who}`,
			}),
		"cancel a run": async (who) =>
			people[who].client.post(
				paths.cancelRun(delivery.id, await runIdFor(who)),
			),
		"name a workspace directory": (who) =>
			people[who].client.post(paths.deliveries, {
				title: `Workspace for ${who}`,
				workspaceDir: tempDir(),
			}),
	};
	const observed: Record<string, Record<Who, number>> = {};
	for (const [rule, act] of Object.entries(rules)) {
		const row: Record<Who, number> = { owner: 0, member: 0, outsider: 0 };
		for (const who of everyone) {
			row[who] = (await act(who)).status;
		}
		observed[rule] = row;
	}

	assert.deepEqual(observed, {
		"add a server agent": { owner: 201, member: 403, outsider: 404 },
		"add an agent on their own machine": {
			owner: 201,
			member: 201,
			outsider: 404,
		},
		"add an agent on the owner's machine": {
			owner: 201,
			member: 403,
			outsider: 404,
		},
		"add an agent on a revoked machine": {
			owner: 403,
			member: 403,
			outsider: 404,
		},
		"add an agent on a machine that does not exist": {
			owner: 403,
			member: 403,
			outsider: 404,
		},
		"invite someone": { owner: 201, member: 403, outsider: 404 },
		"mention an agent": { owner: 201, member: 201, outsider: 404 },
		"cancel a run": { owner: 202, member: 202, outsider: 404 },
		"name a workspace directory": { owner: 201, member: 403, outsider: 403 },
	});
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));
	const cancelled = queuedRunIds(events).filter(
		(runId) => outcomeOf(events, runId)?.kind === "cancelled",
	);
	assert.equal(cancelled.length, 2);
});

test("only an administrator places an agent on the server, even in a delivery someone else owns", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const first = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, first.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const own = await createDelivery(bo.client, { title: "Bo's own" });
	const onServer = {
		handle: "claude",
		displayName: "Claude",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
	};

	await expectError(
		await bo.client.post(paths.agents(own.id), onServer),
		403,
		"forbidden",
	);
	const { token } = await invite(bo.client, own.id, ana.user.email);
	assert.equal((await ana.client.post(paths.acceptInvite(token))).status, 200);
	assert.equal(
		(await ana.client.post(paths.agents(own.id), onServer)).status,
		201,
	);
	assert.equal(
		(await say(bo.client, own.id, "@claude hello")).length > 0,
		true,
	);
});

test("codex and cursor agents can sit on a machine and cannot sit on the server", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client, "laptop");
	const closeMachine = await openReadyMachine(pupa.app, token);
	t.after(closeMachine);
	const onMachine = {
		kind: "machine" as const,
		machineId: machine.id,
		acceptsRoomCommands: true as const,
	};

	for (const body of [
		{
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: { kind: "server" },
		},
		{
			handle: "cursor",
			displayName: "Cursor",
			runner: "cursor",
			model: "grok-4.7",
			host: { kind: "server" },
		},
		{
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-5.4",
			host: onMachine,
		},
	]) {
		await expectError(
			await ana.client.post(paths.agents(delivery.id), body),
			400,
			"invalid_request",
		);
	}

	assert.equal(
		(
			await ana.client.post(paths.agents(delivery.id), {
				handle: "claude",
				displayName: "Claude",
				model: "claude-haiku-5-5",
				host: { kind: "server" },
			})
		).status,
		201,
	);
	for (const body of [
		{
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: onMachine,
		},
		{
			handle: "cursor",
			displayName: "Cursor",
			runner: "cursor",
			model: "composer-2.5",
			host: onMachine,
		},
	]) {
		assert.equal(
			(await ana.client.post(paths.agents(delivery.id), body)).status,
			201,
		);
	}

	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) =>
				event.kind === "member.joined" &&
				event.member.kind === "agent" &&
				event.member.handle === "cursor",
		),
	);
	const agents = events.flatMap((event) =>
		event.kind === "member.joined" && event.member.kind === "agent"
			? [event.member.agent]
			: [],
	);
	assert.deepEqual(
		agents.map((agent) => agent.runner),
		["claude-code", "codex", "cursor"],
	);
	assert.deepEqual(
		agents.map((agent) => agent.host.kind),
		["server", "machine", "machine"],
	);
});

test("in a delivery with an agent on the server, only an administrator invites", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const first = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, first.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const own = await createDelivery(bo.client, { title: "Bo's own" });
	const forAna = await invite(bo.client, own.id, ana.user.email);
	assert.equal(
		(await ana.client.post(paths.acceptInvite(forAna.token))).status,
		200,
	);
	const pending = await invite(bo.client, own.id, "carol@example.com");

	await addAgent(ana.client, own.id, "claude");

	assert.deepEqual(await view(pupa.app, pending.token), { state: "expired" });
	await expectError(
		await clientFor(pupa.app).post(paths.signupWithInvite(pending.token), {
			displayName: "Carol",
			password,
		}),
		410,
		"invite_not_usable",
	);
	await expectError(
		await bo.client.post(paths.invites(own.id), {
			email: "dave@example.com",
		}),
		403,
		"forbidden",
	);
	const fromAdmin = await invite(ana.client, own.id, "dave@example.com");
	assert.equal((await view(pupa.app, fromAdmin.token)).state, "open");
	const machineOwned = await createDelivery(bo.client, { title: "Bo's other" });
	const { machine, token } = await createMachine(bo.client);
	const closeMachine = await openReadyMachine(pupa.app, token);
	t.after(closeMachine);
	await addAgent(bo.client, machineOwned.id, "laptop", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});
	await invite(bo.client, machineOwned.id, "erin@example.com");
});

test("an invite from someone who may no longer invite is closed, even when its row says open", async (t) => {
	const dataDir = tempDir();
	const earlier = await startPupa({ dataDir });
	const ana = await setUpAdmin(earlier.app);
	const first = await createDelivery(ana.client);
	const bo = await inviteToJoin(earlier.app, ana.client, first.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const dave = await inviteToJoin(earlier.app, ana.client, first.id, {
		email: "dave@example.com",
		displayName: "Dave",
	});
	const own = await createDelivery(bo.client, { title: "Bo's own" });
	const forAna = await invite(bo.client, own.id, ana.user.email);
	assert.equal(
		(await ana.client.post(paths.acceptInvite(forAna.token))).status,
		200,
	);
	const forCarol = await invite(bo.client, own.id, "carol@example.com");
	const forDave = await invite(bo.client, own.id, dave.user.email);
	await addAgent(ana.client, own.id, "claude");
	await earlier.close();
	const db = new pg.Client({ connectionString: earlier.databaseUrl });
	await db.connect();
	await db.query(
		"UPDATE invites SET expires_at = $1 WHERE delivery_id = $2 AND accepted_at IS NULL",
		[forCarol.expiresAt, own.id],
	);
	await db.end();

	const pupa = await startPupa({ dataDir, databaseUrl: earlier.databaseUrl });
	t.after(() => pupa.close());
	const anaNow = clientFor(pupa.app, ana.client.cookie);
	const daveNow = clientFor(pupa.app, dave.client.cookie);
	const fromAdmin = await invite(anaNow, own.id, "erin@example.com");

	for (const { token } of [forCarol, forDave]) {
		assert.deepEqual(await view(pupa.app, token), { state: "expired" });
	}
	await expectError(
		await clientFor(pupa.app).post(paths.signupWithInvite(forCarol.token), {
			displayName: "Carol",
			password,
		}),
		410,
		"invite_not_usable",
	);
	await expectError(
		await daveNow.post(paths.acceptInvite(forDave.token)),
		410,
		"invite_not_usable",
	);
	assert.deepEqual(await deliveryIds(daveNow), [first.id]);
	assert.equal((await view(pupa.app, fromAdmin.token)).state, "open");
});

test("two accepts of one invite add the person once", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const shared = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, shared.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const own = await createDelivery(bo.client, { title: "Bo's" });
	const { token } = await invite(bo.client, own.id, ana.user.email);

	const [first, second] = await Promise.all([
		ana.client.post(paths.acceptInvite(token)),
		ana.client.post(paths.acceptInvite(token)),
	]);
	assert.deepEqual([first.status, second.status].sort(), [200, 410]);
	const events = await readEvents(ana.client, own.id, (items) =>
		items.some(
			(event) =>
				event.kind === "member.joined" &&
				event.member.kind === "human" &&
				event.member.userId === ana.user.id,
		),
	);
	assert.equal(
		events.filter(
			(event) =>
				event.kind === "member.joined" &&
				event.member.kind === "human" &&
				event.member.userId === ana.user.id,
		).length,
		1,
	);
});
