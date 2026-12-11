import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { Handle, type Member } from "./events.ts";
import { MemberId, UserId } from "./ids.ts";
import { findMentions, parseMentions } from "./mentions.ts";
import { pbtOptions } from "./pbt.ts";

const detSuffix = (n: number) => n.toString(36).padStart(16, "0");

const makeMember = (handle: string, index: number): Member => ({
	id: MemberId.parse(`mem_${detSuffix(index)}`),
	kind: "human",
	handle: Handle.parse(handle),
	displayName: handle,
	userId: UserId.parse(`usr_${detSuffix(index)}`),
	role: "member",
});

const membersFromHandles = (handles: readonly string[]): readonly Member[] =>
	handles.map((handle, index) => makeMember(handle, index + 1));

const sampleHandles = ["claude", "ana", "ops-bot"] as const;
const sampleMembers = membersFromHandles(sampleHandles);

const handleFirstChar = fc.constantFrom(
	..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
);
const handleRestChar = fc.constantFrom(
	..."abcdefghijklmnopqrstuvwxyz0123456789_-".split(""),
);
const arbHandle = fc
	.tuple(
		handleFirstChar,
		fc.array(handleRestChar, { minLength: 0, maxLength: 8 }),
	)
	.map(([first, rest]) => `${first}${rest.join("")}`);
const arbHandles = fc.uniqueArray(arbHandle, { minLength: 1, maxLength: 5 });

const applyCaseMask = (handle: string, mask: number): string =>
	handle
		.split("")
		.map((ch, i) => ((mask >> (i % 16)) & 1 ? ch.toUpperCase() : ch))
		.join("");

const safeWord = fc.constantFrom(
	"hello",
	"please",
	"check",
	"请",
	"看看",
	"and",
	"done",
	"(",
	")",
	"。",
	"，",
	":",
);
const boundaryBefore = fc.constantFrom("", " ", "\n", "(", "请", "，", ":");
const boundaryAfter = fc.constantFrom("", " ", "\n", ")", "。", "，", "!", "?");
const emailPrefixChar = fc.constantFrom("a", "Z", "0", "_", ".", "+", "-");
const handleExtChar = fc.constantFrom("a", "s", "9", "_", "-");

const swapAsciiCase = (text: string): string =>
	text
		.split("")
		.map((ch) => {
			if (ch >= "a" && ch <= "z") return ch.toUpperCase();
			if (ch >= "A" && ch <= "Z") return ch.toLowerCase();
			return ch;
		})
		.join("");

type MixedToken =
	| { kind: "word"; word: string }
	| { kind: "mention"; idx: number; caseMask: number }
	| { kind: "unknown"; handle: string }
	| { kind: "email"; prefix: string; idx: number }
	| { kind: "extended"; idx: number; ext: string }
	| { kind: "code"; idx: number }
	| { kind: "stray" };

const arbMixedToken: fc.Arbitrary<MixedToken> = fc.oneof(
	{
		weight: 3,
		arbitrary: safeWord.map((word): MixedToken => ({ kind: "word", word })),
	},
	{
		weight: 3,
		arbitrary: fc
			.tuple(fc.nat(10), fc.nat(0xffff))
			.map(
				([idx, caseMask]): MixedToken => ({ kind: "mention", idx, caseMask }),
			),
	},
	{
		weight: 2,
		arbitrary: arbHandle.map(
			(handle): MixedToken => ({ kind: "unknown", handle }),
		),
	},
	{
		weight: 2,
		arbitrary: fc
			.tuple(emailPrefixChar, fc.nat(10))
			.map(([prefix, idx]): MixedToken => ({ kind: "email", prefix, idx })),
	},
	{
		weight: 2,
		arbitrary: fc
			.tuple(fc.nat(10), handleExtChar)
			.map(([idx, ext]): MixedToken => ({ kind: "extended", idx, ext })),
	},
	{
		weight: 2,
		arbitrary: fc.nat(10).map((idx): MixedToken => ({ kind: "code", idx })),
	},
	{ weight: 1, arbitrary: fc.constant<MixedToken>({ kind: "stray" }) },
);

