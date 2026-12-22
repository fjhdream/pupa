import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "./events.ts";
import { newId } from "./ids.ts";
import { findMentions, parseMentions } from "./mentions.ts";

const member = (handle: string): Member => ({
	id: newId.member(),
	kind: "human",
	handle: Handle.parse(handle),
	displayName: handle,
	userId: newId.user(),
	role: "member",
});

const claude = member("claude");
const ana = member("ana");
const opsBot = member("ops-bot");
const members = [claude, ana, opsBot];

const mentions = (body: string) => parseMentions(body, members);

test("resolves handles to member ids in order of appearance", () => {
	assert.deepEqual(mentions("@ana and @claude, please"), [ana.id, claude.id]);
});

test("matches handles case-insensitively", () => {
	assert.deepEqual(mentions("@Claude and @OPS-BOT"), [claude.id, opsBot.id]);
});

test("lists each member once", () => {
	assert.deepEqual(mentions("@claude @ana @claude"), [claude.id, ana.id]);
});

test("ignores unknown handles", () => {
	assert.deepEqual(mentions("@nobody @claude"), [claude.id]);
});

test("ends a handle at the first character outside the handle charset", () => {
	assert.deepEqual(mentions("@claude帮我看看"), [claude.id]);
	assert.deepEqual(mentions("请@ana看一下"), [ana.id]);
	assert.deepEqual(mentions("(@claude)."), [claude.id]);
});

test("does not read an email address as a mention", () => {
	assert.deepEqual(mentions("mail a@claude.com"), []);
});

test("does not match a longer handle by its prefix", () => {
	assert.deepEqual(mentions("@claudes @anabel"), []);
});

test("locates each mention as written, repeats included", () => {
	const text = "请@Claude看看，@nobody 和 @claude";
	const found = findMentions(text, members).map(({ start, end, member }) => ({
		written: text.slice(start, end),
		id: member.id,
	}));
	assert.deepEqual(found, [
		{ written: "@Claude", id: claude.id },
		{ written: "@claude", id: claude.id },
	]);
});

test("ignores a handle written inside inline code or a fenced block", () => {
	assert.deepEqual(parseMentions("type `@claude` to assign work", members), []);
	assert.deepEqual(
		parseMentions("```\n@claude\n```\nand ``a ` @claude``", members),
		[],
	);
});

test("still reads a mention beside code, and after a backtick that never closes", () => {
	assert.deepEqual(parseMentions("`pnpm test` fails, @claude", members), [
		claude.id,
	]);
	assert.deepEqual(parseMentions("a stray ` then @claude", members), [
		claude.id,
	]);
	assert.deepEqual(parseMentions("`pnpm test`@claude", members), [claude.id]);
});
