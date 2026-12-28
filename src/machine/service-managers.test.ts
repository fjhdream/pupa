import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { eventually } from "../server/testing.ts";
import { createFakeServiceManager } from "./fake-service-manager.ts";
import { type Installation, serviceName } from "./resident.ts";
import { launchd, systemd } from "./service-managers.ts";

const home = mkdtempSync(join(tmpdir(), "pupa-service-managers-"));
const fake = createFakeServiceManager(home);
process.env.HOME = home;
process.env.PATH = `${fake.bin}${delimiter}${process.env.PATH}`;
delete process.env.XDG_CONFIG_HOME;
after(async () => {
	await fake.stop();
	rmSync(home, { recursive: true, force: true });
});

// Every character that XML, systemd or a shell gives a meaning of its own.
const awkward = `a b & <c> "d" 'e' $HOME ${"$"}{HOME} $$ 50% %h \\n`;

for (const [name, manager] of Object.entries({ launchd, systemd })) {
	test(`${name} starts the program with exactly the recorded words, once, and stops it`, async () => {
		const server = `https://${name}.example.com`;
		const folder = join(home, name, awkward);
		mkdirSync(folder, { recursive: true });
		const program = join(folder, "program");
		const report = join(home, `${name}.json`);
		writeFileSync(
			program,
			`#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(report)}, JSON.stringify(process.argv.slice(2)));
setInterval(() => {}, 1000);
`,
			{ mode: 0o755 },
		);
		const installation: Installation = {
			server,
			launcher: {
				kind: "app",
				executable: program,
				entry: awkward,
				version: "1",
			},
			options: { mounts: [], allowRead: [], allowDomains: [], allowEnv: [] },
		};
		assert.equal(await manager.usable(), true);
		await manager.stop(server);

		await manager.start(installation);
		await eventually(() => {
			try {
				return readFileSync(report, "utf8") !== "";
			} catch {
				return false;
			}
		}, "the program reports its words");
		assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), [
			awkward,
			"--service",
			"--server",
			server,
		]);

		const before = fake.running();
		assert.equal(before.length, 1);
		await manager.start(installation);
		assert.deepEqual(fake.running(), before);

		await manager.stop(server);
		assert.deepEqual(fake.running(), []);
		await manager.start(installation);
		assert.equal(fake.running().length, 1);

		await manager.remove(server);
		await manager.remove(server);
		assert.deepEqual(fake.running(), []);
		assert.equal(fake.unexpected(), "");
	});
}

test("two servers on one host have services of their own", () => {
	const names = ["http://127.0.0.1:8787", "http://127.0.0.1:8788"].map(
		serviceName,
	);
	assert.notEqual(names[0], names[1]);
	for (const name of names) {
		assert.match(name, /^[a-zA-Z0-9.-]+$/);
	}
});
