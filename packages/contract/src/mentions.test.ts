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

test("finds mentions in the longest message, however deep its Markdown nests", () => {
	const indented = Array.from(
		{ length: 14 },
		(_, step) => `${" ".repeat(180 * step)}${"- ".repeat(90)}a`,
	).join("\n");
	const bodies = [
		"- ".repeat(9_990),
		"1. ".repeat(6_660),
		"> ".repeat(9_990),
		"> - 1. ".repeat(2_850),
		`${indented}\n\n`,
		`${"*a **b ".repeat(1_425)}${"c** d* ".repeat(1_425)}`,
		`${"![a ".repeat(2_490)}${"](b)".repeat(2_490)} `,
	];
	for (const body of bodies) {
		const startedAt = performance.now();
		const name = body.slice(0, 12);
		assert.deepEqual(mentions(`${body}@claude`), [claude.id], name);
		// It took 3 to 20 seconds, or ran out of stack.
		assert.ok(performance.now() - startedAt < 1_500, name);
	}
});

test("still reads code in Markdown that nests 100 levels", () => {
	assert.deepEqual(mentions(`${"> ".repeat(100)}\`@claude\` @ana`), [ana.id]);
});
