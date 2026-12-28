import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member, type RunStep } from "@pupa/contract/events.ts";
import {
	ArtifactId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "@pupa/contract/ids.ts";
import { blankCode, findMentions } from "@pupa/contract/mentions.ts";
import { type PbtParameters, pbtOptions } from "@pupa/contract/pbt.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import type { Run, RunStatus, TimelineItem } from "@pupa/contract/room.ts";
import fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import {
	elapsedMs,
	failedToolCount,
	feedEntries,
	groupAppearance,
	groupIsActive,
	groupSummary,
	latestStepCount,
	pairSteps,
	runState,
	stepsToShow,
} from "../runs/index.ts";
import { markdownOptions } from "./markdown.ts";
import {
	insertMention,
	type MentionQuery,
	mentionQueryAt,
	stillDismissed,
	suggestMembers,
} from "./mention-query.ts";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const neq: typeof assert.notEqual = assert.notEqual;
const pad = (n: number) => n.toString(36).padStart(16, "0");
const mid = (n: number) => MemberId.parse(`mem_${pad(n)}`);
const uid = (n: number) => UserId.parse(`usr_${pad(n)}`);
const msgid = (n: number) => MessageId.parse(`msg_${pad(n)}`);
const rid = (n: number) => RunId.parse(`run_${pad(n)}`);
const aid = (n: number) => ArtifactId.parse(`art_${pad(n)}`);
const mchid = (n: number) => MachineId.parse(`mch_${pad(n)}`);
const arr = <T>(a: fc.Arbitrary<T>, min: number, max: number) =>
	fc.array(a, { minLength: min, maxLength: max });
const one = <T>(...xs: [T, ...T[]]) => fc.constantFrom(...xs);
const opt = <Ts extends [unknown, ...unknown[]]>(
	l: string,
	runs: number,
	examples?: Ts[],
): PbtParameters<Ts> =>
	pbtOptions<Ts>(l, examples === undefined ? { runs } : { runs, examples });

const agentCfg = {
	runner: "claude-code" as const,
	model: "claude-haiku-5-5" as const,
	host: { kind: "server" as const },
	permissions: defaultClaudePermissions,
};
const mkM = (
	h: string,
	ag: boolean,
	displayName: string,
	i: number,
): Member => {
	const b = { id: mid(i), handle: Handle.parse(h), displayName };
	return ag
		? { ...b, kind: "agent", agent: agentCfg }
		: {
				...b,
				kind: "human",
				userId: uid(i),
				role: i === 1 ? "owner" : "member",
			};
};
const sample: readonly [Member, Member, Member] = [
	mkM("claude", true, "Claude", 1),
	mkM("ana", false, "Ana Lima", 2),
	mkM("ops-bot", true, "Ops Bot", 3),
];
const [claude, ana] = sample;

const md = (body: string, members: readonly Member[], typed: boolean) =>
	renderToStaticMarkup(
		createElement(Markdown, markdownOptions(members, { typed }), body),
	);
const tagRe = /<([a-z][a-z0-9]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/gi;
const chipRe =
	/<span class="mention mention-(human|agent)" title="([^"]*)">([^<]*)<\/span>/g;
const chipsOf = (html: string) =>
	[...html.matchAll(chipRe)].map((m) => [m[1], m[2], m[3]]);
const brCount = (html: string) => (html.match(/<br\/>/g) ?? []).length;

type Spec = [handle: string, isAgent: boolean, nameIdx: number];
const namePool = ["Claude", "Ana Lima", "Ops Bot", "小红"] as const;
const arbHandle = fc.stringMatching(/^[a-z0-9][a-z0-9-]{1,6}$/);
const arbSpecs: fc.Arbitrary<Spec[]> = arr(
	fc.tuple(arbHandle, fc.boolean(), fc.nat(3)),
	1,
	4,
);
const toMembers = (specs: readonly Spec[]): readonly Member[] => {
	const seen = new Set<string>();
	return specs.flatMap(([h, a, ni], i) => {
		if (seen.has(h)) return [];
		seen.add(h);
		return [mkM(h, a, namePool[ni] ?? h, i + 1)];
	});
};
const caseMask = (h: string, mask: number) =>
	[...h].map((c, i) => ((mask >> (i % 16)) & 1 ? c.toUpperCase() : c)).join("");
