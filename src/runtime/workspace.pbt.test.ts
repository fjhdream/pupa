import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { ArtifactId } from "../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import {
	ArtifactName,
	artifactLimits,
	Sha256,
	type WorkspaceSyncDirective,
} from "../../packages/contract/src/workspaces.ts";
import {
	deleteWorkspaceFileIfUnchanged,
	ensureExecutionWorkspace,
	executionWorkspace,
	guessMediaType,
	materializeWorkspaceFile,
	parseSyncDirective,
	readWorkspaceFileSnapshot,
	resolveArtifactStagingPaths,
	sameRegularFileSnapshot,
	scanOutboxFiles,
	scanOutboxFilesChecked,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
	setWorkspaceFileExecutable,
	WorkspaceMaterializationError,
} from "./workspace.ts";

const sha256Of = (data: string | Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(data).digest("hex"));

const withTempDir = <T>(prefix: string, fn: (dir: string) => T): T => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

const artifactIdCharArb = fc.constantFrom(
	..."0123456789abcdefghijklmnopqrstuvwxyz".split(""),
);

const artifactIdArb: fc.Arbitrary<ArtifactId> = fc
	.string({ unit: artifactIdCharArb, minLength: 16, maxLength: 16 })
	.map((suffix) => ArtifactId.parse(`art_${suffix}`));

const fixedArtifactId = (tag: string): ArtifactId =>
	ArtifactId.parse(`art_${tag.padEnd(16, "0").slice(0, 16)}`);

// ---------------------------------------------------------------------------
// 1. resolveArtifactStagingPaths
// ---------------------------------------------------------------------------

type StagingInput = {
	id: ArtifactId;
	name: ArtifactName;
	version: number;
};

const stagingSegmentArb = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.constantFrom("foo", "bar", "baz", "dir", "sub", " f"),
	},
	{
		weight: 3,
		arbitrary: fc.constantFrom(
			"deck.pptx",
			"notes.md",
			"report.docx",
			" .txt",
			"a.",
			"..a",
			"报告.pdf",
		),
	},
	{
		weight: 2,
		arbitrary: fc.constantFrom(
			"中".repeat(80),
			"中".repeat(86),
			`${"文".repeat(100)}.pdf`,
			`${"😀".repeat(65)}.png`,
			"😀".repeat(50),
			`doc.${"x".repeat(150)}`,
			`doc.${"中".repeat(50)}`,
			"a".repeat(130),
		),
	},
	{
		weight: 2,
		arbitrary: fc
			.string({
				unit: fc.constantFrom(..."abcxyz012_- .中文😀"),
				minLength: 1,
				maxLength: 20,
			})
			.map((s) => s.trim())
			.filter((s) => s !== "" && s !== "." && s !== ".."),
	},
);

const stagingNameArb: fc.Arbitrary<ArtifactName> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.constantFrom(
			"foo",
			"foo/bar",
			"foo/bar/baz",
			"foo/bar/qux",
			"deck.pptx",
			"notes.md",
			`${"a".repeat(130)}/f`,
			`${"a".repeat(130)}/f/child`,
			`${"b".repeat(130)}/ f`,
			`${"b".repeat(130)}/ f/child`,
			"中".repeat(80),
			`${"中".repeat(80)}/child`,
			"中".repeat(86),
			`${"中".repeat(86)}/child`,
			`${"文".repeat(100)}.pdf`,
			`${"😀".repeat(50)}/${"😀".repeat(50)}`,
			`doc.${"x".repeat(150)}`,
		),
	},
	{
		weight: 4,
		arbitrary: fc
			.array(stagingSegmentArb, { minLength: 1, maxLength: 4 })
			.map((segments) => segments.join("/"))
			.filter((raw) => {
				const parsed = ArtifactName.safeParse(raw);
				return parsed.success && parsed.data === raw;
			})
			.map((raw) => ArtifactName.parse(raw)),
	},
);

const stagingArtifactListArb: fc.Arbitrary<StagingInput[]> = fc
	.array(
		fc.record({
			id: fc.oneof(
				{ weight: 4, arbitrary: artifactIdArb },
				{ weight: 1, arbitrary: fc.constant(fixedArtifactId("shared")) },
			),
			name: stagingNameArb,
			version: fc.oneof(
				fc.integer({ min: 1, max: 12 }),
				fc.constantFrom(1000, 999999999),
			),
		}),
		{ minLength: 1, maxLength: 20 },
	)
	.chain((items) =>
		fc.boolean().map((injectTagCollision) => {
			if (!injectTagCollision || items.length === 0) return items;
			const first = items[0];
			if (first === undefined) return items;
			const syntheticTag = `${first.name}__v${first.version}_${first.id}`;
			const parsedTag = ArtifactName.safeParse(syntheticTag);
			if (!parsedTag.success || parsedTag.data !== syntheticTag) return items;
			const childPath = `${syntheticTag}/child`;
			const parsedChild = ArtifactName.safeParse(childPath);
			const extra: StagingInput[] = [
				{
					id: fixedArtifactId("tagcollide000001"),
					name: parsedTag.data,
					version: 1,
				},
			];
			if (parsedChild.success && parsedChild.data === childPath) {
				extra.push({
					id: fixedArtifactId("tagcollide000002"),
					name: parsedChild.data,
					version: 1,
				});
			}
			return [...items, ...extra];
		}),
	);

const assertStagingPlanInvariants = (
	input: readonly StagingInput[],
	plan: ReadonlyArray<{ artifact: StagingInput; stagePath: ArtifactName }>,
): void => {
	assert.equal(plan.length, input.length, "1-to-1 size preservation violated");
	for (let i = 0; i < input.length; i += 1) {
		assert.equal(
			plan[i]?.artifact,
			input[i],
			`artifact order/identity mismatch at ${i}`,
		);
	}

	const paths = plan.map((entry) => entry.stagePath);
	const uniquePaths = new Set(paths);
	assert.equal(
		uniquePaths.size,
		paths.length,
		"output staging paths are not unique",
	);

	// Collect every strict directory prefix of every output path to check prefix-free invariant.
	const outputDirPrefixes = new Set<string>();
	for (const stagePath of paths) {
		const parsed = ArtifactName.safeParse(stagePath);
		assert.equal(
			parsed.success && parsed.data === stagePath,
			true,
			`stagePath is not a clean canonical ArtifactName: ${JSON.stringify(stagePath)}`,
		);
		assert.ok(
			[...stagePath].length <= artifactLimits.maxNameChars,
			`stagePath exceeded ${artifactLimits.maxNameChars} codepoints: ${stagePath}`,
		);
		assert.equal(stagePath.startsWith("/"), false);
		assert.equal(stagePath.endsWith("/"), false);
		assert.equal(stagePath.includes("\\"), false);
		assert.equal(/[\r\n\0]/.test(stagePath), false);

		const segments = stagePath.split("/");
		for (const seg of segments) {
			assert.notEqual(seg, "");
			assert.notEqual(seg, ".");
			assert.notEqual(seg, "..");
			assert.ok(
				Buffer.byteLength(seg, "utf8") <= 255,
				`segment exceeded 255 UTF-8 bytes (${Buffer.byteLength(seg, "utf8")}): ${seg}`,
			);
		}
		for (let i = 1; i < segments.length; i += 1) {
			outputDirPrefixes.add(segments.slice(0, i).join("/"));
		}
	}

	for (const stagePath of paths) {
		assert.equal(
			outputDirPrefixes.has(stagePath),
			false,
			`prefix-free invariant violated: "${stagePath}" is a directory ancestor of another output path`,
		);
	}
};

