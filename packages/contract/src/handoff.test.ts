import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "./events.ts";
import { readHandoff, readHandoffHandle } from "./handoff.ts";
import { newId } from "./ids.ts";
import { defaultClaudePermissions } from "./permissions.ts";

function agent(handle: string): Member {
	return {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse(handle),
		displayName: handle,
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: defaultClaudePermissions,
		},
	};
}
function human(handle: string): Member {
	return {
		id: newId.member(),
		kind: "human",
		handle: Handle.parse(handle),
		displayName: handle,
		userId: newId.user(),
		role: "member",
	};
}

function fenced(payload: string, after = "") {
	return ["Done.", "```pupa-handoff", payload, "```", after].join("\n");
}

test("a terminal pupa-handoff fence names the next agent", () => {
	assert.equal(readHandoffHandle(fenced('{"to":"@bo"}')), "bo");
	assert.equal(readHandoffHandle(fenced('{"to":"BO"}')), "bo");
	assert.equal(readHandoffHandle(fenced('{ "to": "bo" }', "   \n")), "bo");
});

test("a fence hands nothing over unless it closes and ends the reply", () => {
	assert.equal(
		readHandoffHandle(fenced('{"to":"bo"}', "One more thing.")),
		undefined,
	);
	assert.equal(
		readHandoffHandle(["```pupa-handoff", '{"to":"bo"}'].join("\n")),
		undefined,
	);
	assert.equal(readHandoffHandle('{"to":"bo"}'), undefined);
	assert.equal(readHandoffHandle(fenced("to: bo")), undefined);
	assert.equal(readHandoffHandle(fenced('{"to":""}')), undefined);
});

test("the last fence wins, so an example earlier in the reply hands nothing over", () => {
	const reply = [
		"Here is the shape:",
		"```pupa-handoff",
		'{"to":"somebody"}',
		"```",
		"I am handing it to bo.",
		"```pupa-handoff",
		'{"to":"bo"}',
		"```",
	].join("\n");
	assert.equal(readHandoffHandle(reply), "bo");
});

test("a handoff resolves only to another agent of the room", () => {
	const bo = agent("bo");
	const cy = agent("cy");
	const ana = human("ana");
	const members = [ana, bo, cy];
	assert.deepEqual(readHandoff(fenced('{"to":"cy"}'), members, bo.id), {
		to: cy.id,
	});
	assert.equal(readHandoff(fenced('{"to":"bo"}'), members, bo.id), undefined);
	assert.equal(readHandoff(fenced('{"to":"ana"}'), members, bo.id), undefined);
	assert.equal(
		readHandoff(fenced('{"to":"nobody"}'), members, bo.id),
		undefined,
	);
	assert.equal(readHandoff("@cy take it from here", members, bo.id), undefined);
});
