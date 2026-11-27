import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { EventBody } from "./events.ts";
import {
	machineFixture,
	recordedVersions,
	webFixture,
} from "./fixtures/read.ts";
import { MachineEvent, machineApi } from "./machine-api.ts";
import type { AnyRoute } from "./route.ts";
import {
	type ContractClient,
	contractVersion,
	formatVersion,
	oldestMajor,
	version,
} from "./version.ts";
import { webApi } from "./web-api.ts";

const routeIn = (table: Record<string, AnyRoute>, name: string) => {
	const route = table[name];
	assert.ok(route, `${name} is in a fixture but not in the route table`);
	return route;
};

const readsAll = (
	table: Record<string, AnyRoute>,
	samples: Record<string, unknown[]>,
	schemaOf: (route: AnyRoute) => z.ZodType | undefined,
	where: string,
) => {
	for (const [name, list] of Object.entries(samples)) {
		const schema = schemaOf(routeIn(table, name));
		assert.ok(schema, `${where}: ${name} has samples but no schema`);
		for (const sample of list) {
			const parsed = schema.safeParse(sample);
			assert.ok(
				parsed.success,
				`${where}: ${name} no longer reads a recorded sample. ${parsed.error?.message ?? ""}`,
			);
		}
	}
};

// Samples from every major the server still serves.
const servedVersions = (client: ContractClient) =>
	recordedVersions(client).filter(
		(recorded) => recorded.major >= oldestMajor[client],
	);

const kindsOf = (union: { options: readonly z.ZodObject[] }) =>
	union.options.map((option) => z.string().parse(option.shape.kind?.value));

test("today's server still accepts requests every served page version sent", () => {
	for (const version of servedVersions("web")) {
		readsAll(
			webApi,
			webFixture(version).requests,
			(route) => route.body,
			`web ${formatVersion(version)}`,
		);
	}
});

test("today's page still reads replies and events every served version sent", () => {
	for (const version of servedVersions("web")) {
		const fixture = webFixture(version);
		readsAll(
			webApi,
			fixture.replies,
			(route) => route.reply,
			`web ${formatVersion(version)}`,
		);
		for (const event of fixture.events) {
			assert.ok(
				webApi.events.reply.safeParse(event).success,
				`web ${formatVersion(version)}: an event of kind ${String(event.kind)} no longer reads`,
			);
		}
	}
});

test("today's server and machine still read every recorded machine message", () => {
	for (const version of servedVersions("machine")) {
		const fixture = machineFixture(version);
		readsAll(
			machineApi,
			fixture.requests,
			(route) => route.body,
			`machine ${formatVersion(version)}`,
		);
		for (const frame of fixture.frames) {
			assert.ok(machineApi.jobs.reply.safeParse(frame).success);
		}
	}
});

test("the current version's samples cover every route and every message kind", () => {
	const web = webFixture(version(contractVersion.web));
	const machine = machineFixture(version(contractVersion.machine));
	const missing: string[] = [];
	const tables = [
		["web", webApi, web.requests, web.replies],
		["machine", machineApi, machine.requests, {}],
	] as const;
	for (const [client, table, requests, replies] of tables) {
		for (const [name, route] of Object.entries(table) as [string, AnyRoute][]) {
			if (route.body !== undefined && !(name in requests)) {
				missing.push(`${client} request ${name}`);
			}
			const repliesSomething =
				!route.stream && !(route.reply instanceof z.ZodNull);
			if (client === "web" && repliesSomething && !(name in replies)) {
				missing.push(`${client} reply ${name}`);
			}
		}
	}
	const events = new Set<unknown>(web.events.map((event) => event.kind));
	for (const kind of kindsOf(EventBody)) {
		if (!events.has(kind)) missing.push(`event ${kind}`);
	}
	const frames = new Set<string>(
		machine.frames.map((frame) => MachineEvent.parse(frame).kind),
	);
	for (const kind of kindsOf(MachineEvent)) {
		if (!frames.has(kind)) missing.push(`machine frame ${kind}`);
	}
	assert.deepEqual(
		missing,
		[],
		"Record samples for these with `pnpm contract:record` after raising the contract version.",
	);
});
