import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { imageNameHeader } from "../../../../packages/contract/src/images.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	MachineList,
	paths,
	UploadedImage,
} from "../../../../packages/contract/src/web-api.ts";
import { runMachine } from "../../../machine/run-machine.ts";
import type { AgentRunner, RunRequest } from "../../../runtime/runner.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	eventually,
	json,
	listen,
	quietLog,
	readEvents,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../../testing.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const sawBytes = (request: RunRequest) => {
	const image = request.images?.[0];
	assert.ok(image);
	assert.equal(image.name, "点.png");
	assert.equal(readFileSync(image.path).equals(png), true);
	assert.equal(request.prompt.includes(image.path), false);
	assert.equal(request.prompt.includes(png.toString("base64")), false);
};

test("a server-hosted run receives the original image and not a path in the prompt", async (t) => {
	const seen: RunRequest[] = [];
	const runner: AgentRunner = async (request) => {
		sawBytes(request);
		seen.push(request);
		return { reply: "看到了" };
	};
	const pupa = await startPupa({ runner });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	await addAgent(ana.client, delivery.id, "claude");
	const uploaded = await pupa.app.request(paths.uploadImage(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "image/png",
			[imageNameHeader]: encodeURIComponent("点.png"),
		},
		body: png,
	});
	const { image } = UploadedImage.parse(await json(uploaded));
	const posted = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude 看这张",
		images: [image.id],
	});
	assert.equal(posted.status, 201);
	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some((event) => event.kind === "run.finished"),
	);
	const finished = events.find((event) => event.kind === "run.finished");
	assert.equal(finished?.kind, "run.finished");
	if (finished?.kind !== "run.finished") return;
	assert.equal(
		finished.outcome.kind,
		"succeeded",
		JSON.stringify(finished.outcome),
	);
	assert.equal(seen.length, 1);
});

test("a machine runner downloads the original bytes before it starts", async (t) => {
	const pupa = await startPupa({
		runner: async () => {
			throw new Error("This agent must not run on the server.");
		},
	});
	const server = await listen(pupa.app);
	const stops: Array<() => Promise<void>> = [];
	t.after(async () => {
		await Promise.all(stops.map((stop) => stop()));
		server.close();
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "笔记本");
	const seen: RunRequest[] = [];
	const runner: AgentRunner = async (request) => {
		sawBytes(request);
		seen.push(request);
		return { reply: "机器看到了" };
	};
	const stopping = new AbortController();
	const running = runMachine({
		serverUrl: server.url,
		token: created.token,
		workspacesRoot: tempDir(),
		runners: { "claude-code": runner },
		log: quietLog,
		signal: stopping.signal,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		childrenDir: tempDir(),
	});
	stops.push(async () => {
		stopping.abort();
		await running.catch(() => {});
	});
	await eventually(async () => {
		const listed = MachineList.parse(
			await json(await ana.client.get(paths.machines)),
		);
		const machine = listed.machines.find(
			(candidate) => candidate.id === created.machine.id,
		);
		return (
			machine?.online === true &&
			machine.programs["claude-code"].state === "ready"
		);
	}, "the machine is online and ready");
	await addAgent(
		ana.client,
		delivery.id,
		"claude",
		{
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		{ displayName: "Claude" },
	);
	const uploaded = await pupa.app.request(paths.uploadImage(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "image/png",
			[imageNameHeader]: encodeURIComponent("点.png"),
		},
		body: png,
	});
	const { image } = UploadedImage.parse(await json(uploaded));
	const posted = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude 看这张",
		images: [image.id],
	});
	assert.equal(posted.status, 201, await posted.clone().text());
	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some((event) => event.kind === "run.finished"),
	);
	const finished = events.find((event) => event.kind === "run.finished");
	assert.equal(finished?.kind, "run.finished");
	if (finished?.kind !== "run.finished") return;
	assert.equal(
		finished.outcome.kind,
		"succeeded",
		JSON.stringify(finished.outcome),
	);
	assert.equal(seen.length, 1);
});

test("a server-hosted Claude run receives PDF and text attachments natively staged", async (t) => {
	const pdf = Buffer.from("%PDF-1.7\n%sample");
	const note = Buffer.from("# Plan\nShip multimodal.\n", "utf8");
	const seen: RunRequest[] = [];
	const runner: AgentRunner = async (request) => {
		seen.push(request);
		assert.equal(request.images?.length, 2);
		assert.equal(request.images?.[0]?.mediaType, "application/pdf");
		assert.equal(
			readFileSync(request.images?.[0]?.path ?? "").equals(pdf),
			true,
		);
		assert.equal(request.images?.[1]?.mediaType, "text/markdown");
		assert.equal(
			readFileSync(request.images?.[1]?.path ?? "", "utf8"),
			note.toString("utf8"),
		);
		return { reply: "已读 PDF 和 Markdown" };
	};
	const pupa = await startPupa({ runner });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	await addAgent(ana.client, delivery.id, "claude");
	const upPdf = UploadedImage.parse(
		await json(
			await pupa.app.request(paths.uploadImage(delivery.id), {
				method: "POST",
				headers: {
					cookie: ana.client.cookie ?? "",
					[contractHeader]: contractVersion.web,
					"content-type": "application/pdf",
					[imageNameHeader]: encodeURIComponent("spec.pdf"),
				},
				body: pdf,
			}),
		),
	);
	const upMd = UploadedImage.parse(
		await json(
			await pupa.app.request(paths.uploadImage(delivery.id), {
				method: "POST",
				headers: {
					cookie: ana.client.cookie ?? "",
					[contractHeader]: contractVersion.web,
					"content-type": "text/markdown",
					[imageNameHeader]: encodeURIComponent("plan.md"),
				},
				body: note,
			}),
		),
	);
	const posted = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude 看这两个文件",
		images: [upPdf.image.id, upMd.image.id],
	});
	assert.equal(posted.status, 201);
	const events = await readEvents(ana.client, delivery.id, (list) =>
		list.some((event) => event.kind === "run.finished"),
	);
	const finished = events.find((event) => event.kind === "run.finished");
	assert.equal(finished?.kind, "run.finished");
	if (finished?.kind !== "run.finished") return;
	assert.equal(finished.outcome.kind, "succeeded");
	assert.equal(seen.length, 1);
});