test("resolveArtifactStagingPaths preserves 1-to-1 uniqueness, prefix-freedom, 255-byte segment cap, and clean paths", () => {
	fc.assert(
		fc.property(stagingArtifactListArb, (artifacts) => {
			const first = resolveArtifactStagingPaths(artifacts);
			assertStagingPlanInvariants(artifacts, first);
			// Determinism check
			const second = resolveArtifactStagingPaths(artifacts);
			assert.deepEqual(
				first.map((entry) => entry.stagePath),
				second.map((entry) => entry.stagePath),
			);
		}),
		pbtOptions("workspace/resolve-artifact-staging-paths-invariants", {
			runs: 200,
			examples: [
				// Historical PR #75: simultaneous prefix chain + duplicate versions
				[
					[
						{ id: fixedArtifactId("a1"), name: "foo", version: 1 },
						{ id: fixedArtifactId("a2"), name: "foo/bar", version: 1 },
						{ id: fixedArtifactId("a3"), name: "foo/bar/baz", version: 1 },
						{ id: fixedArtifactId("a4"), name: "deck.pptx", version: 1 },
						{ id: fixedArtifactId("a5"), name: "deck.pptx", version: 2 },
					],
				],
				// Historical PR #75: long directories, long extensions, leading space in segment
				[
					[
						{
							id: fixedArtifactId("b1"),
							name: `${"a".repeat(130)}/f`,
							version: 1,
						},
						{
							id: fixedArtifactId("b2"),
							name: `${"a".repeat(130)}/f/child`,
							version: 1,
						},
						{
							id: fixedArtifactId("b3"),
							name: `doc.${"x".repeat(150)}`,
							version: 1,
						},
						{
							id: fixedArtifactId("b4"),
							name: `doc.${"x".repeat(150)}`,
							version: 2,
						},
						{
							id: fixedArtifactId("b5"),
							name: `${"b".repeat(130)}/ f`,
							version: 1,
						},
						{
							id: fixedArtifactId("b6"),
							name: `${"b".repeat(130)}/ f/child`,
							version: 1,
						},
					],
				],
				// Historical PR #75: multibyte CJK segments at/over 255 UTF-8 bytes
				[
					[
						{ id: fixedArtifactId("c1"), name: "中".repeat(80), version: 1 },
						{
							id: fixedArtifactId("c2"),
							name: `${"中".repeat(80)}/child`,
							version: 1,
						},
						{
							id: fixedArtifactId("c3"),
							name: `${"文".repeat(100)}.pdf`,
							version: 1,
						},
						{
							id: fixedArtifactId("c4"),
							name: `${"中".repeat(86)}/child`,
							version: 1,
						},
						{ id: fixedArtifactId("c5"), name: "中".repeat(86), version: 1 },
					],
				],
				// Multi-segment astral Unicode (>160 UTF-16 units, <=160 codepoints) + duplicate ID
				[
					[
						{
							id: fixedArtifactId("d1"),
							name: `${"😀".repeat(50)}/${"😀".repeat(50)}`,
							version: 1,
						},
						{
							id: fixedArtifactId("d1"),
							name: `${"😀".repeat(50)}/${"😀".repeat(50)}`,
							version: 1,
						},
					],
				],
			],
		}),
	);
});

test("resolveArtifactStagingPaths outputs materialize cleanly into inbox without path or NAME_MAX collisions", () => {
	const diskSafeStagingArb = fc
		.array(
			fc.record({
				id: artifactIdArb,
				name: fc.constantFrom(
					"foo",
					"foo/bar",
					"foo/bar/baz",
					"deck.pptx",
					`${"a".repeat(130)}/f`,
					`${"a".repeat(130)}/f/child`,
					`doc.${"x".repeat(150)}`,
					"中".repeat(80),
					`${"中".repeat(80)}/child`,
					"中".repeat(86),
					`${"中".repeat(86)}/child`,
					`${"文".repeat(100)}.pdf`,
				),
				version: fc.integer({ min: 1, max: 5 }),
				bytes: fc.uint8Array({ minLength: 0, maxLength: 32 }),
			}),
			{ minLength: 1, maxLength: 10 },
		)
		.map((items) =>
			items.map((item) => ({
				...item,
				name: ArtifactName.parse(item.name),
			})),
		);

	fc.assert(
		fc.property(diskSafeStagingArb, (items) => {
			withTempDir("pupa-pbt-stage-disk-", (base) => {
				const ws = ensureExecutionWorkspace(
					executionWorkspace({ rootPath: join(base, "work") }),
				);
				const plan = resolveArtifactStagingPaths(items);
				assertStagingPlanInvariants(items, plan);

				for (const { artifact, stagePath } of plan) {
					materializeWorkspaceFile({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.inboxPath,
						relPath: stagePath,
						bytes: artifact.bytes,
						modePolicy: "user",
					});
				}
				for (const { artifact, stagePath } of plan) {
					const snap = readWorkspaceFileSnapshot({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.inboxPath,
						relPath: stagePath,
					});
					assert.ok(snap !== undefined, `missing staged file ${stagePath}`);
					assert.equal(snap.sha256, sha256Of(artifact.bytes));
				}
			});
		}),
		pbtOptions("workspace/resolve-artifact-staging-paths-disk-materialize", {
			runs: 30,
			examples: [
				[
					[
						{
							id: fixedArtifactId("e1"),
							name: ArtifactName.parse("foo"),
							version: 1,
							bytes: new TextEncoder().encode("one"),
						},
						{
							id: fixedArtifactId("e2"),
							name: ArtifactName.parse("foo/bar"),
							version: 1,
							bytes: new TextEncoder().encode("two"),
						},
						{
							id: fixedArtifactId("e3"),
							name: ArtifactName.parse(`${"文".repeat(100)}.pdf`),
							version: 1,
							bytes: new TextEncoder().encode("three"),
						},
					],
				],
			],
		}),
	);
});

// ---------------------------------------------------------------------------
// 2. parseSyncDirective
// ---------------------------------------------------------------------------

const validSyncDirectiveArb: fc.Arbitrary<WorkspaceSyncDirective> = fc
	.record({
		pullDesk: fc.option(fc.boolean(), { nil: undefined }),
		pullArtifacts: fc.option(
			fc.oneof(
				fc.constant("latest" as const),
				fc.array(artifactIdArb, { minLength: 0, maxLength: 6 }),
			),
			{ nil: undefined },
		),
		pushDesk: fc.option(fc.boolean(), { nil: undefined }),
		publishOutbox: fc.option(fc.boolean(), { nil: undefined }),
	})
	.map((raw) => {
		const out: WorkspaceSyncDirective = {};
		if (raw.pullDesk !== undefined) out.pullDesk = raw.pullDesk;
		if (raw.pullArtifacts !== undefined) out.pullArtifacts = raw.pullArtifacts;
		if (raw.pushDesk !== undefined) out.pushDesk = raw.pushDesk;
		if (raw.publishOutbox !== undefined) out.publishOutbox = raw.publishOutbox;
		return out;
	});