const exClaude: Spec[] = [["claude", true, 0]];
const exTwo: Spec[] = [
	["claude", true, 0],
	["ops-bot", true, 2],
];
const pushDef = (defs: string[], id: string, url: string, text: string) => {
	defs.push(`[${id}]: ${url}`);
	return text;
};

const exUrl = "https://ex.test";
const opaqueAt = (k: number, h: string, i: number, d: string[]) => {
	if (k === 0) return `type \`@${h}\` here`;
	if (k === 1) return `\`\`a \` @${h}\`\``;
	if (k === 2) return `\`a \`\` @${h}\``;
	if (k === 3) return `\`\`\`ts\nconst s = "\`\`\`";\n// @${h}\n\`\`\``;
	if (k === 4) return `~~~\n@${h}\n~~~`;
	if (k === 5) return `    @${h}`;
	if (k === 6) return `[ping @${h}](${exUrl}/${i})`;
	if (k === 7) return `[**@${h}**](${exUrl}/${i})`;
	if (k === 8) return pushDef(d, `r${i}`, `${exUrl}/r${i}`, `[@${h}][r${i}]`);
	if (k === 9) return `${exUrl}/@${h}`;
	if (k === 10) return `![@${h}](${exUrl}/${i}.png)`;
	if (k === 11) return `<a href="${exUrl}/@${h}">x</a>`;
	return `<div>\n@${h}\n</div>`;
};

const checkOpaque = (
	specs: readonly Spec[],
	typed: boolean,
	blocks: readonly [number, number][],
) => {
	const ms = toMembers(specs);
	const defs: string[] = [];
	const h = (idx: number) => ms[idx % ms.length]?.handle ?? "a";
	const body = blocks
		.map(([k, i], n) => opaqueAt(k, h(i), n, defs))
		.concat(defs)
		.join("\n\n");
	eq(md(body, ms, typed).includes('class="mention'), false);
};

const plainWords = ["hello", "please", "请看看", "第一行", "ok"] as const;
type PlainItem = [kind: number, idx: number, mask: number];

const checkPlain = (
	specs: readonly Spec[],
	typed: boolean,
	items: readonly PlainItem[],
) => {
	const ms = toMembers(specs);
	const hSet = new Set<string>(ms.map((m) => m.handle));
	const h = (i: number) => ms[i % ms.length]?.handle ?? "a";
	const body = items
		.map(([k, i, m]) => {
			if (k < 3) return plainWords[i % plainWords.length] ?? "ok";
			if (k < 6) return `@${caseMask(h(i), m)}`;
			if (k === 6) return `mail@${h(i)}.example`;
			if (k === 7) return hSet.has(`${h(i)}x`) ? "ok" : `@${h(i)}x`;
			return k === 8 ? "@unknown-user" : "\n";
		})
		.join(" ")
		.replace(/ *\n */g, "\n")
		.trim();
	fc.pre(body.length > 0 && !body.includes("\n\n"));
	const expected = findMentions(body, ms).map((m) => [
		m.member.kind,
		`${m.member.displayName} · @${m.member.handle}`,
		body.slice(m.start, m.end),
	]);
	deq(chipsOf(md(body, ms, typed)), expected);
	deq(chipsOf(md(body, [], typed)), []);
};

