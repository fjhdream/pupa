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
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { expectError, startPupa } from "./testing.ts";

const forgedToken = MachineToken.parse(`pmt_${"c".repeat(43)}`);

test("a page or machine older than the server's window is told it is outdated", async (t) => {
	const pupa = await startPupa({
		contract: {
			web: { current: 3, oldest: 2 },
			machine: { current: 3, oldest: 3 },
		},
	});
	t.after(() => pupa.close());
	const asPage = (version?: number) =>
		pupa.app.request(paths.session, {
			headers: version === undefined ? {} : { [contractHeader]: `${version}` },
		});

	await expectError(await asPage(), 426, "client_outdated");
	await expectError(await asPage(1), 426, "client_outdated");
	assert.equal((await asPage(2)).status, 200);
	await expectError(
		await pupa.app.request(
			`${paths.events(newId.delivery())}?${contractQuery}=1`,
		),
		426,
		"client_outdated",
	);

	const asMachine = (version: number) =>
		pupa.app.request(machinePaths.jobs, {
			headers: {
				[contractHeader]: `${version}`,
				authorization: `Bearer ${forgedToken}`,
			},
		});
	await expectError(await asMachine(2), 426, "client_outdated");
	await expectError(await asMachine(3), 401, "unauthenticated");
});

test("today's clients and unversioned ones are both served by default", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	for (const headers of [
		{},
		{ [contractHeader]: `${contractVersion.web}` },
		{ [contractHeader]: `${contractVersion.web + 1}` },
	]) {
		assert.equal(
			(await pupa.app.request(paths.session, { headers })).status,
			200,
		);
	}

	await pupa.app.request(machinePaths.jobs, {
		headers: { authorization: `Bearer ${forgedToken}` },
	});
	assert.ok(
		pupa.logged.some((entry) => entry.event === "machine.contract_missing"),
	);
});