const safeProseLineArb = fc
	.string({
		unit: fc.constantFrom(..."abcXYZ0123456789 中文方案。,-_:;!?()".split("")),
		minLength: 1,
		maxLength: 40,
	})
	.map((line) => line.trim())
	.filter((line) => line !== "");

const decoyBlockArb = (eol: string) =>
	fc.oneof(
		fc.constant(
			["````", "```pupa-sync", '{"publishOutbox":true}', "```", "````"].join(
				eol,
			),
		),
		fc.constant(
			["~~~", "```pupa-sync", '{"pullDesk":true}', "```", "~~~"].join(eol),
		),
		fc.constant(
			["    ```pupa-sync", '    {"pushDesk":true}', "    ```"].join(eol),
		),
		fc.constant(
			[
				"```pupa-sync",
				'{"publishOutbox":true}',
				"```",
				"Above is an example.",
			].join(eol),
		),
		fc.constant(["```json", '{"pushDesk":false}', "```"].join(eol)),
	);

type ValidTerminalDirectiveCase = {
	directive: WorkspaceSyncDirective;
	eol: string;
	prettyJson: boolean;
	openIndent: string;
	closeIndent: string;
	trailingBlanks: number;
	placement: "sync-only" | "sync-before-context" | "context-before-sync";
	hasBody: boolean;
	bodyLines: string[];
	includeDecoy: boolean;
	contextPayload: string;
	decoy: string;
};

const validTerminalDirectiveCaseArb: fc.Arbitrary<ValidTerminalDirectiveCase> =
	fc
		.record({
			directive: validSyncDirectiveArb,
			eol: fc.constantFrom("\n", "\r\n"),
			prettyJson: fc.boolean(),
			openIndent: fc.constantFrom("", " ", "  ", "   "),
			closeIndent: fc.constantFrom("", " ", "   "),
			trailingBlanks: fc.integer({ min: 0, max: 2 }),
			placement: fc.constantFrom(
				"sync-only" as const,
				"sync-before-context" as const,
				"context-before-sync" as const,
			),
			hasBody: fc.boolean(),
			bodyLines: fc.array(safeProseLineArb, { minLength: 1, maxLength: 3 }),
			includeDecoy: fc.boolean(),
			contextPayload: fc.constantFrom(
				'{"patches":[{"op":"complete-focus"}]}',
				'{"patches":[]}',
			),
		})
		.chain((spec) =>
			decoyBlockArb(spec.eol).map((decoy) => ({ ...spec, decoy })),
		);

test("parseSyncDirective recovers arbitrary valid terminal directives and preserves body and pupa-context fences", () => {
	fc.assert(
		fc.property(validTerminalDirectiveCaseArb, (spec) => {
			const { eol } = spec;
			const bodyParts: string[] = [];
			if (spec.hasBody) {
				bodyParts.push(spec.bodyLines.join(eol));
				if (spec.includeDecoy) {
					bodyParts.push(spec.decoy);
					bodyParts.push("Final note.");
				}
			}
			const body = bodyParts.join(`${eol}${eol}`);

			const jsonText = spec.prettyJson
				? JSON.stringify(spec.directive, null, 2).replaceAll("\n", eol)
				: JSON.stringify(spec.directive);
			const syncFence = [
				`${spec.openIndent}\`\`\`pupa-sync`,
				jsonText,
				`${spec.closeIndent}\`\`\``,
			].join(eol);
			const contextFence = ["```pupa-context", spec.contextPayload, "```"].join(
				eol,
			);

			const segments: string[] = [];
			if (body !== "") segments.push(body);
			if (spec.placement === "sync-only") {
				segments.push(syncFence);
			} else if (spec.placement === "sync-before-context") {
				segments.push(syncFence, contextFence);
			} else {
				segments.push(contextFence, syncFence);
			}
			const reply = `${segments.join(`${eol}${eol}`)}${eol.repeat(spec.trailingBlanks)}`;

			const parsed = parseSyncDirective(reply);
			assert.deepEqual(parsed.directive, spec.directive);

			const expectedTextParts: string[] = [];
			if (body !== "") expectedTextParts.push(body);
			if (spec.placement !== "sync-only") expectedTextParts.push(contextFence);
			assert.equal(parsed.text, expectedTextParts.join(`${eol}${eol}`).trim());
		}),
		pbtOptions<[ValidTerminalDirectiveCase]>(
			"workspace/parse-sync-directive-valid-terminal",
			{
				runs: 200,
				examples: [
					[
						{
							directive: {
								pullDesk: false,
								pullArtifacts: [fixedArtifactId("sync1")],
								pushDesk: true,
								publishOutbox: true,
							},
							eol: "\n",
							prettyJson: false,
							openIndent: "",
							closeIndent: "",
							trailingBlanks: 0,
							placement: "sync-only",
							hasBody: true,
							bodyLines: ["我已经生成了新版 PPT 并放到 outbox。"],
							includeDecoy: false,
							contextPayload: '{"patches":[]}',
							decoy: "",
						},
					],
					[
						{
							directive: { pullDesk: true, pullArtifacts: "latest" },
							eol: "\r\n",
							prettyJson: false,
							openIndent: "",
							closeIndent: "",
							trailingBlanks: 1,
							placement: "sync-only",
							hasBody: false,
							bodyLines: ["unused"],
							includeDecoy: false,
							contextPayload: '{"patches":[]}',
							decoy: "",
						},
					],
					[
						{
							directive: { publishOutbox: true },
							eol: "\n",
							prettyJson: false,
							openIndent: "",
							closeIndent: "",
							trailingBlanks: 0,
							placement: "sync-before-context",
							hasBody: true,
							bodyLines: ["写好了。"],
							includeDecoy: true,
							contextPayload: '{"patches":[{"op":"complete-focus"}]}',
							decoy: '```pupa-sync\n{"pushDesk":false}\n```\nexample',
						},
					],
					[
						{
							directive: { pushDesk: true },
							eol: "\n",
							prettyJson: false,
							openIndent: "",
							closeIndent: "",
							trailingBlanks: 0,
							placement: "context-before-sync",
							hasBody: true,
							bodyLines: ["写好了。"],
							includeDecoy: false,
							contextPayload: '{"patches":[{"op":"complete-focus"}]}',
							decoy: "",
						},
					],
				],
			},
		),
	);
});