test("PBT (b0b18ee): opaque Markdown never chips mentions and plain paragraphs agree with findMentions", () => {
	const b1: [number, number][] = [
		[0, 0],
		[3, 0],
	];
	const b2: [number, number][] = [
		[6, 0],
		[9, 0],
	];
	fc.assert(
		fc.property(
			arbSpecs,
			fc.boolean(),
			arr(fc.tuple(fc.nat(12), fc.nat(10)), 1, 6),
			checkOpaque,
		),
		opt("markdown/b0b18ee-no-mention-chips-in-code-or-links", 100, [
			[exClaude, false, b1],
			[exClaude, true, b2],
		]),
	);
	const p1: PlainItem[] = [
		[0, 2, 0],
		[3, 0, 0],
	];
	const p2: PlainItem[] = [
		[3, 0, 1],
		[9, 0, 0],
		[3, 1, 0],
	];
	const arbItem: fc.Arbitrary<PlainItem> = fc.tuple(
		fc.nat(9),
		fc.nat(10),
		fc.nat(0xffff),
	);
	fc.assert(
		fc.property(arbSpecs, fc.boolean(), arr(arbItem, 1, 10), checkPlain),
		opt("markdown/b0b18ee-plain-paragraphs-agree-with-findMentions", 100, [
			[exClaude, false, p1],
			[exTwo, true, p2],
		]),
	);
	fc.assert(
		fc.property(
			arbSpecs,
			fc.boolean(),
			fc.constantFrom<[boolean, (h: string) => string]>(
				[true, (h) => `\\~~~ @${h}`],
				[true, (h) => `\\\`\`\` @${h}`],
				[true, (h) => `\\\`@${h}\``],
				[true, (h) => `\`foo\\\` @${h}\``],
				[false, (h) => `    @${h}`],
				[true, (h) => `hello\n    @${h}`],
				[false, (h) => `hello\n01. \`\`\`\n\n    @${h}\n    \`\`\``],
				[true, (h) => `hello\n01. ~~~\n    @${h}\n    ~~~`],
				[true, (h) => `- item\n\t  ~~~\n  @${h}`],
				[false, (h) => `- item\n\t~~~\n  @${h}\n  ~~~`],
				[true, (h) => `<!--\n~~~\n-->\n\n@${h}`],
				[true, (h) => `<div>\n~~~\n</div>\n\n@${h}`],
				[true, (h) => `[def]: https://ex.test\n"~~~\n"\n\n@${h}`],
			),
			(specs, typed, [expectedHit, makeBody]) => {
				const members = toMembers(specs);
				const target = members[0];
				ok(target !== undefined);
				const body = makeBody(target.handle);
				const want = findMentions(body, members).map((m) => [
					m.member.kind,
					`${m.member.displayName} · @${m.member.handle}`,
					`@${m.member.handle}`,
				]);
				eq(want.length, expectedHit ? 1 : 0);
				deq(chipsOf(md(body, members, typed)), want);
			},
		),
		opt("markdown/escaped-fences-and-ticks-agree", 120, [
			[exClaude, false, [true, (h) => `\\~~~ @${h}`]],
			[
				exClaude,
				false,
				[false, (h) => `hello\n01. \`\`\`\n\n    @${h}\n    \`\`\``],
			],
			[exClaude, false, [true, (h) => `hello\n01. ~~~\n    @${h}\n    ~~~`]],
		]),
	);
});

const imgAt = (
	k: number,
	a: string,
	u1: string,
	u2: string,
	i: number,
	d: string[],
) => {
	if (k === 0) return `![${a}](${u1})`;
	if (k === 1)
		return pushDef(d, `img${i}`, u1 || `${exUrl}/r.png`, `![${a}][img${i}]`);
	if (k === 2)
		return pushDef(d, `pic${i}`, u1 || `${exUrl}/s.png`, `![pic${i}]`);
	if (k === 3) return `[![${a}](${u1})](${u2})`;
	if (k === 4) return `- [x] ![${a}](${u1})\n- item`;
	if (k === 5) return `> ![${a}](${u1})`;
	if (k === 6) return `| col |\n| --- |\n| ![${a}](${u1}) |`;
	if (k === 7) return `[${a || "docs"}](${u1})`;
	if (k === 8) return '<img src="https://evil.test/x.png" onerror="alert(1)">';
	return `~~old~~ ${exUrl}/u${i} note[^f${i}]\n\n[^f${i}]: detail`;
};

