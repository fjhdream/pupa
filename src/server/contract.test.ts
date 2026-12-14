import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import {
	contractHeader,
	contractQuery,
	contractVersion,
	version,
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { expectError, startPupa } from "./testing.ts";

const forgedToken = MachineToken.parse(`pmt_${"c".repeat(43)}`);

test("a page or machine from a major the server no longer serves is told it is outdated", async (t) => {
	const pupa = await startPupa({
		contract: {
			web: { current: version("3.1.0"), oldestMajor: 2 },
			machine: { current: version("3.1.0"), oldestMajor: 3 },
		},
	});
	t.after(() => pupa.close());
	const asPage = (sent?: string) =>
		pupa.app.request(paths.session, {
			headers: sent === undefined ? {} : { [contractHeader]: sent },
		});

	await expectError(await asPage(), 426, "client_outdated");
	await expectError(await asPage("1.9.9"), 426, "client_outdated");
	assert.equal((await asPage("2.0.0")).status, 200);
	assert.equal((await asPage("3.4.0")).status, 200);
	await expectError(
		await pupa.app.request(
			`${paths.events(newId.delivery())}?${contractQuery}=1.1.0`,
		),
		426,
		"client_outdated",
	);

	const asMachine = (sent: string) =>
		pupa.app.request(machinePaths.jobs, {
			headers: {
				[contractHeader]: sent,
				authorization: `Bearer ${forgedToken}`,
			},
		});
	await expectError(await asMachine("2.9.0"), 426, "client_outdated");
	await expectError(await asMachine("3.0.0"), 401, "unauthenticated");
});

test("today's v2+ clients are served by default and pre-v2 or unversioned ones are outdated", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	for (const headers of [
		{ [contractHeader]: `${contractVersion.web}` },
		{ [contractHeader]: "2.0.0" },
		{ [contractHeader]: "2.99.0" },
		{ [contractHeader]: "3.0.0" },
	]) {
		assert.equal(
			(await pupa.app.request(paths.session, { headers })).status,
			200,
		);
	}
	for (const headers of [{}, { [contractHeader]: "1.99.0" }]) {
		await expectError(
			await pupa.app.request(paths.session, { headers }),
			426,
			"client_outdated",
		);
	}

	await expectError(
		await pupa.app.request(machinePaths.jobs, {
			headers: { authorization: `Bearer ${forgedToken}` },
		}),
		426,
		"client_outdated",
	);
	assert.ok(
		pupa.logged.some((entry) => entry.event === "machine.contract_missing"),
	);
});

test("an artifact download still needs a current contract, and the query alone passes the gate", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const path = paths.downloadArtifact(newId.delivery(), newId.artifact());
	await expectError(await pupa.app.request(path), 426, "client_outdated");
	await expectError(
		await pupa.app.request(`${path}?${contractQuery}=1.0.0`),
		426,
		"client_outdated",
	);
	assert.equal(
		(await pupa.app.request(`${path}?${contractQuery}=${contractVersion.web}`))
			.status,
		401,
	);
	assert.equal(
		(
			await pupa.app.request(path, {
				headers: { [contractHeader]: contractVersion.web },
			})
		).status,
		401,
	);
});