const nonDirectiveReplyArb = fc.oneof(
	// Pure prose without code fences
	fc
		.array(safeProseLineArb, { minLength: 0, maxLength: 5 })
		.map((lines) => lines.join("\n")),
	// Decoy fenced / indented blocks
	decoyBlockArb("\n"),
	// Valid directive followed by prose (non-terminal)
	fc
		.tuple(validSyncDirectiveArb, safeProseLineArb)
		.map(
			([directive, after]) =>
				`\`\`\`pupa-sync\n${JSON.stringify(directive)}\n\`\`\`\n${after}`,
		),
	// Valid directive followed by non-pupa-context fence
	fc
		.tuple(validSyncDirectiveArb, fc.constantFrom("json", "ts", "text", ""))
		.map(
			([directive, lang]) =>
				`\`\`\`pupa-sync\n${JSON.stringify(directive)}\n\`\`\`\n\n\`\`\`${lang}\nok\n\`\`\``,
		),
	// Valid directive followed by unclosed pupa-context fence
	validSyncDirectiveArb.map(
		(directive) =>
			`\`\`\`pupa-sync\n${JSON.stringify(directive)}\n\`\`\`\n\n\`\`\`pupa-context\n{"patches":[]}`,
	),
	// Invalid JSON / schema mismatches / unknown keys / unclosed fence / extra info
	fc
		.tuple(
			safeProseLineArb,
			fc.constantFrom(
				"```pupa-sync\n{not json\n```",
				"```pupa-sync\nnull\n```",
				"```pupa-sync\n[]\n```",
				'```pupa-sync\n"latest"\n```',
				'```pupa-sync\n{"pullDesk":"yes"}\n```',
				'```pupa-sync\n{"pullArtifacts":["not-an-id"]}\n```',
				'```pupa-sync\n{"unknownKey":true}\n```',
				'```pupa-sync\n{"__proto__":{}}\n```',
				'```pupa-sync\n{"pushDesk":true}',
				'```pupa-sync extra\n{"pushDesk":true}\n```',
				'````pupa-sync\n{"pushDesk":true}\n````',
				'~~~pupa-sync\n{"pushDesk":true}\n~~~',
				`\`\`\`pupa-sync\n${JSON.stringify({
					pullArtifacts: Array.from({ length: 101 }, (_, i) =>
						fixedArtifactId(`over${i}`),
					),
				})}\n\`\`\``,
			),
		)
		.map(([intro, block]) => `${intro}\n${block}`),
);

test("parseSyncDirective returns null without mutating body on prose, decoys, non-terminal, or invalid directives", () => {
	fc.assert(
		fc.property(nonDirectiveReplyArb, (reply) => {
			const parsed = parseSyncDirective(reply);
			assert.equal(parsed.directive, null);
			assert.equal(parsed.text, reply);
		}),
		pbtOptions("workspace/parse-sync-directive-invalid-or-non-terminal", {
			runs: 200,
			examples: [
				["Done with no directive."],
				['````\n```pupa-sync\n{"publishOutbox":true}\n```\n````'],
				['~~~\n```pupa-sync\n{"publishOutbox":true}\n```\n~~~'],
				['    ```pupa-sync\n    {"publishOutbox":true}\n    ```'],
				['```pupa-sync\n{"publishOutbox":true}\n```\n先别用这个示例。'],
				["Ok.\n```pupa-sync\n{not json\n```"],
				['Ok.\n```pupa-sync\n{"pullDesk":"yes"}\n```'],
				['Ok.\n```pupa-sync\n{"pullArtifacts":["not-an-id"]}\n```'],
				['Ok.\n```pupa-sync\n{"unknownKey":true}\n```'],
				['Ok.\n```pupa-sync\n{"pushDesk":true}'],
			],
		}),
	);
});

// ---------------------------------------------------------------------------
// 3. Filesystem scanning & checked limits
// ---------------------------------------------------------------------------

// Use lowercase ASCII segments for disk trees so macOS case-insensitive APFS
// never folds two distinct generated paths onto the same inode.
const fsSegmentArb = fc
	.string({
		unit: fc.constantFrom(..."abcdefghijklm012345_-".split("")),
		minLength: 1,
		maxLength: 8,
	})
	.filter(
		(seg) =>
			seg !== ".git" &&
			seg !== "node_modules" &&
			seg !== ".pupa-scratch" &&
			seg !== "inbox" &&
			seg !== "outbox",
	);

const fsExtArb = fc.constantFrom(
	".md",
	".ts",
	".txt",
	".json",
	".pptx",
	".sh",
	"",
);

const fsRelPathArb = fc
	.tuple(
		fc.array(fsSegmentArb, { minLength: 0, maxLength: 2 }),
		fsSegmentArb,
		fsExtArb,
	)
	.map(([dirs, stem, ext]) => [...dirs, `${stem}${ext}`].join("/"));

type FileSpec = {
	path: string;
	bytes: Uint8Array;
	executable: boolean;
};

// Collapse arbitrary candidate specs into a strictly prefix-free set of paths.
const toPrefixFreeSpecs = (raw: readonly FileSpec[]): FileSpec[] => {
	const byPath = new Map<string, FileSpec>();
	const sorted = [...raw].sort((a, b) => a.path.length - b.path.length);
	const acceptedDirs = new Set<string>();
	for (const spec of sorted) {
		if (byPath.has(spec.path)) continue;
		const parts = spec.path.split("/");
		let conflicts = acceptedDirs.has(spec.path);
		for (let i = 1; i < parts.length; i += 1) {
			if (byPath.has(parts.slice(0, i).join("/"))) {
				conflicts = true;
				break;
			}
		}
		if (conflicts) continue;
		byPath.set(spec.path, spec);
		for (let i = 1; i < parts.length; i += 1) {
			acceptedDirs.add(parts.slice(0, i).join("/"));
		}
	}
	return [...byPath.values()].sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	);
};

const fileSpecArb: fc.Arbitrary<FileSpec> = fc.record({
	path: fsRelPathArb,
	bytes: fc.uint8Array({ minLength: 0, maxLength: 256 }),
	executable: fc.boolean(),
});

const fileTreeSpecsArb = fc
	.array(fileSpecArb, { minLength: 0, maxLength: 10 })
	.map(toPrefixFreeSpecs);

const writeSpecFile = (root: string, spec: FileSpec): void => {
	const abs = join(root, spec.path);
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, spec.bytes);
	if (process.platform !== "win32") {
		chmodSync(abs, spec.executable ? 0o755 : 0o644);
	}
};

