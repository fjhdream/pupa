import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { savedTokenDir, savedTokenFor } from "./saved-token.ts";

const first = MachineToken.parse(`pmt_${"a".repeat(43)}`);
const second = MachineToken.parse(`pmt_${"b".repeat(43)}`);
const entry = fileURLToPath(new URL("./main.ts", import.meta.url));

const realHome = process.env.HOME;
const homes: string[] = [];
beforeEach(() => {
	const home = mkdtempSync(join(tmpdir(), "pupa-saved-token-"));
	homes.push(home);
	process.env.HOME = home;
});
after(() => {
	process.env.HOME = realHome;
	for (const home of homes) {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a saved token is readable only by its user and kept apart per server", () => {
	const app = savedTokenFor("https://app.example.com");
	const other = savedTokenFor("http://127.0.0.1:8787");
	assert.equal(app.read(), undefined);

	app.save(first);
	assert.equal(app.read(), first);
	assert.equal(other.read(), undefined);
	assert.equal(statSync(app.path).mode & 0o777, 0o600);
	assert.equal(statSync(savedTokenDir()).mode & 0o777, 0o700);

	app.save(second);
	assert.equal(app.read(), second);
	assert.equal(readdirSync(savedTokenDir()).length, 1);
});

test("forgetting a rejected token leaves a newer one alone, and a damaged file counts as no token", () => {
	const saved = savedTokenFor("https://app.example.com");
	saved.save(second);
	saved.forget(first);
	assert.equal(saved.read(), second);
	saved.forget(second);
	assert.equal(saved.read(), undefined);

	mkdirSync(dirname(saved.path), { recursive: true });
	writeFileSync(saved.path, "pmt_short\n");
	assert.equal(saved.read(), undefined);
});

test("without a terminal the program signs in with the saved token, and deletes it once the server rejects it", async (t) => {
	const authorizations = new Set<string | undefined>();
	const server = createServer((request, response) => {
		authorizations.add(request.headers.authorization);
		response.writeHead(401, { "content-type": "application/json" });
		response.end(
			JSON.stringify({ error: { code: "unauthenticated", message: "No." } }),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${port}`;
	const saved = savedTokenFor(url);
	saved.save(first);

	const { PUPA_MACHINE_TOKEN: _, ...env } = process.env;
	const program = spawn(process.execPath, [entry, "--server", url], {
		env,
		stdio: ["ignore", "ignore", "pipe"],
	});
	let shown = "";
	program.stderr.on("data", (chunk) => {
		shown += String(chunk);
	});
	const [code] = await once(program, "exit");

	assert.equal(code, 1, shown);
	assert.deepEqual([...authorizations], [`Bearer ${first}`]);
	assert.equal(saved.read(), undefined);
	assert.equal(shown.includes(first), false);
	assert.throws(() => readFileSync(saved.path));
});
