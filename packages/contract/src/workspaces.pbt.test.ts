import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { pbtOptions } from "./pbt.ts";
import {
	ArtifactName,
	artifactLimits,
	artifactNameFromHeader,
	cleanArtifactName,
	MountName,
} from "./workspaces.ts";

const forbiddenControlChar = /[\r\n\0]/;

const codepointLength = (value: string): number => [...value].length;

const assertValidArtifactNameShape = (output: string, label: string): void => {
	const parsed = ArtifactName.safeParse(output);
	assert.equal(
		parsed.success,
		true,
		`${label} returned invalid ArtifactName: ${JSON.stringify(output)}`,
	);
	assert.ok(
		codepointLength(output) <= artifactLimits.maxNameChars,
		`${label} exceeded ${artifactLimits.maxNameChars} codepoints: ${codepointLength(output)}`,
	);
	assert.equal(output.startsWith("/"), false, `${label} started with slash`);
	assert.equal(output.endsWith("/"), false, `${label} ended with slash`);
	assert.equal(output.includes("\\"), false, `${label} contained backslash`);
	assert.equal(
		forbiddenControlChar.test(output),
		false,
		`${label} contained control char`,
	);
	for (const segment of output.split("/")) {
		assert.notEqual(segment, "", `${label} contained empty segment`);
		assert.notEqual(segment, ".", `${label} contained "." segment`);
		assert.notEqual(segment, "..", `${label} contained ".." segment`);
	}
};

const assertCanonicalCleanArtifactName = (
	output: string,
	label: string,
): void => {
	assertValidArtifactNameShape(output, label);
	const parsed = ArtifactName.safeParse(output);
	if (parsed.success) {
		assert.equal(
			parsed.data,
			output,
			`${label} returned non-canonical ArtifactName: ${JSON.stringify(output)}`,
		);
	}
};

const adversarialTokenArb = fc.oneof(
	fc.constant(""),
	fc.constant("."),
	fc.constant(".."),
	fc.constant("..."),
	fc.constant("/"),
	fc.constant("\\"),
	fc.constant("\0"),
	fc.constant("\r"),
	fc.constant("\n"),
	fc.constant(" "),
	fc.constant("\t"),
	fc.constant("%"),
	fc.constant("%2e%2e"),
	fc.constant("%2f"),
	fc.constant("%5c"),
	fc.constant("%00"),
	fc.constant("%ZZ"),
	fc.constant("报告"),
	fc.constant("终稿.docx"),
	fc.constant("😀"),
	fc.constant("𠀀"),
	fc.string({ minLength: 0, maxLength: 24 }),
);

const boundaryTruncationArb = fc
	.tuple(
		fc.integer({ min: 155, max: 162 }),
		fc.constantFrom("/b", "/.x", "/..x", " b", "/😀", "😀😀", "/sub/file.txt"),
	)
	.map(([prefixLen, tail]) => `${"a".repeat(prefixLen)}${tail}`);

const longAstralArb = fc
	.tuple(
		fc.constantFrom("😀", "🚀", "𠀀", "𝄞"),
		fc.integer({ min: artifactLimits.maxNameChars + 1, max: 185 }),
	)
	.map(([glyph, count]) => glyph.repeat(count));

const arbitraryRawNameArb: fc.Arbitrary<string | undefined> = fc.oneof(
	{ weight: 3, arbitrary: fc.string({ maxLength: 190 }) },
	{
		weight: 3,
		arbitrary: fc
			.array(adversarialTokenArb, { minLength: 0, maxLength: 24 })
			.map((parts) => parts.join("")),
	},
	{ weight: 2, arbitrary: boundaryTruncationArb },
	{ weight: 2, arbitrary: longAstralArb },
	{ weight: 1, arbitrary: fc.constant(undefined) },
);

const arbitraryHeaderArb: fc.Arbitrary<string | undefined> = fc.oneof(
	{ weight: 3, arbitrary: arbitraryRawNameArb },
	{
		weight: 4,
		arbitrary: arbitraryRawNameArb
			.filter((value): value is string => value !== undefined)
			.map((value) => {
				try {
					return encodeURIComponent(value);
				} catch {
					return value;
				}
			}),
	},
	{
		weight: 2,
		arbitrary: fc
			.array(
				fc.oneof(
					fc.constant("%"),
					fc.constant("%2"),
					fc.constant("%E0%A4%A"),
					fc.constant("%ZZ"),
					fc.constant("%2e%2e%2f"),
					fc.constant("%5c"),
					fc.constant("%00"),
					fc.constant("%0d%0a"),
					fc.string({ maxLength: 20 }),
				),
				{ minLength: 1, maxLength: 12 },
			)
			.map((parts) => parts.join("")),
	},
);

const validSegmentCharArb = fc.constantFrom(
	..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._- 中文旁白",
	"😀",
	"🚀",
);

