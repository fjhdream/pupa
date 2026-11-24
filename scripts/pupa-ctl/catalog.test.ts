import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog, check, groups, help, isCommand } from "./catalog.ts";

test("a command rejects the wrong number of arguments with its usage", () => {
	assert.equal(check("press", ["Enter"], {}), null);
	assert.match(check("press", [], {}) ?? "", /usage: pupa-ctl press <key>/);
	assert.match(check("home", ["extra"], {}) ?? "", /usage: pupa-ctl home/);
});

test("a command rejects a flag it does not take, and accepts session flags", () => {
	assert.equal(
		check("send", ["hi"], { wait: true, session: "a", live: true }),
		null,
	);
	assert.match(check("home", [], { wait: true }) ?? "", /does not take --wait/);
});

test("help lists every command under its group", () => {
	const text = help();

	for (const group of groups) assert.ok(text.includes(group));
	for (const [name, entry] of Object.entries(catalog)) {
		assert.ok(isCommand(name));
		assert.ok(text.includes(entry.usage), entry.usage);
	}
});