const renderMixedTokens = (
	handles: readonly string[],
	tokens: readonly MixedToken[],
): string => {
	const handleSet = new Set(handles);
	const pick = (idx: number) => handles[idx % handles.length] ?? "a";
	return tokens
		.map((token) => {
			switch (token.kind) {
				case "word":
					return token.word;
				case "mention":
					return `@${applyCaseMask(pick(token.idx), token.caseMask)}`;
				case "unknown":
					return handleSet.has(token.handle)
						? `@${token.handle}z`
						: `@${token.handle}`;
				case "email":
					return `${token.prefix}@${pick(token.idx)}.com`;
				case "extended": {
					const h = pick(token.idx);
					return handleSet.has(`${h}${token.ext}`) ? "ok" : `@${h}${token.ext}`;
				}
				case "code":
					return `\`@${pick(token.idx)}\``;
				case "stray":
					return "a stray ` ";
				default: {
					const _exhaustive: never = token;
					return _exhaustive;
				}
			}
		})
		.join(" ");
};

const assertStructuralInvariants = (
	text: string,
	members: readonly Member[],
) => {
	const memberIds = new Set(members.map((m) => m.id));
	const found = findMentions(text, members);
	const parsed = parseMentions(text, members);

	for (let i = 0; i < found.length; i += 1) {
		const cur = found[i];
		assert.ok(cur !== undefined);
		assert.ok(cur.start >= 0 && cur.start < cur.end && cur.end <= text.length);
		assert.ok(memberIds.has(cur.member.id));
		assert.equal(
			text.slice(cur.start, cur.end).toLowerCase(),
			`@${cur.member.handle}`,
		);
		if (cur.start > 0) {
			assert.equal(/[A-Za-z0-9_.+-]/.test(text[cur.start - 1] ?? ""), false);
		}
		if (cur.end < text.length) {
			assert.equal(/[a-z0-9_-]/i.test(text[cur.end] ?? ""), false);
		}
		if (i > 0) {
			const prev = found[i - 1];
			assert.ok(prev !== undefined && prev.end <= cur.start);
		}
	}

	assert.deepEqual(parsed, [...new Set(found.map((m) => m.member.id))]);
	assert.deepEqual(
		findMentions(swapAsciiCase(text), members).map((m) => [
			m.start,
			m.end,
			m.member.id,
		]),
		found.map((m) => [m.start, m.end, m.member.id]),
	);
};

test("PBT: findMentions and parseMentions satisfy offset, uniqueness, case, and boundary invariants", () => {
	fc.assert(
		fc.property(
			arbHandles,
			fc.array(arbMixedToken, { minLength: 1, maxLength: 12 }),
			(handles, tokens) => {
				assertStructuralInvariants(
					renderMixedTokens(handles, tokens),
					membersFromHandles(handles),
				);
			},
		),
		pbtOptions<[string[], MixedToken[]]>("mentions/structural-invariants", {
			runs: 150,
			examples: [
				[
					[...sampleHandles],
					[
						{ kind: "mention", idx: 1, caseMask: 0 },
						{ kind: "word", word: "and" },
						{ kind: "mention", idx: 0, caseMask: 0 },
					],
				],
				[
					[...sampleHandles],
					[
						{ kind: "email", prefix: "a", idx: 0 },
						{ kind: "extended", idx: 0, ext: "s" },
						{ kind: "mention", idx: 2, caseMask: 0xffff },
					],
				],
			],
		}),
	);

	for (const text of [
		"@ana and @claude, please",
		"@Claude and @OPS-BOT",
		"@claude @ana @claude",
		"@claude帮我看看 请@ana看一下 (@claude).",
		"mail a@claude.com @claudes @anabel",
		"请@Claude看看，@nobody 和 @claude",
	]) {
		assertStructuralInvariants(text, sampleMembers);
	}
});