test("scanWorkspaceFilesChecked and scanOutboxFilesChecked are deterministic, preserve sha256/exec bits, skip symlinks/ignored dirs, and enforce caps", () => {
	fc.assert(
		fc.property(
			fc.record({
				deskFiles: fileTreeSpecsArb,
				outboxFiles: fileTreeSpecsArb,
				includeNestedIgnoredName: fc.boolean(),
			}),
			({ deskFiles, outboxFiles, includeNestedIgnoredName }) => {
				withTempDir("pupa-pbt-scan-", (base) => {
					const ws = ensureExecutionWorkspace(
						executionWorkspace({ rootPath: join(base, "work") }),
					);
					const outside = join(base, "outside");
					mkdirSync(outside, { recursive: true });
					writeFileSync(join(outside, "secret.txt"), "top-secret");

					// Top-level ignored dirs and .DS_Store noise
					mkdirSync(join(ws.rootPath, ".git"), { recursive: true });
					mkdirSync(join(ws.rootPath, "node_modules", "pkg"), {
						recursive: true,
					});
					writeFileSync(join(ws.rootPath, ".git", "index.lock"), "x");
					writeFileSync(
						join(ws.rootPath, "node_modules", "pkg", "index.js"),
						"x",
					);
					writeFileSync(join(ws.scratchDir, "scratch.tmp"), "tmp");
					writeFileSync(join(ws.inboxPath, "in.txt"), "in");
					writeFileSync(join(ws.rootPath, ".DS_Store"), "junk");
					writeFileSync(join(ws.outboxPath, ".DS_Store"), "junk");

					// Symlinks inside desk and outbox
					symlinkSync(
						join(outside, "secret.txt"),
						join(ws.rootPath, "zz_link_file.txt"),
					);
					symlinkSync(outside, join(ws.rootPath, "zz_link_dir"));
					symlinkSync(
						join(outside, "missing.txt"),
						join(ws.rootPath, "zz_dangling.txt"),
					);
					symlinkSync(
						join(outside, "secret.txt"),
						join(ws.outboxPath, "zz_outbox_link.txt"),
					);
					symlinkSync(outside, join(ws.outboxPath, "zz_outbox_dir"));

					const expectedDesk = [...deskFiles];
					if (includeNestedIgnoredName) {
						const nestedPath = "zz_nested/inbox/keep.txt";
						const nestedSpec: FileSpec = {
							path: nestedPath,
							bytes: new TextEncoder().encode("nested-ok"),
							executable: false,
						};
						expectedDesk.push(nestedSpec);
					}
					const sortedDesk = toPrefixFreeSpecs(expectedDesk);
					for (const spec of sortedDesk) {
						writeSpecFile(ws.rootPath, spec);
					}

					// The outbox ignores no top-level name, but Git's internals never sync.
					mkdirSync(join(ws.outboxPath, ".git"));
					writeFileSync(join(ws.outboxPath, ".git", "index.lock"), "x");
					const sortedOutbox = toPrefixFreeSpecs([
						...outboxFiles,
						{
							path: "node_modules/note.txt",
							bytes: new TextEncoder().encode("allowed-in-outbox"),
							executable: false,
						},
					]);
					for (const spec of sortedOutbox) {
						writeSpecFile(ws.outboxPath, spec);
					}

					const scan1 = scanWorkspaceFilesChecked(ws.rootPath);
					const scan2 = scanWorkspaceFilesChecked(ws.rootPath);
					assert.deepEqual(scan1, scan2, "desk scan must be deterministic");
					assert.equal(scan1.truncated, null);
					assert.deepEqual(scanWorkspaceFiles(ws.rootPath), scan1.files);

					assert.deepEqual(
						scan1.files.map((f) => ({
							path: f.path,
							bytes: f.bytes,
							sha256: f.sha256,
							mediaType: f.mediaType,
							executable: f.executable,
						})),
						sortedDesk.map((spec) => ({
							path: spec.path,
							bytes: spec.bytes.byteLength,
							sha256: sha256Of(spec.bytes),
							mediaType: guessMediaType(join(ws.rootPath, spec.path)),
							executable: process.platform !== "win32" && spec.executable,
						})),
					);

					// Verify strictly sorted code-unit order
					for (let i = 1; i < scan1.files.length; i += 1) {
						assert.ok(
							(scan1.files[i - 1]?.path ?? "") < (scan1.files[i]?.path ?? ""),
						);
					}

					// Outbox scan
					const outScan1 = scanOutboxFilesChecked(ws.outboxPath);
					const outScan2 = scanOutboxFilesChecked(ws.outboxPath);
					assert.deepEqual(
						outScan1,
						outScan2,
						"outbox scan must be deterministic",
					);
					assert.equal(outScan1.truncated, null);
					assert.deepEqual(scanOutboxFiles(ws.outboxPath), outScan1.files);
					assert.deepEqual(
						outScan1.files.map((f) => ({
							path: f.path,
							bytes: f.bytes,
							sha256: f.sha256,
							executable: f.executable,
						})),
						sortedOutbox.map((spec) => ({
							path: spec.path,
							bytes: spec.bytes.byteLength,
							sha256: sha256Of(spec.bytes),
							executable: process.platform !== "win32" && spec.executable,
						})),
					);

					// Cap checks when desk has files
					if (sortedDesk.length >= 2) {
						const maxFilesRes = scanWorkspaceFilesChecked(ws.rootPath, {
							maxFiles: 1,
						});
						assert.equal(maxFilesRes.files.length, 1);
						assert.equal(maxFilesRes.truncated?.reason, "too-many-files");
					}
					const maxByteFile = sortedDesk.find((f) => f.bytes.byteLength > 0);
					if (maxByteFile !== undefined) {
						const maxBytesRes = scanWorkspaceFilesChecked(ws.rootPath, {
							maxBytes: maxByteFile.bytes.byteLength - 1,
						});
						assert.equal(maxBytesRes.truncated?.reason, "file-too-large");
						assert.ok(
							maxBytesRes.files.every(
								(f) => f.bytes <= maxByteFile.bytes.byteLength - 1,
							),
						);
					}
					const totalBytes = sortedDesk.reduce(
						(sum, f) => sum + f.bytes.byteLength,
						0,
					);
					if (totalBytes > 0) {
						const totalRes = scanWorkspaceFilesChecked(ws.rootPath, {
							maxTotalBytes: totalBytes - 1,
						});
						assert.equal(totalRes.truncated?.reason, "total-bytes-exceeded");
						assert.ok(
							totalRes.files.reduce((sum, f) => sum + f.bytes, 0) <=
								totalBytes - 1,
						);
					}
				});
			},
		),
		pbtOptions<
			[
				{
					deskFiles: FileSpec[];
					outboxFiles: FileSpec[];
					includeNestedIgnoredName: boolean;
				},
			]
		>("workspace/scan-deterministic-and-checked-limits", {
			runs: 40,
			examples: [
				[
					{
						deskFiles: [
							{
								path: "b.md",
								bytes: new TextEncoder().encode("# B\n"),
								executable: false,
							},
							{
								path: "src/sub/a.ts",
								bytes: new TextEncoder().encode("export const x = 1;"),
								executable: true,
							},
						],
						outboxFiles: [
							{
								path: "slides/deck.pptx",
								bytes: new TextEncoder().encode("pptx-bytes"),
								executable: false,
							},
						],
						includeNestedIgnoredName: true,
					},
				],
				[
					{
						deskFiles: [],
						outboxFiles: [],
						includeNestedIgnoredName: false,
					},
				],
			],
		}),
	);
});

const invalidFsPathCaseArb = fc.oneof(
	// Deep path exceeding 160 chars (each segment <= 60 chars so OS accepts it)
	fc
		.tuple(
			fc.integer({ min: 55, max: 62 }),
			fc.integer({ min: 55, max: 62 }),
			fc.integer({ min: 52, max: 62 }),
		)
		.map(
			([s1, s2, s3]) =>
				`${"a".repeat(s1)}/${"b".repeat(s2)}/${"c".repeat(s3)}/file.txt`,
		),
	// Leading or trailing whitespace that violates canonical ArtifactName
	fc.constantFrom(" leading.txt", "trailing.txt ", "sub/trailing.txt "),
);

