import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { ContractClient } from "../version.ts";

// Reads the wire samples in src/contract/fixtures. Tests use them to check
// that today's code still reads what earlier versions sent and stored.
const folder = new URL("./", import.meta.url);

const Samples = z.record(z.string(), z.array(z.unknown()));

export const WebFixture = z.object({
	requests: Samples,
	replies: Samples,
	events: z.array(z.record(z.string(), z.unknown())),
});
export const MachineFixture = z.object({
	requests: Samples,
	frames: z.array(z.unknown()),
});

export const recordedVersions = (client: ContractClient): number[] =>
	readdirSync(new URL(`${client}/`, folder))
		.flatMap((name) => {
			const match = /^v(\d+)\.json$/.exec(name);
			return match?.[1] === undefined ? [] : [Number(match[1])];
		})
		.sort((left, right) => left - right);

const read = (client: ContractClient, version: number): unknown =>
	JSON.parse(
		readFileSync(new URL(`${client}/v${version}.json`, folder), "utf8"),
	);

export const webFixture = (version: number) =>
	WebFixture.parse(read("web", version));

export const machineFixture = (version: number) =>
	MachineFixture.parse(read("machine", version));
