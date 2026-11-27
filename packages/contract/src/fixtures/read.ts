import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import {
	type ContractClient,
	compareVersions,
	type Version,
} from "../version.ts";

// Reads the wire samples in this folder. Tests use them to check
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

// Samples are kept per MAJOR.MINOR, in <major>.<minor>.json. A patch sends
// nothing new over the wire, so it needs no samples of its own.
export const fixtureName = ({ major, minor }: Version) =>
	`${major}.${minor}.json`;

export const recordedVersions = (client: ContractClient): Version[] =>
	readdirSync(new URL(`${client}/`, folder))
		.flatMap((name) => {
			const match = /^(\d+)\.(\d+)\.json$/.exec(name);
			return match === null
				? []
				: [{ major: Number(match[1]), minor: Number(match[2]), patch: 0 }];
		})
		.sort(compareVersions);

const read = (client: ContractClient, version: Version): unknown =>
	JSON.parse(
		readFileSync(new URL(`${client}/${fixtureName(version)}`, folder), "utf8"),
	);

export const webFixture = (version: Version) =>
	WebFixture.parse(read("web", version));

export const machineFixture = (version: Version) =>
	MachineFixture.parse(read("machine", version));
