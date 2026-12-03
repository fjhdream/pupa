import assert from "node:assert/strict";
import { test } from "node:test";
import {
	catalog,
	check,
	groups,
	help,
	helpTopic,
	isCommand,
} from "./catalog.ts";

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
	assert.equal(
		check("info", [], { json: true, prod: true, session: "a" }),
		null,
	);
	assert.equal(
		check("info", [], { cdp: "http://127.0.0.1:9222", session: "a" }),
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
	assert.match(text, /help <command>/);
	assert.match(text, /--json/);
	assert.match(text, /--dry-run/);
	assert.match(text, /--prod/);
	assert.match(text, /--cdp <url>/);
});

test("only a command that destroys state accepts --dry-run", () => {
	for (const [name, entry] of Object.entries(catalog)) {
		assert.equal(
			entry.flags.some((flag) => flag === "dry-run"),
			entry.effect === "destroy",
			name,
		);
	}
});

test("help for one command says what to do when it fails", () => {
	const cleanup = helpTopic("cleanup");
	const send = helpTopic("send");
	const group = helpTopic("inspection");
	assert.match(cleanup ?? "", /--dry-run/);
	assert.match(cleanup ?? "", /change nothing/);
	assert.match(send ?? "", /no --dry-run/);
	assert.match(send ?? "", /snapshot/);
	assert.match(group ?? "", /snapshot/);
	assert.equal(helpTopic("nope"), null);
});

test("a missing argument names the help command to run", () => {
	assert.match(check("press", [], {}) ?? "", /pupa-ctl help press/);
	assert.match(
		check("send", ["hi"], { "dry-run": true }) ?? "",
		/does not take --dry-run/,
	);
});