type ImgFrag = [number, string, string, string];
const checkNoImg = (typed: boolean, frags: readonly ImgFrag[]) => {
	const defs: string[] = [];
	const body = frags
		.map(([k, a, u1, u2], i) => imgAt(k, a, u1, u2, i, defs))
		.concat(defs)
		.join("\n\n");
	const html = md(body, sample, typed);
	let tables = 0;
	for (const m of html.matchAll(tagRe)) {
		const name = (m[1] ?? "").toLowerCase();
		const attrs = m[2] ?? "";
		neq(name, "img");
		if (name === "table") tables += 1;
		if (name === "a") {
			ok(
				attrs.includes('target="_blank"') && attrs.includes('rel="noreferrer"'),
			);
			eq(/href="javascript:/i.test(attrs), false);
		}
	}
	eq((html.match(/<div class="table-scroll"><table>/g) ?? []).length, tables);
};

test("PBT (db177ac): Markdown never emits <img> tags and enforces target=_blank rel=noreferrer on every link", () => {
	const arbAlt = one("", "build chart", "diagram", "图表");
	const arbUrl = one(
		`${exUrl}/c.png`,
		"https://evil.test/p.gif?t=1",
		"/a.png",
		"javascript:alert(1)",
		"JAVASCRIPT:alert(2)",
		"data:image/png;base64,AA",
		"",
	);
	const f1: ImgFrag[] = [
		[0, "build chart", `${exUrl}/c.png`, ""],
		[0, "", `${exUrl}/c.png`, ""],
	];
	const f2: ImgFrag[] = [
		[8, "", "", ""],
		[7, "bad", "javascript:alert(1)", ""],
	];
	fc.assert(
		fc.property(
			fc.boolean(),
			arr(fc.tuple(fc.nat(9), arbAlt, arbUrl, arbUrl), 1, 6),
			checkNoImg,
		),
		opt("markdown/db177ac-no-img-tags-and-safe-links", 100, [
			[false, f1],
			[true, f2],
		]),
	);
});

type EditOp = [
	"ext" | "short" | "clear" | "delAt" | "move" | "shift" | "rep",
	string,
	number,
];

const checkDismissal = (
	pre0: string,
	initQ: string,
	suf: string,
	ops: readonly EditOp[],
) => {
	let [pre, q] = [pre0, initQ];
	const textOf = () => `${pre}@${q}${suf}`;
	const queryNow = () => mentionQueryAt(textOf(), pre.length + 1 + q.length);
	const q0 = queryNow();
	ok(q0 !== null);
	const d0 = { start: q0.start, query: q0.query };
	eq(stillDismissed(q0, d0), true);
	eq(stillDismissed(q0, null), false);

	let dismissed: { start: number; query: string } | null = d0;
	const mustClear = (next: MentionQuery | null) => {
		eq(stillDismissed(next, dismissed), false);
		dismissed = null;
	};
	for (const [kind, arg, n] of ops) {
		if (kind === "ext") {
			q += arg;
			const next = queryNow();
			ok(next !== null);
			if (dismissed !== null) eq(stillDismissed(next, dismissed), true);
		} else if (kind === "clear") {
			mustClear(mentionQueryAt("", 0));
			eq(
				stillDismissed(mentionQueryAt(`@${initQ}`, initQ.length + 1), null),
				false,
			);
			break;
		} else if (kind === "delAt") {
			mustClear(mentionQueryAt(`${pre}${q}${suf}`, pre.length + q.length));
			break;
		} else if (kind === "move") {
			const to0 = n % 2 === 0;
			const t = textOf();
			if (to0 || suf.length > 0)
				mustClear(mentionQueryAt(t, to0 ? 0 : t.length));
		} else {
			if (kind === "short") q = q.slice(0, Math.max(0, q.length - n));
			else if (kind === "shift")
				pre = `${n % 2 === 0 ? "请" : `${arg} `}${pre}`;
			else q = arg.toLowerCase().startsWith(d0.query) ? "" : arg;
			const next = queryNow();
			if (
				dismissed !== null &&
				(kind !== "short" || q.length < dismissed.query.length)
			)
				mustClear(next);
		}
	}
};

const checkQueryInsert = (
	[text, caret]: readonly [string, number],
	handle: string,
) => {
	const q = mentionQueryAt(text, caret);
	if (q === null) {
		const typed = /(?<![A-Za-z0-9_.+-])@([a-z0-9_-]*)$/i.exec(
			text.slice(0, caret),
		);
		return eq(typed !== null && blankCode(text)[typed.index] === "@", false);
	}
	ok(q.start >= 0 && q.start < caret && caret <= q.end && q.end <= text.length);
	eq(text[q.start], "@");
	eq(q.query, text.slice(q.start + 1, caret).toLowerCase());
	if (q.start > 0) eq(/[A-Za-z0-9_.+-]/.test(text[q.start - 1] ?? ""), false);
	ok(/^[a-z0-9_-]*$/i.test(text.slice(q.start + 1, q.end)));
	if (q.end < text.length) eq(/[a-z0-9_-]/i.test(text[q.end] ?? ""), false);

	const res = insertMention(text, q, handle);
	eq(res.text.slice(0, q.start), text.slice(0, q.start));
	eq(res.text.slice(q.start, res.caret), `@${handle} `);
	eq(res.caret, q.start + handle.length + 2);
	eq(mentionQueryAt(res.text, res.caret), null);
	const after = text.slice(q.end);
	eq(res.text.slice(res.caret), after.replace(/^ /, ""));
	if (/^ [^ ]/.test(after) || after === " ") neq(res.text[res.caret], " ");
};

const checkSuggest = (
	specs: readonly Spec[],
	q: string,
	selfIdx: number | undefined,
) => {
	const ms = toMembers(specs);
	const self = selfIdx === undefined ? undefined : ms[selfIdx % ms.length]?.id;
	const out = suggestMembers(ms, q, self);
	const okM = (m: Member) =>
		m.handle.startsWith(q) || m.displayName.toLowerCase().startsWith(q);
	ok(self === undefined || !out.some((m) => m.id === self));
	eq(
		out
			.map((m) => m.kind)
			.join(",")
			.includes("human,agent"),
		false,
	);
	ok(out.every(okM));
	eq(out.length, ms.filter((m) => m.id !== self && okM(m)).length);
};

const checkLineBreaks = (
	lines: readonly string[],
	fence: string,
	hard: string,
) => {
	const n = lines.length - 1;
	const para = lines.join("\n");
	const typedPara = md(para, sample, true);
	eq(brCount(typedPara), n);
	eq(brCount(md(para, sample, false)), 0);
	if (para.includes("@claude"))
		ok(typedPara.includes('class="mention mention-agent"'));
	const listBody = `- ${lines.join("\n  ")}\n- 结束`;
	eq(brCount(md(listBody, sample, true)), n);
	eq(brCount(md(listBody, sample, false)), 0);
	eq(brCount(md(lines.join(hard), sample, true)), n);
	eq(brCount(md(lines.join(hard), sample, false)), n);
	const codeHtml = md(`${fence}\n${para}\n${fence}`, sample, true);
	eq(brCount(codeHtml), 0);
	ok(codeHtml.includes(`${para}\n</code></pre>`));
};

test("PBT (fadc81f): @-menu dismissal, query/insert/suggest, and typed line breaks", () => {
	const arbOp: fc.Arbitrary<EditOp> = fc.tuple(
		one("ext", "short", "clear", "delAt", "move", "shift", "rep"),
		one("a", "Z", "re", "9x", "k_"),
		fc.integer({ min: 1, max: 5 }),
	);
	const exD: [string, string, string, EditOp[]][] = [
		[
			"ask ",
			"cl",
			"",
			[
				["ext", "a", 1],
				["short", "a", 2],
			],
		],
		["ask ", "cl", "", [["rep", "re", 1]]],
		["", "cl", "", [["clear", "a", 1]]],
		["ask ", "cl", "", [["shift", "re", 1]]],
	];
	fc.assert(
		fc.property(
			one("", "ask ", "请 ", "hi\n", "note: "),
			fc.stringMatching(/^[a-zA-Z0-9_-]{1,5}$/),
			one("", " 看看", " please", "\nnext", "!"),
			arr(arbOp, 1, 8),
			checkDismissal,
		),
		opt("mention-query/fadc81f-dismissal-edit-sequences", 150, exD),
	);
	const chunks = [
		" ",
		"请",
		"hi ",
		"@",
		"@cl",
		"@Claude",
		"ana@exa",
		" 看看",
		"  two",
		"\n",
	] as const;
	const arbTC = arr(one(...chunks), 1, 8)
		.map((p) => p.join(""))
		.chain((t) =>
			fc.integer({ min: 0, max: t.length }).map((c) => [t, c] as const),
		);
	const exQ: [readonly [string, number], string][] = [
		[["请 @cl 看看", 5], "claude"],
		[["@", 1], "claude"],
		[["@claude 看看", 3], "ops-bot"],
		[["mail ana@exa", 12], "claude"],
		[["    two 看看@Claude请@Claude", 11], "0-"],
	];
	fc.assert(
		fc.property(arbTC, arbHandle, checkQueryInsert),
		opt("mention-query/fadc81f-query-and-insert", 150, exQ),
	);
	fc.assert(
		fc.property(
			arbSpecs,
			one("", "a", "c", "cl", "ops", "zed", "小"),
			fc.option(fc.nat(10), { nil: undefined }),
			checkSuggest,
		),
		opt("mention-query/fadc81f-suggest-members", 150),
	);
	const line = one(
		"第一行",
		"第二行",
		"接着写",
		"line a",
		"line b",
		"请 @claude 看",
	);
	const exB: [string[], string, string][] = [
		[["第一行", "第二行"], "```", "  \n"],
		[["请 @claude 看", "两行"], "```", "  \n"],
		[["第一项", "接着写"], "~~~", "\\\n"],
	];
	fc.assert(
		fc.property(
			arr(line, 2, 5),
			one("```", "~~~"),
			one("  \n", "\\\n"),
			checkLineBreaks,
		),
		opt("markdown/fadc81f-keep-line-breaks", 100, exB),
	);
});

const toolNames = ["Bash", "Read", "Edit", "Write"] as const;
type ToolOutcome = "succeeded" | "failed" | "open";
const checkRunView = (
	tools: readonly ToolOutcome[],
	notes: readonly string[],
	orphans: readonly boolean[],
	rev: boolean,
	dur: number,
) => {
	const resStep = (callId: string, okVal: boolean): RunStep => ({
		kind: "tool-result",
		callId,
		ok: okVal,
	});
	const results = tools.flatMap((r, i) =>
		r === "open" ? [] : [resStep(`c${i}`, r === "succeeded")],
	);
	if (rev) results.reverse();
	const steps: RunStep[] = [
		...notes.map((text): RunStep => ({ kind: "note", text })),
		...tools.map(
			(_, i): RunStep => ({
				kind: "tool",
				callId: `c${i}`,
				tool: toolNames[i % 4] ?? "Bash",
				summary: `s${i}`,
			}),
		),
		...orphans.map((b, i) => resStep(`o${i}`, b)),
		...results,
	];
	const failed = tools.filter((r) => r === "failed").length;
	const [done, live] = [pairSteps(steps, true), pairSteps(steps, false)];
	eq(done.length, notes.length + tools.length);
	eq(failedToolCount(done), failed);
	eq(failedToolCount(live), failed);
	const td = done.filter((s) => s.kind === "tool");
	const tl = live.filter((s) => s.kind === "tool");
	for (let i = 0; i < tools.length; i += 1) {
		const r = tools[i];
		eq(td[i]?.state, r === "open" ? "interrupted" : r);
		eq(tl[i]?.state, r === "open" ? "running" : r);
	}
	const t0 = Date.UTC(2026, 10, 24, 10, 0, 0);
	const s0 = new Date(t0).toISOString();
	const s1 = new Date(t0 + dur).toISOString();
	const run: Run = {
		id: rid(1),
		agentId: claude.id,
		triggerMessageId: msgid(1),
		queuedAt: s0,
		steps,
		nextBatch: 0,
		status: mkStatus(5, s0, s1, msgid(2)),
	};
	eq(elapsedMs(run, t0 + dur + 5000), dur);
	eq(groupSummary([run]).includes(`${failed} 步失败`), failed > 0);
};

// Phase codes 0..7 map to queued/running/waiting/recovering/resumed/succeeded/failed/cancelled.
type RunPlan = [
	agentIdx: number,
	phase: number,
	failedSteps: number,
	chain: boolean,
];
type FeedAction = ["msg" | "art" | "rec" | "orphan", number, number, RunPlan[]];
const activeSet = new Set(["running", "recovering", "waiting", "queued"]);
const liveSet = new Set(["running", "recovering", "waiting", "resumed"]);

const mkStatus = (
	p: number,
	t0: string,
	t1: string,
	replyId: MessageId | null,
): RunStatus => {
	if (p === 0) return { kind: "queued" };
	if (p === 1) return { kind: "running", startedAt: t0 };
	if (p === 2)
		return { kind: "waiting", startedAt: t0, since: t0, deadline: t1 };
	if (p === 3) return { kind: "recovering", startedAt: t0, since: t1 };
	if (p === 4) return { kind: "running", startedAt: t0, resumedAt: t1 };
	const outcome =
		p === 5 && replyId !== null
			? { kind: "succeeded" as const, replyMessageId: replyId }
			: p === 6
				? {
						kind: "failed" as const,
						failure: { reason: "agent" as const, detail: "boom" },
					}
				: { kind: "cancelled" as const };
	return { kind: "finished", startedAt: t0, finishedAt: t1, outcome };
};

const failSteps = (n: number): RunStep[] =>
	Array.from({ length: n }, (_, k): RunStep[] => [
		{ kind: "tool", callId: `c${k}`, tool: "Bash", summary: "t" },
		{ kind: "tool-result", callId: `c${k}`, ok: false },
	]).flat();
const sortEq = (a: readonly string[], b: readonly string[]) =>
	deq([...a].sort(), [...b].sort());

const checkFeedConservation = (actions: readonly FeedAction[]) => {
	const items: TimelineItem[] = [];
	const runs = new Map<RunId, Run>();
	const inRuns: RunId[] = [];
	const inMsgs: MessageId[] = [];
	let seq = 0;
	let clock = Date.UTC(2026, 10, 25, 11, 0, 0);
	let n = 1;
	const tick = (dt = 1000) => {
		seq += 1;
		clock += dt;
		return { seq, at: new Date(clock).toISOString() };
	};
	for (const m of sample)
		items.push({ kind: "joined", ...tick(), memberId: m.id });
	const addMsg = (authorId: MemberId, body: string, dt = 1000) => {
		const id = msgid(n++);
		inMsgs.push(id);
		items.push({
			kind: "message",
			...tick(dt),
			message: { id, authorId, body, mentions: [] },
		});
		return id;
	};
	const addRun = (
		tr: MessageId,
		[aIdx, phase, fails, chain]: RunPlan,
		allowChain: boolean,
	) => {
		const id = rid(n++);
		const agent = sample[aIdx] ?? claude;
		const t0 = tick();
		inRuns.push(id);
		items.push({ kind: "run", ...t0, runId: id });
		const replyId = phase === 5 ? addMsg(agent.id, "done") : null;
		const status = mkStatus(phase, t0.at, tick().at, replyId);
		runs.set(id, {
			id,
			agentId: agent.id,
			triggerMessageId: tr,
			queuedAt: t0.at,
			steps: failSteps(fails),
			nextBatch: 0,
			status,
		});
		if (allowChain && replyId !== null && chain)
			addRun(replyId, [aIdx === 0 ? 2 : 0, 5, 0, false], false);
	};

	for (const [kind, aIdx, gap, plans] of actions) {
		if (kind === "msg") {
			const id = addMsg((sample[aIdx] ?? ana).id, "hi", gap * 1000);
			for (const p of plans) addRun(id, p, true);
		} else if (kind === "art")
			items.push({ kind: "artifact", ...tick(), artifactId: aid(n++) });
		else if (kind === "rec")
			items.push({
				kind: "recovery",
				...tick(),
				machineId: mchid(1),
				machineName: "lab",
				runIds: [[...runs.keys()][0] ?? rid(999)],
				cause: gap % 2 === 0 ? "timeout" : "revoked",
			});
		else addRun(msgid(999_000 + n), [aIdx === 0 ? 0 : 2, 0, 0, false], false);
	}

	const entries = feedEntries(items, runs);
	const outRuns: RunId[] = [];
	const outMsgs: MessageId[] = [];
	const seen = new Set<MessageId>();
	for (let i = 0; i < entries.length; i += 1) {
		const e = entries[i];
		if (e?.kind === "message") {
			outMsgs.push(e.message.id);
			const prev = entries[i - 1];
			eq(
				e.continued,
				prev?.kind === "message" &&
					prev.message.authorId === e.message.authorId &&
					Date.parse(e.at) - Date.parse(prev.at) < 5 * 60_000,
			);
		} else if (e?.kind === "group") {
			ok(e.runs.length > 0 && !seen.has(e.messageId));
			seen.add(e.messageId);
			const gs = e.runs.map((r) => r.run);
			eq(groupIsActive(gs), activeSet.has(groupAppearance(gs).state));
			for (const row of e.runs) {
				eq(row.run.triggerMessageId, e.messageId);
				outRuns.push(row.run.id);
				if (row.reply !== null) outMsgs.push(row.reply.message.id);
				const rs = runState(row.run.status);
				deq(stepsToShow(row.run.steps, rs, true), row.run.steps);
				const c = stepsToShow(row.run.steps, rs, false);
				ok(liveSet.has(rs) ? c.length <= latestStepCount : c.length === 0);
			}
		}
	}
	sortEq(outRuns, inRuns);
	sortEq(outMsgs, inMsgs);
	for (const k of ["joined", "artifact", "recovery"] as const) {
		deq(
			entries.filter((e) => e.kind === k).map((e) => e.seq),
			items.filter((i) => i.kind === k).map((i) => i.seq),
		);
	}
};

test("PBT (2404d28): finished run view surfaces failed steps and feedEntries conserves all items and runs", () => {
	const exTools: ToolOutcome[] = ["succeeded", "failed", "open"];
	fc.assert(
		fc.property(
			arr(one<ToolOutcome>("succeeded", "failed", "open"), 0, 8),
			arr(one("先看看目录。", "running", "done"), 0, 3),
			arr(fc.boolean(), 0, 3),
			fc.boolean(),
			fc.integer({ min: 0, max: 60_000 }),
			checkRunView,
		),
		opt("run-view/2404d28-failed-step-count-and-summary", 150, [
			[exTools, ["先看看目录。"], [false], true, 12_000],
		]),
	);
	const arbPlan: fc.Arbitrary<RunPlan> = fc.tuple(
		one(0, 2),
		fc.nat(7),
		fc.nat(2),
		fc.boolean(),
	);
	const arbAct: fc.Arbitrary<FeedAction> = fc.tuple(
		one("msg", "msg", "msg", "art", "rec", "orphan"),
		one(0, 1, 2),
		one(10, 60, 299, 300, 600),
		arr(arbPlan, 0, 3),
	);
	const p1: RunPlan = [0, 5, 1, true];
	const p2: RunPlan = [2, 7, 0, false];
	const ex: FeedAction[] = [
		["msg", 1, 10, [p1, p2]],
		["art", 0, 10, []],
		["msg", 1, 10, []],
	];
	fc.assert(
		fc.property(arr(arbAct, 1, 8), checkFeedConservation),
		opt("run-group/2404d28-feed-entries-conservation", 150, [[ex]]),
	);
});
