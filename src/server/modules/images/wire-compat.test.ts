import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { ImageId, newId } from "../../../../packages/contract/src/ids.ts";
import {
	ImageMediaType,
	imageLimits,
	imageNameHeader,
} from "../../../../packages/contract/src/images.ts";
import {
	MachinePullResponse,
	machinePaths,
} from "../../../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	paths,
	UploadedImage,
} from "../../../../packages/contract/src/web-api.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	readEvents,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../../testing.ts";
import { sha256OfBytes } from "./images.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

// Exact MessageImage schema shipped by web 2.3 and machine 2.1 (.strict() with
// only id, name, mediaType, bytes).
const legacyStrictMessageImage = z
	.object({
		id: ImageId,
		name: z.string().trim().min(1).max(120),
		mediaType: ImageMediaType,
		bytes: z.number().int().positive().max(imageLimits.maxBytes),
	})
	.strict();

test("MessageImage wire shape stays strict-compatible for web 2.3 and machine 2.1 while machine 2.2 receives imageHashes", async (t) => {
	const pupa = await startPupa({ dataDir: tempDir() });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	const pdfBytes = Buffer.from("%PDF-1.7\nEarlier history document");
	const pdfRes = await pupa.app.request(paths.uploadImage(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[imageNameHeader]: encodeURIComponent("earlier.pdf"),
		},
		body: pdfBytes,
	});
	assert.equal(pdfRes.status, 201);
	const pdf = UploadedImage.parse(await pdfRes.json()).image;
	assert.equal("sha256" in pdf, false);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "先放一份 PDF",
				images: [pdf.id],
			})
		).status,
		201,
	);

	// web 2.3 client uploads an ordinary PNG image; response must satisfy .strict()
	const uploadedPngRes = await pupa.app.request(
		paths.uploadImage(delivery.id),
		{
			method: "POST",
			headers: {
				cookie: ana.client.cookie ?? "",
				[contractHeader]: "2.3.0",
				"content-type": "image/png",
				[imageNameHeader]: encodeURIComponent("legacy-client.png"),
			},
			body: png,
		},
	);
	assert.equal(uploadedPngRes.status, 201);
	const rawUploaded = (await uploadedPngRes.json()) as { image: unknown };
	const parsedLegacyImg = legacyStrictMessageImage.parse(rawUploaded.image);
	assert.equal(parsedLegacyImg.name, "legacy-client.png");

	// Connect an older machine (contract 2.1.0) and a newer machine (contract 2.2.0)
	const oldMachine = await createMachine(ana.client, "OldMac");
	const newMachine = await createMachine(ana.client, "NewMac");
	const oldConn = newId.machineConnection();
	const newConn = newId.machineConnection();
	const registerMachine = async (
		token: string,
		connectionId: string,
		contract: string,
	) => {
		const hb = await pupa.app.request(machinePaths.heartbeat, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				[contractHeader]: contract,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				connectionId,
				register: true,
				contractVersion: contract,
				programs: readyReport(),
				activeRuns: [],
			}),
		});
		assert.equal(hb.status, 200);
	};
	await registerMachine(oldMachine.token, oldConn, "2.1.0");
	await registerMachine(newMachine.token, newConn, contractVersion.machine);

	await addAgent(
		ana.client,
		delivery.id,
		"old-claude",
		{
			kind: "machine",
			machineId: oldMachine.machine.id,
			acceptsRoomCommands: true,
		},
		{ runner: "claude-code", model: "claude-sonnet-5-5", displayName: "Old" },
	);
	await addAgent(
		ana.client,
		delivery.id,
		"new-claude",
		{
			kind: "machine",
			machineId: newMachine.machine.id,
			acceptsRoomCommands: true,
		},
		{ runner: "claude-code", model: "claude-sonnet-5-5", displayName: "New" },
	);

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@old-claude @new-claude 看这张图",
				images: [parsedLegacyImg.id],
			})
		).status,
		201,
	);

	// Timeline message.posted event for the PNG must also match web 2.3 .strict()
	const events = await readEvents(ana.client, delivery.id, (list) =>
		list.some(
			(ev) =>
				ev.kind === "message.posted" &&
				ev.message.images?.some((img) => img.id === parsedLegacyImg.id),
		),
	);
	const posted = events.find(
		(ev) =>
			ev.kind === "message.posted" &&
			ev.message.images?.some((img) => img.id === parsedLegacyImg.id),
	);
	assert.ok(posted && posted.kind === "message.posted");
	legacyStrictMessageImage.parse(posted.message.images?.[0]);

	const pullFor = async (
		token: string,
		connectionId: string,
		contract: string,
	) => {
		const res = await pupa.app.request(machinePaths.pull, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				[contractHeader]: contract,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				connectionId,
				freeSlots: 1,
				waitMs: 200,
			}),
		});
		assert.equal(res.status, 200);
		return res.json() as Promise<unknown>;
	};

	const oldPull = MachinePullResponse.parse(
		await pullFor(oldMachine.token, oldConn, "2.1.0"),
	);
	assert.equal(oldPull.jobs.length, 1);
	const oldJob = oldPull.jobs[0];
	assert.ok(oldJob);
	assert.equal(oldJob.images?.length, 1);
	legacyStrictMessageImage.parse(oldJob.images?.[0]);
	assert.equal(oldJob.historyImages, undefined);
	assert.equal(oldJob.imageHashes, undefined);

	const newPull = MachinePullResponse.parse(
		await pullFor(newMachine.token, newConn, contractVersion.machine),
	);
	assert.equal(newPull.jobs.length, 1);
	const newJob = newPull.jobs[0];
	assert.ok(newJob);
	assert.equal(newJob.images?.length, 1);
	legacyStrictMessageImage.parse(newJob.images?.[0]);
	assert.equal(newJob.historyImages?.length, 1);
	assert.equal(newJob.historyImages?.[0]?.id, pdf.id);
	assert.equal(newJob.imageHashes?.[parsedLegacyImg.id], sha256OfBytes(png));
	assert.equal(newJob.imageHashes?.[pdf.id], sha256OfBytes(pdfBytes));
});