type BasicSegment =
	| { kind: "inline1"; pre: string; idx: number; caseMask: number }
	| {
			kind: "inline2";
			pre: string;
			innerTick: boolean;
			idx: number;
			caseMask: number;
	  }
	| { kind: "fence"; lang: string; idx: number; caseMask: number }
	| { kind: "mention"; idx: number; caseMask: number }
	| { kind: "plain"; before: string; word: string; after: string };

const arbBasicSegment: fc.Arbitrary<BasicSegment> = fc.oneof(
	{
		weight: 3,
		arbitrary: fc.tuple(safeWord, fc.nat(10), fc.nat(0xffff)).map(
			([pre, idx, caseMask]): BasicSegment => ({
				kind: "inline1",
				pre,
				idx,
				caseMask,
			}),
		),
	},
	{
		weight: 2,
		arbitrary: fc.tuple(safeWord, fc.boolean(), fc.nat(10), fc.nat(0xffff)).map(
			([pre, innerTick, idx, caseMask]): BasicSegment => ({
				kind: "inline2",
				pre,
				innerTick,
				idx,
				caseMask,
			}),
		),
	},
	{
		weight: 2,
		arbitrary: fc
			.tuple(fc.constantFrom("", "ts", "md", "sh"), fc.nat(10), fc.nat(0xffff))
			.map(
				([lang, idx, caseMask]): BasicSegment => ({
					kind: "fence",
					lang,
					idx,
					caseMask,
				}),
			),
	},
	{
		weight: 3,
		arbitrary: fc
			.tuple(fc.nat(10), fc.nat(0xffff))
			.map(
				([idx, caseMask]): BasicSegment => ({ kind: "mention", idx, caseMask }),
			),
	},
	{
		weight: 2,
		arbitrary: fc.tuple(boundaryBefore, safeWord, boundaryAfter).map(
			([before, word, after]): BasicSegment => ({
				kind: "plain",
				before,
				word,
				after,
			}),
		),
	},
);

const overlaps = (
	a: { start: number; end: number },
	b: { start: number; end: number },
) => a.start < b.end && b.start < a.end;