const validArtifactSegmentArb = fc
	.string({ unit: validSegmentCharArb, minLength: 1, maxLength: 24 })
	.map((segment) => segment.trim())
	.filter((segment) => segment !== "" && segment !== "." && segment !== "..");

const validArtifactNameArb = fc
	.array(validArtifactSegmentArb, { minLength: 1, maxLength: 6 })
	.map((segments) => segments.join("/"))
	.filter((name) => codepointLength(name) <= artifactLimits.maxNameChars);

const invalidArtifactNameArb = fc.oneof(
	// Traversal segments
	fc
		.tuple(
			fc.array(validArtifactSegmentArb, { maxLength: 2 }),
			fc.constantFrom(".", ".."),
			fc.array(validArtifactSegmentArb, { maxLength: 2 }),
		)
		.map(([before, bad, after]) => [...before, bad, ...after].join("/")),
	// Leading or trailing slash or double slash
	validArtifactNameArb.map((name) => `/${name}`),
	validArtifactNameArb.map((name) => `${name}/`),
	fc
		.tuple(validArtifactSegmentArb, validArtifactSegmentArb)
		.map(([a, b]) => `${a}//${b}`),
	// Backslash
	fc
		.tuple(validArtifactSegmentArb, validArtifactSegmentArb)
		.map(([a, b]) => `${a}\\${b}`),
	// Control characters (\0, \r, \n)
	fc
		.tuple(
			validArtifactSegmentArb,
			fc.constantFrom("\0", "\r", "\n"),
			validArtifactSegmentArb,
		)
		.map(([a, ctrl, b]) => `${a}${ctrl}${b}`),
	// Empty or whitespace-only
	fc.constantFrom("", " ", "   ", "\t\n"),
	// Exceeding maxNameChars (ASCII and astral UTF-16)
	fc
		.integer({ min: artifactLimits.maxNameChars + 1, max: 220 })
		.map((len) => "a".repeat(len)),
	longAstralArb,
);

const validMountCanonicalArb = fc
	.tuple(
		fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
		fc.string({
			unit: fc.constantFrom(
				..."abcdefghijklmnopqrstuvwxyz0123456789_-".split(""),
			),
			minLength: 0,
			maxLength: 47,
		}),
	)
	.map(([first, rest]) => `${first}${rest}`);

const validMountInputArb = fc
	.tuple(
		fc.constantFrom("", " ", "  "),
		validMountCanonicalArb,
		fc.boolean(),
		fc.constantFrom("", " ", "  "),
	)
	.map(([lead, name, upper, trail]) => {
		const cased = upper ? name.toUpperCase() : name;
		return `${lead}${cased}${trail}`;
	});

const invalidMountInputArb = fc.oneof(
	fc.constantFrom("", " ", "\t"),
	// Leading hyphen or underscore
	fc
		.tuple(fc.constantFrom("-", "_"), validMountCanonicalArb)
		.map(([prefix, rest]) => `${prefix}${rest}`.slice(0, 48)),
	// Too long (>48)
	fc.integer({ min: 49, max: 80 }).map((len) => "a".repeat(len)),
	// Traversal, separators, whitespace inside, null byte, punctuation, non-ASCII
	fc
		.tuple(
			fc.string({
				unit: fc.constantFrom(..."abc123".split("")),
				minLength: 1,
				maxLength: 8,
			}),
			fc.constantFrom("/", "\\", "..", " ", "\0", ":", ".", "@", "目录"),
			fc.string({
				unit: fc.constantFrom(..."xyz789".split("")),
				minLength: 1,
				maxLength: 8,
			}),
		)
		.map(([a, bad, b]) => `${a}${bad}${b}`),
);

test("cleanArtifactName always passes ArtifactName.safeParse without traversal, slashes, or control chars", () => {
	fc.assert(
		fc.property(arbitraryRawNameArb, (raw) => {
			const cleaned = cleanArtifactName(raw);
			assertValidArtifactNameShape(cleaned, "cleanArtifactName");
		}),
		pbtOptions<[string | undefined]>(
			"workspaces/clean-artifact-name-schema-validity",
			{
				runs: 200,
				examples: [
					["../../报告/终稿.docx"],
					["///"],
					["\\\\..\\..\\etc\\passwd"],
					["foo\0bar\r\nbaz"],
					[""],
					[undefined],
					[".."],
					["."],
					[`${"a".repeat(159)}/b`],
					[`${"a".repeat(157)}/..x`],
					[`${"a".repeat(158)}/.x`],
					["😀".repeat(165)],
				],
			},
		),
	);
});

test("cleanArtifactName is idempotent and canonical", () => {
	fc.assert(
		fc.property(arbitraryRawNameArb, (raw) => {
			const cleaned = cleanArtifactName(raw);
			assertCanonicalCleanArtifactName(cleaned, "cleanArtifactName");
			assert.equal(
				cleanArtifactName(cleaned),
				cleaned,
				`cleanArtifactName was not idempotent on ${JSON.stringify(raw)} -> ${JSON.stringify(cleaned)}`,
			);
		}),
		pbtOptions<[string | undefined]>(
			"workspaces/clean-artifact-name-idempotence",
			{
				runs: 200,
				examples: [
					["../../报告/终稿.docx"],
					["///"],
					[`${"a".repeat(159)} b`],
					[`${"a".repeat(159)}/b`],
					[`${"a".repeat(157)}/..x`],
					["😀".repeat(165)],
				],
			},
		),
	);
});