test("scanWorkspaceFilesChecked and scanOutboxFilesChecked flag oversized or non-canonical paths as invalid-path", () => {
	fc.assert(
		fc.property(
			invalidFsPathCaseArb,
			fc.constantFrom("desk" as const, "outbox" as const),
			fc.uint8Array({ minLength: 1, maxLength: 32 }),
			(badRelPath, target, bytes) => {
				withTempDir("pupa-pbt-longpath-", (base) => {
					const ws = ensureExecutionWorkspace(
						executionWorkspace({ rootPath: join(base, "work") }),
					);
					const root = target === "desk" ? ws.rootPath : ws.outboxPath;

					// Valid sibling file alongside the invalid path
					writeFileSync(join(root, "valid.txt"), "ok");
					const badAbs = join(root, badRelPath);
					mkdirSync(dirname(badAbs), { recursive: true });
					writeFileSync(badAbs, bytes);

					const result =
						target === "desk"
							? scanWorkspaceFilesChecked(ws.rootPath)
							: scanOutboxFilesChecked(ws.outboxPath);

					assert.notEqual(
						result.truncated,
						null,
						`expected truncation for invalid path "${badRelPath}"`,
					);
					assert.equal(result.truncated?.reason, "invalid-path");
					assert.equal(result.truncated?.path, badRelPath);
					assert.deepEqual(
						result.files.map((f) => f.path),
						["valid.txt"],
					);
				});
			},
		),
		pbtOptions("workspace/scan-checked-flags-oversized-and-invalid-paths", {
			runs: 40,
			examples: [
				[
					`${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}/file.txt`,
					"desk",
					new TextEncoder().encode("too-deep"),
				],
				[
					`${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}/file.txt`,
					"outbox",
					new TextEncoder().encode("too-deep"),
				],
				[" leading.txt", "desk", new TextEncoder().encode("space")],
			],
		}),
	);
});

// ---------------------------------------------------------------------------
// 4. Round-trip materialization & file<->directory transitions
// ---------------------------------------------------------------------------

type SlotState =
	| { kind: "absent" }
	| { kind: "file"; bytes: Uint8Array; executable: boolean }
	| {
			kind: "dir";
			children: Array<{ sub: string; bytes: Uint8Array; executable: boolean }>;
	  };

const slotRoots = ["alpha", "beta", "gamma", "delta"] as const;

const slotStateArb: fc.Arbitrary<SlotState> = fc.oneof(
	{ weight: 1, arbitrary: fc.constant({ kind: "absent" as const }) },
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("file" as const),
			bytes: fc.uint8Array({ minLength: 0, maxLength: 128 }),
			executable: fc.boolean(),
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("dir" as const),
			children: fc
				.uniqueArray(
					fc.constantFrom("one.txt", "sub/two.sh", "sub/deep/three.md"),
					{
						minLength: 1,
						maxLength: 3,
					},
				)
				.chain((subs) =>
					fc.tuple(
						...subs.map((sub) =>
							fc.record({
								sub: fc.constant(sub),
								bytes: fc.uint8Array({ minLength: 0, maxLength: 128 }),
								executable: fc.boolean(),
							}),
						),
					),
				),
		}),
	},
);

const materializeSlotsToSpecs = (slots: readonly SlotState[]): FileSpec[] => {
	const specs: FileSpec[] = [];
	for (let i = 0; i < slotRoots.length; i += 1) {
		const root = slotRoots[i];
		const state = slots[i];
		if (root === undefined || state === undefined || state.kind === "absent") {
			continue;
		}
		if (state.kind === "file") {
			specs.push({
				path: root,
				bytes: state.bytes,
				executable: state.executable,
			});
		} else {
			for (const child of state.children) {
				specs.push({
					path: `${root}/${child.sub}`,
					bytes: child.bytes,
					executable: child.executable,
				});
			}
		}
	}
	return specs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
};

const listAllEntriesRecursive = (root: string, prefix = ""): string[] => {
	const out: string[] = [];
	for (const entry of readdirSync(root)) {
		const rel = prefix === "" ? entry : `${prefix}/${entry}`;
		const abs = join(root, entry);
		out.push(rel);
		if (lstatSync(abs).isDirectory()) {
			out.push(...listAllEntriesRecursive(abs, rel));
		}
	}
	return out;
};

type TransitionScenario = {
	snap1Slots: [SlotState, SlotState, SlotState, SlotState];
	snap2Slots: [SlotState, SlotState, SlotState, SlotState];
	modePolicy: "user" | "private";
	untrackedBytes: Uint8Array;
	concurrentEditBytes: Uint8Array;
};

const transitionScenarioArb: fc.Arbitrary<TransitionScenario> = fc.record({
	snap1Slots: fc.tuple(slotStateArb, slotStateArb, slotStateArb, slotStateArb),
	snap2Slots: fc.tuple(slotStateArb, slotStateArb, slotStateArb, slotStateArb),
	modePolicy: fc.constantFrom("user" as const, "private" as const),
	untrackedBytes: fc.uint8Array({ minLength: 1, maxLength: 64 }),
	concurrentEditBytes: fc.uint8Array({ minLength: 1, maxLength: 64 }),
});