test("PBT (b0b18ee): handles inside basic inline code spans and backtick fences are never parsed as mentions", () => {
	fc.assert(
		fc.property(
			arbHandles,
			fc.array(arbBasicSegment, { minLength: 1, maxLength: 8 }),
			(handles, segments) => {
				const members = membersFromHandles(handles);
				let body = "";
				const codeRanges: { start: number; end: number }[] = [];
				const expected: { start: number; end: number; member: Member }[] = [];

				for (let i = 0; i < segments.length; i += 1) {
					const seg = segments[i];
					assert.ok(seg !== undefined);
					if (i > 0) body += " ";
					const start = body.length;
					if (seg.kind === "plain") {
						body += `${seg.before}${seg.word}${seg.after}`;
					} else if (seg.kind === "mention") {
						const m = members[seg.idx % members.length];
						assert.ok(m !== undefined);
						body += `@${applyCaseMask(m.handle, seg.caseMask)}`;
						expected.push({ start, end: body.length, member: m });
					} else {
						const m = members[seg.idx % members.length];
						assert.ok(m !== undefined);
						const written = applyCaseMask(m.handle, seg.caseMask);
						if (seg.kind === "inline1") {
							body += `\`${seg.pre} @${written}\``;
						} else if (seg.kind === "inline2") {
							body += `\`\`${seg.pre}${seg.innerTick ? " ` " : " "}@${written}\`\``;
						} else {
							body += `\n\`\`\`${seg.lang}\n@${written}\n\`\`\`\n`;
						}
						codeRanges.push({ start, end: body.length });
					}
				}

				const found = findMentions(body, members);
				const parsed = parseMentions(body, members);

				for (const m of found) {
					for (const range of codeRanges) {
						assert.equal(overlaps(m, range), false);
					}
					assert.equal(
						body.slice(m.start, m.end).toLowerCase(),
						`@${m.member.handle}`,
					);
				}

				assert.deepEqual(
					found.map((m) => [m.start, m.end, m.member.id]),
					expected.map((m) => [m.start, m.end, m.member.id]),
				);
				assert.deepEqual(parsed, [
					...new Set(expected.map((m) => m.member.id)),
				]);
			},
		),
		pbtOptions<[string[], BasicSegment[]]>(
			"mentions/b0b18ee-basic-code-blanking",
			{
				runs: 150,
				examples: [
					[
						[...sampleHandles],
						[
							{ kind: "plain", before: "", word: "type", after: "" },
							{ kind: "inline1", pre: "", idx: 0, caseMask: 0 },
						],
					],
					[
						[...sampleHandles],
						[
							{ kind: "fence", lang: "", idx: 0, caseMask: 0 },
							{
								kind: "inline2",
								pre: "a",
								innerTick: true,
								idx: 0,
								caseMask: 0,
							},
						],
					],
					[
						[...sampleHandles],
						[
							{ kind: "inline1", pre: "pnpm", idx: 1, caseMask: 0 },
							{ kind: "mention", idx: 0, caseMask: 0 },
						],
					],
				],
			},
		),
	);

	assert.deepEqual(
		parseMentions("type `@claude` to assign work", sampleMembers),
		[],
	);
	assert.deepEqual(
		parseMentions("```\n@claude\n```\nand ``a ` @claude``", sampleMembers),
		[],
	);
	assert.deepEqual(parseMentions("`pnpm test` fails, @claude", sampleMembers), [
		sampleMembers[0]?.id,
	]);
	assert.deepEqual(parseMentions("a stray ` then @claude", sampleMembers), [
		sampleMembers[0]?.id,
	]);
});

test("PBT (b0b18ee): CommonMark inline code spans with non-matching inner backtick runs never leak mentions", () => {
	// CommonMark §6.1: a code span opened by N backticks closes ONLY at a run
	// of exact length N (never at a run of length M !== N), and a stray single
	// backtick must not pair with a multi-backtick opening delimiter.
	fc.assert(
		fc.property(
			arbHandles,
			fc.nat(10),
			fc.integer({ min: 1, max: 3 }),
			fc.integer({ min: 1, max: 3 }),
			fc.boolean(),
			(handles, idx, delimLen, innerLen, strayPrefix) => {
				fc.pre(innerLen !== delimLen);
				const members = membersFromHandles(handles);
				const target = members[idx % members.length];
				assert.ok(target !== undefined);
				const delim = "`".repeat(delimLen);
				const inner = "`".repeat(innerLen);
				const prefix =
					strayPrefix && delimLen > 1 && innerLen !== 1 ? "stray ` " : "";
				const body = `${prefix}${delim}a ${inner} @${target.handle}${delim}`;

				assert.deepEqual(
					findMentions(body, members),
					[],
					`Leaked mention inside valid CommonMark inline code: ${JSON.stringify(body)}`,
				);
				assert.deepEqual(parseMentions(body, members), []);
			},
		),
		pbtOptions<[string[], number, number, number, boolean]>(
			"mentions/b0b18ee-commonmark-inline-code-delimiters",
			{
				runs: 150,
				examples: [
					// Historical b0b18ee passing repro: ``a ` @claude`` (delimLen=2, innerLen=1)
					[[...sampleHandles], 0, 2, 1, false],
				],
			},
		),
	);
});