test("artifactNameFromHeader always decodes safely into a valid canonical ArtifactName", () => {
	fc.assert(
		fc.property(arbitraryHeaderArb, (header) => {
			const cleaned = artifactNameFromHeader(header);
			assertCanonicalCleanArtifactName(cleaned, "artifactNameFromHeader");
			assert.equal(
				cleanArtifactName(cleaned),
				cleaned,
				`artifactNameFromHeader output not fixed point of cleanArtifactName: ${JSON.stringify(header)} -> ${JSON.stringify(cleaned)}`,
			);
		}),
		pbtOptions<[string | undefined]>(
			"workspaces/artifact-name-from-header-safety",
			{
				runs: 200,
				examples: [
					[encodeURIComponent("audio/旁白 v2.wav")],
					[encodeURIComponent("../../secret.txt")],
					["%2e%2e%2f%2e%2e%2fetc%2fpasswd"],
					["%E0%A4%A/bad%ZZ/file.txt"],
					[encodeURIComponent(`${"a".repeat(159)}/b`)],
					[encodeURIComponent(`${"a".repeat(157)}/..x`)],
					[encodeURIComponent(`${"a".repeat(159)} b`)],
					[encodeURIComponent("😀".repeat(170))],
					[undefined],
				],
			},
		),
	);
});

test("artifactNameFromHeader round-trips URI-encoded canonical trimmed ArtifactNames", () => {
	fc.assert(
		fc.property(validArtifactNameArb, (name) => {
			assert.equal(artifactNameFromHeader(encodeURIComponent(name)), name);
		}),
		pbtOptions("workspaces/artifact-name-header-roundtrip", {
			runs: 200,
			examples: [
				["audio/旁白 v2.wav"],
				["slides/deck.pptx"],
				["报告/终稿.docx"],
				["😀".repeat(160)],
			],
		}),
	);
});

test("ArtifactName schema accepts canonical relative paths and rejects traversal/control/oversized paths", () => {
	fc.assert(
		fc.property(validArtifactNameArb, (valid) => {
			const parsed = ArtifactName.safeParse(valid);
			assert.equal(
				parsed.success,
				true,
				`expected valid: ${JSON.stringify(valid)}`,
			);
			if (parsed.success) {
				assert.equal(parsed.data, valid);
			}
		}),
		pbtOptions("workspaces/artifact-name-schema-valid", {
			runs: 200,
			examples: [
				["slides/deck.pptx"],
				["报告/终稿.docx"],
				["a".repeat(160)],
				["😀".repeat(160)],
			],
		}),
	);

	fc.assert(
		fc.property(invalidArtifactNameArb, (invalid) => {
			assert.equal(
				ArtifactName.safeParse(invalid).success,
				false,
				`expected invalid: ${JSON.stringify(invalid)}`,
			);
		}),
		pbtOptions("workspaces/artifact-name-schema-invalid", {
			runs: 200,
			examples: [
				["../secret.txt"],
				["/etc/passwd"],
				["dir\\file.docx"],
				["a/./b"],
				["a/../b"],
				["a//b"],
				["a/"],
				["a\0b"],
				["a\nb"],
				["a\rb"],
				["   "],
				["a".repeat(161)],
				["😀".repeat(161)],
			],
		}),
	);
});

test("MountName schema accepts normalized valid identifiers and rejects traversal/invalid names", () => {
	fc.assert(
		fc.property(validMountInputArb, (input) => {
			const parsed = MountName.safeParse(input);
			assert.equal(
				parsed.success,
				true,
				`expected valid mount: ${JSON.stringify(input)}`,
			);
			if (parsed.success) {
				assert.equal(parsed.data, input.trim().toLowerCase());
				assert.equal(MountName.parse(parsed.data), parsed.data);
			}
		}),
		pbtOptions("workspaces/mount-name-schema-valid", {
			runs: 200,
			examples: [
				["slides-dir"],
				["  Design_Docs01  "],
				["a"],
				["a".repeat(48)],
			],
		}),
	);

	fc.assert(
		fc.property(invalidMountInputArb, (invalid) => {
			assert.equal(
				MountName.safeParse(invalid).success,
				false,
				`expected invalid mount: ${JSON.stringify(invalid)}`,
			);
		}),
		pbtOptions("workspaces/mount-name-schema-invalid", {
			runs: 200,
			examples: [
				["-bad"],
				["_bad"],
				["../etc"],
				["a/b"],
				["a\\b"],
				["a b"],
				["a".repeat(49)],
				[""],
				["mount:label"],
				["foo\0bar"],
			],
		}),
	);
});