test("round-trip workspace materialization preserves tracked bytes/exec bits, handles file<->dir transitions, prunes empty parents, and keeps untracked drafts", () => {
	fc.assert(
		fc.property(transitionScenarioArb, (scenario) => {
			withTempDir("pupa-pbt-roundtrip-", (base) => {
				const ws = ensureExecutionWorkspace(
					executionWorkspace({ rootPath: join(base, "work") }),
				);
				const snap1 = materializeSlotsToSpecs(scenario.snap1Slots);
				const snap2 = materializeSlotsToSpecs(scenario.snap2Slots);

				// Untracked local draft files outside snap1/snap2 slot roots
				const untrackedPath = "drafts/local-note.txt";
				writeSpecFile(ws.rootPath, {
					path: untrackedPath,
					bytes: scenario.untrackedBytes,
					executable: false,
				});

				// 1. Materialize Snapshot 1
				for (const spec of snap1) {
					materializeWorkspaceFile({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.rootPath,
						relPath: spec.path,
						bytes: spec.bytes,
						modePolicy: scenario.modePolicy,
						executable: spec.executable,
					});
					const snap = readWorkspaceFileSnapshot({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.rootPath,
						relPath: spec.path,
					});
					assert.ok(snap !== undefined);
					assert.equal(snap.sha256, sha256Of(spec.bytes));
					assert.deepEqual(new Uint8Array(snap.bytes), spec.bytes);
					assert.equal(sameRegularFileSnapshot(snap, snap), true);
					if (process.platform !== "win32") {
						const mode = statSync(join(ws.rootPath, spec.path)).mode & 0o777;
						if (scenario.modePolicy === "private") {
							assert.equal(mode, spec.executable ? 0o700 : 0o600);
						} else {
							assert.equal((mode & 0o111) !== 0, spec.executable);
						}
					}
				}

				// Verify deleteWorkspaceFileIfUnchanged refuses to delete concurrently edited file
				const guardedRel = "guard/concurrent.txt";
				materializeWorkspaceFile({
					boundaryRoot: ws.rootPath,
					targetRoot: ws.rootPath,
					relPath: guardedRel,
					bytes: new TextEncoder().encode("v1"),
					modePolicy: scenario.modePolicy,
				});
				const guardedBefore = readWorkspaceFileSnapshot({
					boundaryRoot: ws.rootPath,
					targetRoot: ws.rootPath,
					relPath: guardedRel,
				});
				assert.ok(guardedBefore !== undefined);
				const editedPayload = Buffer.concat([
					Buffer.from("edited-"),
					Buffer.from(scenario.concurrentEditBytes),
				]);
				writeFileSync(join(ws.rootPath, guardedRel), editedPayload);
				assert.equal(
					deleteWorkspaceFileIfUnchanged({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.rootPath,
						relPath: guardedRel,
						expected: guardedBefore,
					}),
					false,
				);
				assert.deepEqual(
					readFileSync(join(ws.rootPath, guardedRel)),
					editedPayload,
				);
				// Deleting with fresh snapshot removes file AND prunes empty parent "guard/"
				const guardedFresh = readWorkspaceFileSnapshot({
					boundaryRoot: ws.rootPath,
					targetRoot: ws.rootPath,
					relPath: guardedRel,
				});
				assert.ok(guardedFresh !== undefined);
				assert.equal(
					deleteWorkspaceFileIfUnchanged({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.rootPath,
						relPath: guardedRel,
						expected: guardedFresh,
					}),
					true,
				);
				assert.equal(existsSync(join(ws.rootPath, "guard")), false);

				// 2. Transition Snapshot 1 -> Snapshot 2
				const snap2ByPath = new Map(snap2.map((s) => [s.path, s]));
				const snap1ByPath = new Map(snap1.map((s) => [s.path, s]));

				// Remove obsolete tracked files (pruning empty parents for dir->file transitions)
				for (const oldSpec of snap1) {
					if (snap2ByPath.has(oldSpec.path)) continue;
					const before = readWorkspaceFileSnapshot({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.rootPath,
						relPath: oldSpec.path,
					});
					assert.ok(before !== undefined);
					const removed = deleteWorkspaceFileIfUnchanged({
						boundaryRoot: ws.rootPath,
						targetRoot: ws.rootPath,
						relPath: oldSpec.path,
						expected: before,
					});
					assert.equal(removed, true);
				}

				// Apply Snapshot 2 additions, updates, and executable-bit-only flips
				for (const nextSpec of snap2) {
					const prev = snap1ByPath.get(nextSpec.path);
					if (
						prev !== undefined &&
						sha256Of(prev.bytes) === sha256Of(nextSpec.bytes)
					) {
						if (prev.executable !== nextSpec.executable) {
							setWorkspaceFileExecutable({
								boundaryRoot: ws.rootPath,
								targetRoot: ws.rootPath,
								relPath: nextSpec.path,
								executable: nextSpec.executable,
								modePolicy: scenario.modePolicy,
							});
						}
					} else {
						materializeWorkspaceFile({
							boundaryRoot: ws.rootPath,
							targetRoot: ws.rootPath,
							relPath: nextSpec.path,
							bytes: nextSpec.bytes,
							modePolicy: scenario.modePolicy,
							executable: nextSpec.executable,
						});
					}
				}

				// 3. Verify final state via scanWorkspaceFilesChecked
				const finalScan = scanWorkspaceFilesChecked(ws.rootPath);
				assert.equal(finalScan.truncated, null);
				const expectedAll = toPrefixFreeSpecs([
					...snap2,
					{
						path: untrackedPath,
						bytes: scenario.untrackedBytes,
						executable: false,
					},
				]);
				assert.deepEqual(
					finalScan.files.map((f) => ({
						path: f.path,
						bytes: f.bytes,
						sha256: f.sha256,
						executable: f.executable,
					})),
					expectedAll.map((spec) => ({
						path: spec.path,
						bytes: spec.bytes.byteLength,
						sha256: sha256Of(spec.bytes),
						executable: process.platform !== "win32" && spec.executable,
					})),
				);

				// Untracked file untouched byte-for-byte
				assert.deepEqual(
					new Uint8Array(readFileSync(join(ws.rootPath, untrackedPath))),
					scenario.untrackedBytes,
				);

				// Obsolete slot directories whose slot became absent must be pruned
				for (let i = 0; i < slotRoots.length; i += 1) {
					const root = slotRoots[i];
					if (root !== undefined && scenario.snap2Slots[i]?.kind === "absent") {
						assert.equal(
							existsSync(join(ws.rootPath, root)),
							false,
							`obsolete slot root "${root}" was not pruned`,
						);
					}
				}

				// No leftover temp files anywhere
				const allEntries = listAllEntriesRecursive(ws.rootPath);
				assert.equal(
					allEntries.some((entry) => entry.includes(".pupa-sync-")),
					false,
					`leftover temp file found: ${allEntries.join(", ")}`,
				);
			});
		}),
		pbtOptions<[TransitionScenario]>(
			"workspace/round-trip-materialization-and-transitions",
			{
				runs: 40,
				examples: [
					// Historical PR #75: file->dir (alpha), dir->file (beta), exec-only flip (gamma)
					[
						{
							snap1Slots: [
								{
									kind: "file",
									bytes: new TextEncoder().encode("file-before"),
									executable: false,
								},
								{
									kind: "dir",
									children: [
										{
											sub: "sub/deep/three.md",
											bytes: new TextEncoder().encode("nested-before"),
											executable: false,
										},
									],
								},
								{
									kind: "file",
									bytes: new TextEncoder().encode("#!/bin/sh\necho hi\n"),
									executable: false,
								},
								{ kind: "absent" },
							],
							snap2Slots: [
								{
									kind: "dir",
									children: [
										{
											sub: "one.txt",
											bytes: new TextEncoder().encode("now-nested"),
											executable: false,
										},
									],
								},
								{
									kind: "file",
									bytes: new TextEncoder().encode("now-file"),
									executable: true,
								},
								{
									kind: "file",
									bytes: new TextEncoder().encode("#!/bin/sh\necho hi\n"),
									executable: true,
								},
								{ kind: "absent" },
							],
							modePolicy: "user",
							untrackedBytes: new TextEncoder().encode("keep-draft"),
							concurrentEditBytes: new TextEncoder().encode("fresh"),
						},
					],
				],
			},
		),
	);
});

// ---------------------------------------------------------------------------
// 5. Symlink fail-closed safety across scan & file-op primitives
// ---------------------------------------------------------------------------

type SymlinkPlacement =
	| "scan-desk-root"
	| "scan-outbox-root"
	| "boundary-root"
	| "inbox-target-root"
	| "outbox-target-root"
	| "parent-dir"
	| "leaf-file";

const symlinkCaseArb = fc.record({
	placement: fc.constantFrom<SymlinkPlacement>(
		"scan-desk-root",
		"scan-outbox-root",
		"boundary-root",
		"inbox-target-root",
		"outbox-target-root",
		"parent-dir",
		"leaf-file",
	),
	relSegments: fc.tuple(fsSegmentArb, fsSegmentArb),
	payload: fc.uint8Array({ minLength: 1, maxLength: 64 }),
	modePolicy: fc.constantFrom("user" as const, "private" as const),
	executable: fc.boolean(),
});