test("PBT (b0b18ee): closed CommonMark fenced code blocks (backtick fences with mid-line ticks and tilde fences) never leak mentions", () => {
	type FenceCase =
		| { kind: "plain-backtick"; lang: string; fenceLen: number }
		| { kind: "midline-ticks"; lang: string; fenceLen: number }
		| { kind: "tilde"; lang: string; fenceLen: number };

	const arbFenceCase: fc.Arbitrary<FenceCase> = fc.oneof(
		fc
			.tuple(fc.constantFrom("", "ts", "md"), fc.integer({ min: 3, max: 4 }))
			.map(
				([lang, fenceLen]): FenceCase => ({
					kind: "plain-backtick",
					lang,
					fenceLen,
				}),
			),
		fc
			.tuple(fc.constantFrom("", "ts", "md"), fc.integer({ min: 3, max: 4 }))
			.map(
				([lang, fenceLen]): FenceCase => ({
					kind: "midline-ticks",
					lang,
					fenceLen,
				}),
			),
		fc
			.tuple(fc.constantFrom("", "sh", "txt"), fc.integer({ min: 3, max: 4 }))
			.map(
				([lang, fenceLen]): FenceCase => ({ kind: "tilde", lang, fenceLen }),
			),
	);

	fc.assert(
		fc.property(
			arbHandles,
			fc.nat(10),
			arbFenceCase,
			(handles, idx, fcCase) => {
				const members = membersFromHandles(handles);
				const target = members[idx % members.length];
				assert.ok(target !== undefined);

				let body: string;
				if (fcCase.kind === "plain-backtick") {
					const fence = "`".repeat(fcCase.fenceLen);
					body = `${fence}${fcCase.lang}\n@${target.handle}\n${fence}`;
				} else if (fcCase.kind === "midline-ticks") {
					const fence = "`".repeat(fcCase.fenceLen);
					// CommonMark §4.5: mid-line backticks are NOT a closing fence.
					body = `${fence}${fcCase.lang}\nx ${fence} y\n@${target.handle}\n${fence}`;
				} else {
					const fence = "~".repeat(fcCase.fenceLen);
					body = `${fence}${fcCase.lang}\n@${target.handle}\n${fence}`;
				}

				assert.deepEqual(
					findMentions(body, members),
					[],
					`Leaked mention inside closed CommonMark fenced code block: ${JSON.stringify(body)}`,
				);
				assert.deepEqual(parseMentions(body, members), []);
			},
		),
		pbtOptions<[string[], number, FenceCase]>(
			"mentions/b0b18ee-commonmark-fenced-code-blocks",
			{
				runs: 150,
				examples: [
					// Historical b0b18ee passing repro: ```\n@claude\n```
					[
						[...sampleHandles],
						0,
						{ kind: "plain-backtick", lang: "", fenceLen: 3 },
					],
				],
			},
		),
	);
});

