import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import {
	insertMention,
	mentionQueryAt,
	stillDismissed,
	suggestMembers,
} from "./mention-query.ts";

const human = (handle: string, displayName = handle): Member => ({
	id: newId.member(),
	kind: "human",
	handle: Handle.parse(handle),
	displayName,
	userId: newId.user(),
	role: "member",
});

const agent = (handle: string, displayName = handle): Member => ({
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse(handle),
	displayName,
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
	},
});

const queryAtEnd = (text: string) => mentionQueryAt(text, text.length);

test("opens a query at an @ typed at the start, after a space, or after Chinese text", () => {
	assert.deepEqual(queryAtEnd("@"), { start: 0, end: 1, query: "" });
	assert.deepEqual(queryAtEnd("hi @Cl"), { start: 3, end: 6, query: "cl" });
	assert.deepEqual(queryAtEnd("请@cla"), { start: 1, end: 5, query: "cla" });
});

test("does not open a query inside an email address or after a finished mention", () => {
	assert.equal(queryAtEnd("mail ana@exa"), null);
	assert.equal(queryAtEnd("@claude "), null);
	assert.equal(queryAtEnd("no mention here"), null);
});

test("extends the query over the rest of a handle the caret sits inside", () => {
	assert.deepEqual(mentionQueryAt("@claude 看看", 3), {
		start: 0,
		end: 7,
		query: "cl",
	});
});

test("suggests agents before humans, matched by handle or name prefix, never yourself", () => {
	const me = human("ana", "Ana Lima");
	const bob = human("bob", "Claudia Bob");
	const claude = agent("claude", "Claude");
	const coder = agent("coder", "Code Helper");
	const members = [me, bob, claude, coder];
	assert.deepEqual(suggestMembers([me, agent("ana-pro")], "ana", me.id), []);
	assert.deepEqual(
		suggestMembers(members, "", me.id).map((member) => member.handle),
		["claude", "coder", "bob"],
	);
	assert.deepEqual(
		suggestMembers(members, "cla", me.id).map((member) => member.handle),
		["claude", "bob"],
	);
	assert.deepEqual(suggestMembers(members, "zed", me.id), []);
});

test("replaces the typed query with the handle and one space, caret after it", () => {
	const text = "请 @cl 看看";
	const query = mentionQueryAt(text, 5);
	assert.ok(query !== null);
	assert.deepEqual(insertMention(text, query, "claude"), {
		text: "请 @claude 看看",
		caret: 10,
	});
	const atEnd = queryAtEnd("@");
	assert.ok(atEnd !== null);
	assert.deepEqual(insertMention("@", atEnd, "claude"), {
		text: "@claude ",
		caret: 8,
	});
});

test("a dismissed mention stays dismissed only while it is typed further", () => {
	const dismissed = { start: 4, query: "cl" };

	assert.equal(stillDismissed(queryAtEnd("ask @cl"), dismissed), true);
	assert.equal(stillDismissed(queryAtEnd("ask @cla"), dismissed), true);
	assert.equal(stillDismissed(queryAtEnd("ask @c"), dismissed), false);
	assert.equal(stillDismissed(queryAtEnd("ask @"), dismissed), false);
	assert.equal(stillDismissed(queryAtEnd("ask @re"), dismissed), false);
	assert.equal(stillDismissed(queryAtEnd("tell @cl"), dismissed), false);
	assert.equal(stillDismissed(queryAtEnd("ask "), dismissed), false);
	assert.equal(stillDismissed(queryAtEnd("ask @cl"), null), false);
});

test("an exact handle beats role, display name and prefix matches", () => {
	const exact = human("edit");
	const longer = agent("edit-pro", "Edit");
	assert.deepEqual(suggestMembers([longer, exact], "edit", undefined), [
		exact,
		longer,
	]);
});

test("an indented line does not open the mention menu at a later @", () => {
	const text = "    two 看看@Claude请@Claude";
	assert.equal(mentionQueryAt(text, 11), null);
});

test("code in the markdown parser is also excluded from autocomplete", () => {
	for (const source of [
		"`@edit`",
		"    @edit",
		"~~~js\n@edit\n~~~",
		"\n```\n@edit",
	]) {
		assert.equal(mentionQueryAt(source, source.indexOf("@") + 5), null);
	}
});