test("workspace scan and materialization/read/delete/chmod helpers fail closed on symlinks at root, inbox/outbox, parent, or leaf", () => {
	fc.assert(
		fc.property(symlinkCaseArb, (spec) => {
			withTempDir("pupa-pbt-symlink-", (base) => {
				const outside = join(base, "outside");
				mkdirSync(outside, { recursive: true });
				const sentinelText = "outside-sentinel-bytes";
				const sentinelPath = join(outside, "sentinel.txt");
				writeFileSync(sentinelPath, sentinelText);
				if (process.platform !== "win32") {
					chmodSync(sentinelPath, 0o644);
				}
				const sentinelBefore = statSync(sentinelPath);
				const dummyExpected = {
					bytes: new TextEncoder().encode(sentinelText),
					sha256: sha256Of(sentinelText),
					dev: sentinelBefore.dev,
					ino: sentinelBefore.ino,
					mtimeMs: sentinelBefore.mtimeMs,
					size: sentinelBefore.size,
				};

				const ws = ensureExecutionWorkspace(
					executionWorkspace({ rootPath: join(base, "work") }),
				);
				const [parentSeg, leafSeg] = spec.relSegments;
				const nestedRel = `${parentSeg}/${leafSeg}.txt`;

				if (spec.placement === "scan-desk-root") {
					rmSync(ws.rootPath, { recursive: true, force: true });
					symlinkSync(outside, ws.rootPath);
					assert.deepEqual(scanWorkspaceFilesChecked(ws.rootPath), {
						files: [],
						truncated: null,
					});
					assert.deepEqual(scanWorkspaceFiles(ws.rootPath), []);
				} else if (spec.placement === "scan-outbox-root") {
					rmSync(ws.outboxPath, { recursive: true, force: true });
					symlinkSync(outside, ws.outboxPath);
					assert.deepEqual(scanOutboxFilesChecked(ws.outboxPath), {
						files: [],
						truncated: null,
					});
					assert.deepEqual(scanOutboxFiles(ws.outboxPath), []);
				} else {
					let targetRoot = ws.rootPath;
					let relPath = nestedRel;

					if (spec.placement === "boundary-root") {
						rmSync(ws.rootPath, { recursive: true, force: true });
						symlinkSync(outside, ws.rootPath);
						relPath = "sentinel.txt";
					} else if (spec.placement === "inbox-target-root") {
						rmSync(ws.inboxPath, { recursive: true, force: true });
						symlinkSync(outside, ws.inboxPath);
						targetRoot = ws.inboxPath;
						relPath = "sentinel.txt";
					} else if (spec.placement === "outbox-target-root") {
						rmSync(ws.outboxPath, { recursive: true, force: true });
						symlinkSync(outside, ws.outboxPath);
						targetRoot = ws.outboxPath;
						relPath = "sentinel.txt";
					} else if (spec.placement === "parent-dir") {
						symlinkSync(outside, join(ws.rootPath, parentSeg));
						relPath = `${parentSeg}/sentinel.txt`;
					} else if (spec.placement === "leaf-file") {
						mkdirSync(join(ws.rootPath, parentSeg), { recursive: true });
						symlinkSync(sentinelPath, join(ws.rootPath, nestedRel));
						relPath = nestedRel;
					}

					assert.throws(
						() =>
							materializeWorkspaceFile({
								boundaryRoot: ws.rootPath,
								targetRoot,
								relPath,
								bytes: spec.payload,
								modePolicy: spec.modePolicy,
								executable: spec.executable,
							}),
						WorkspaceMaterializationError,
					);
					assert.throws(
						() =>
							readWorkspaceFileSnapshot({
								boundaryRoot: ws.rootPath,
								targetRoot,
								relPath,
							}),
						WorkspaceMaterializationError,
					);
					assert.throws(
						() =>
							deleteWorkspaceFileIfUnchanged({
								boundaryRoot: ws.rootPath,
								targetRoot,
								relPath,
								expected: dummyExpected,
							}),
						WorkspaceMaterializationError,
					);
					if (process.platform !== "win32") {
						assert.throws(
							() =>
								setWorkspaceFileExecutable({
									boundaryRoot: ws.rootPath,
									targetRoot,
									relPath,
									executable: true,
									modePolicy: spec.modePolicy,
								}),
							WorkspaceMaterializationError,
						);
					}
				}

				// Outside directory and sentinel file must be completely untouched
				assert.deepEqual(readdirSync(outside), ["sentinel.txt"]);
				assert.equal(readFileSync(sentinelPath, "utf8"), sentinelText);
				if (process.platform !== "win32") {
					assert.equal(statSync(sentinelPath).mode & 0o777, 0o644);
				}
			});
		}),
		pbtOptions("workspace/symlink-fail-closed", {
			runs: 40,
			examples: [
				[
					{
						placement: "scan-desk-root",
						relSegments: ["nested", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "user",
						executable: false,
					},
				],
				[
					{
						placement: "scan-outbox-root",
						relSegments: ["nested", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "user",
						executable: false,
					},
				],
				[
					{
						placement: "boundary-root",
						relSegments: ["nested", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "user",
						executable: true,
					},
				],
				[
					{
						placement: "inbox-target-root",
						relSegments: ["nested", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "private",
						executable: false,
					},
				],
				[
					{
						placement: "outbox-target-root",
						relSegments: ["nested", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "user",
						executable: false,
					},
				],
				[
					{
						placement: "parent-dir",
						relSegments: ["escape", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "user",
						executable: false,
					},
				],
				[
					{
						placement: "leaf-file",
						relSegments: ["sub", "payload"],
						payload: new TextEncoder().encode("pwn"),
						modePolicy: "private",
						executable: true,
					},
				],
			],
		}),
	);
});

test("ensureExecutionWorkspace never creates directories inside a symlinked root, inbox, outbox, or scratchDir", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(
				"root" as const,
				"inbox" as const,
				"outbox" as const,
				"scratch" as const,
			),
			(symlinkTarget) => {
				withTempDir("pupa-pbt-ensure-symlink-", (base) => {
					const outside = join(base, "outside");
					mkdirSync(outside, { recursive: true });
					const ws = executionWorkspace({ rootPath: join(base, "work") });

					if (symlinkTarget === "root") {
						symlinkSync(outside, ws.rootPath);
					} else {
						mkdirSync(ws.rootPath, { recursive: true });
						const targetPath =
							symlinkTarget === "inbox"
								? ws.inboxPath
								: symlinkTarget === "outbox"
									? ws.outboxPath
									: ws.scratchDir;
						symlinkSync(outside, targetPath);
					}

					try {
						ensureExecutionWorkspace(ws);
					} catch {
						// Failing closed by throwing is also acceptable.
					}

					// Outside symlink target must NEVER have inbox/outbox/.pupa-scratch created inside it!
					assert.deepEqual(
						readdirSync(outside),
						[],
						`ensureExecutionWorkspace wrote through symlinked "${symlinkTarget}" into outside dir`,
					);
				});
			},
		),
		pbtOptions("workspace/ensure-workspace-no-symlink-write", {
			runs: 20,
			examples: [["root"], ["inbox"], ["outbox"], ["scratch"]],
		}),
	);
});