test("PBT (b0b18ee): fenced code blocks inside arbitrary nested lists and blockquotes mask inner handles without swallowing trailing mentions", () => {
	type FrameKind = "ul" | "ol1" | "ol10" | "bq";
	type ContainerCase = {
		frames: FrameKind[];
		fenceChar: "`" | "~";
		fenceLen: number;
		closed: boolean;
		continued: boolean;
	};

	const openPrefixOf = (k: FrameKind) =>
		k === "ul" ? "- " : k === "ol1" ? "1. " : k === "ol10" ? "10. " : "> ";
	const contPrefixOf = (k: FrameKind) =>
		k === "ul" ? "  " : k === "ol1" ? "   " : k === "ol10" ? "    " : "> ";

	const arbContainerCase: fc.Arbitrary<ContainerCase> = fc.record({
		frames: fc.array(
			fc.constantFrom(
				"ul" as const,
				"ol1" as const,
				"ol10" as const,
				"bq" as const,
			),
			{ minLength: 1, maxLength: 3 },
		),
		fenceChar: fc.constantFrom("`" as const, "~" as const),
		fenceLen: fc.integer({ min: 3, max: 4 }),
		closed: fc.boolean(),
		continued: fc.boolean(),
	});

	fc.assert(
		fc.property(
			arbHandles.filter((h) => h.length >= 2),
			arbContainerCase,
			(handles, c) => {
				const members = membersFromHandles(handles);
				const inner = members[0];
				const outer = members[1];
				assert.ok(inner !== undefined && outer !== undefined);
				const fence = c.fenceChar.repeat(c.fenceLen);
				const openPrefix = c.frames.map(openPrefixOf).join("");
				const contPrefix = c.frames.map(contPrefixOf).join("");
				const outerPrefix = c.frames.slice(0, -1).map(contPrefixOf).join("");
				const lines = c.continued
					? [
							`${openPrefix}item`,
							`${contPrefix}`,
							`${contPrefix}${fence}`,
							`${contPrefix}@${inner.handle}`,
							...(c.closed
								? [`${contPrefix}${fence}`, "", `@${outer.handle}`]
								: [`${outerPrefix}@${outer.handle}`]),
						]
					: [
							`${openPrefix}${fence}`,
							`${contPrefix}@${inner.handle}`,
							...(c.closed
								? [`${contPrefix}${fence}`, "", `@${outer.handle}`]
								: [`${outerPrefix}@${outer.handle}`]),
						];
				const body = lines.join("\n");

				assert.deepEqual(
					parseMentions(body, members),
					[outer.id],
					`Container fence mismatch for ${JSON.stringify(body)}`,
				);
			},
		),
		pbtOptions<[string[], ContainerCase]>("mentions/container-fenced-blocks", {
			runs: 150,
			examples: [
				[
					[...sampleHandles],
					{
						frames: ["ul"],
						fenceChar: "`",
						fenceLen: 3,
						closed: true,
						continued: false,
					},
				],
				[
					[...sampleHandles],
					{
						frames: ["ol10", "bq"],
						fenceChar: "`",
						fenceLen: 3,
						closed: true,
						continued: false,
					},
				],
				[
					[...sampleHandles],
					{
						frames: ["bq", "ul", "bq"],
						fenceChar: "`",
						fenceLen: 3,
						closed: false,
						continued: false,
					},
				],
			],
		}),
	);
});

test("PBT (b0b18ee): CommonMark paragraph-interruption rules govern list-contained fences", () => {
	fc.assert(
		fc.property(
			arbHandles.filter((h) => h.length >= 2),
			fc.constantFrom("`" as const, "~" as const),
			fc.integer({ min: 3, max: 4 }),
			fc.constantFrom("2.", "01.", "10.", "2)", "99)"),
			(handles, fenceChar, fenceLen, nonInterruptingMarker) => {
				const members = membersFromHandles(handles);
				const target = members[0];
				const other = members[1];
				assert.ok(target !== undefined && other !== undefined);
				const fence = fenceChar.repeat(fenceLen);
				const pad = " ".repeat(nonInterruptingMarker.length + 1);

				// Non-1 ordered marker after paragraph without blank line does NOT start a list or fence.
				const paraBody = `hello\n${nonInterruptingMarker} ${fence}\n${pad}@${target.handle}`;
				assert.deepEqual(
					parseMentions(paraBody, members),
					[target.id],
					`Non-interrupting marker masked paragraph mention: ${JSON.stringify(paraBody)}`,
				);

				// Same inside an existing list item's paragraph.
				const nestedPara = `1. item\n   ${nonInterruptingMarker} ${fence}\n   ${pad}@${target.handle}`;
				assert.deepEqual(parseMentions(nestedPara, members), [target.id]);

				// Starting with 1. or - with non-empty fence DOES interrupt the paragraph and masks target.
				const interrupting1 = `hello\n1. ${fence}\n   @${target.handle}\n   ${fence}\n@${other.handle}`;
				assert.deepEqual(parseMentions(interrupting1, members), [other.id]);

				const interruptingUl = `hello\n- ${fence}\n  @${target.handle}\n  ${fence}\n@${other.handle}`;
				assert.deepEqual(parseMentions(interruptingUl, members), [other.id]);

				// Sibling item after exiting an earlier list item IS allowed to start with 2..
				const siblingItem = `1. item\n${nonInterruptingMarker} ${fence}\n${pad}@${target.handle}\n${pad}${fence}\n@${other.handle}`;
				assert.deepEqual(parseMentions(siblingItem, members), [other.id]);

				// Excess tab columns after stripping list indent (2 cols from 4-col tab + 2 spaces = 4 spaces) cannot open a fence.
				const tabExcess = `- item\n\t  ${fence}\n  @${target.handle}`;
				assert.deepEqual(parseMentions(tabExcess, members), [target.id]);

				// 5+ space columns after a list marker start an indented code block, not a fence.
				assert.deepEqual(
					parseMentions(`-\t  ${fence}\n  @${target.handle}`, members),
					[target.id],
				);
				assert.deepEqual(
					parseMentions(`-     ${fence}\n  @${target.handle}`, members),
					[target.id],
				);
				// Two blank lines close an empty list item before an indented fence-like line.
				assert.deepEqual(
					parseMentions(`-\n\n    ${fence}\n  @${target.handle}`, members),
					[target.id],
				);

				// Tabs leaving <= 3 excess spaces after stripping list/blockquote indent DO open a fence.
				const tabFence = `- item\n\t${fence}\n  @${target.handle}\n  ${fence}\n@${other.handle}`;
				assert.deepEqual(parseMentions(tabFence, members), [other.id]);
				assert.deepEqual(
					parseMentions(
						`- item\n  \t${fence}\n  @${target.handle}\n  ${fence}\n@${other.handle}`,
						members,
					),
					[other.id],
				);
				assert.deepEqual(
					parseMentions(
						`> \t${fence}\n> @${target.handle}\n> ${fence}\n@${other.handle}`,
						members,
					),
					[other.id],
				);

				// Indented code blocks (4+ spaces when not continuing a paragraph) mask mentions,
				// matching micromark/react-markdown (including after non-interrupting `01.` + blank line).
				assert.deepEqual(parseMentions(`    @${target.handle}`, members), []);
				assert.deepEqual(
					parseMentions(
						`hello\n    @${target.handle}\n\n    @${other.handle}`,
						members,
					),
					[target.id],
				);
				assert.deepEqual(
					parseMentions(`-     @${target.handle}\n  @${other.handle}`, members),
					[other.id],
				);
				assert.deepEqual(
					parseMentions(
						`hello\n01. \`\`\`\n\n    @${target.handle}\n    \`\`\`\n\n@${other.handle}`,
						members,
					),
					[other.id],
				);
				assert.deepEqual(
					parseMentions(
						`hello\n01. ~~~\n    @${target.handle}\n    ~~~\n\n@${other.handle}`,
						members,
					),
					[target.id, other.id],
				);

				// Fence-like lines inside CommonMark HTML blocks or link definitions, and backticks
				// inside autolinks or inline HTML tags, never open a code block/span and swallow mentions.
				assert.deepEqual(
					parseMentions(`<!--\n${fence}\n-->\n\n@${target.handle}`, members),
					[target.id],
				);
				assert.deepEqual(
					parseMentions(
						`<div>\n${fence}\n</div>\n\n@${target.handle}`,
						members,
					),
					[target.id],
				);
				assert.deepEqual(
					parseMentions(
						`[def]: https://ex.test\n"${fence}\n"\n\n@${target.handle}`,
						members,
					),
					[target.id],
				);
				assert.deepEqual(
					parseMentions(`<https://ex.test/\`> @${target.handle} \``, members),
					[target.id],
				);
				assert.deepEqual(
					parseMentions(`<span data-x="\`"> @${target.handle} \``, members),
					[target.id],
				);
			},
		),
		pbtOptions<
			[string[], "`" | "~", number, "2." | "01." | "10." | "2)" | "99)"]
		>("mentions/paragraph-interruption-list-fences", {
			runs: 100,
			examples: [[[...sampleHandles], "~", 3, "2."]],
		}),
	);
});
