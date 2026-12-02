import assert from "node:assert/strict";
import { test } from "node:test";
import {
	CompleteReleaseManifest,
	compareSemVer,
	defaultUpdateUrl,
	formatSemVer,
	isNewerVersion,
	normalizeReleaseVersion,
	parseGitHubSha256Digest,
	parseReleaseTag,
	parseSemVer,
	ReleaseManifest,
	releaseArchiveName,
	releaseTargetForArch,
	resolveUpdateUrl,
} from "./release.ts";

const shaA = "a".repeat(64);
const shaB = "b".repeat(64);

test("parses strict SemVer and rejects malformed versions or build metadata", () => {
	assert.deepEqual(parseSemVer("0.1.5"), {
		major: 0,
		minor: 1,
		patch: 5,
		prerelease: [],
	});
	assert.deepEqual(parseSemVer("1.2.3-rc.1.beta-2"), {
		major: 1,
		minor: 2,
		patch: 3,
		prerelease: ["rc", 1, "beta-2"],
	});
	assert.equal(
		formatSemVer({ major: 1, minor: 2, patch: 3, prerelease: ["rc", 1] }),
		"1.2.3-rc.1",
	);

	for (const invalid of [
		"",
		"v0.1.5",
		"01.1.0",
		"0.01.0",
		"0.1.01",
		"1.2",
		"1.2.3.4",
		"1.2.3-",
		"1.2.3-01",
		"1.2.3-rc..1",
		"1.2.3+build.1",
		" 1.2.3",
	]) {
		assert.equal(
			parseSemVer(invalid),
			undefined,
			`expected ${invalid} to fail`,
		);
	}
});

test("strips one leading v from git tags and validates release tags", () => {
	assert.equal(normalizeReleaseVersion("v0.2.0"), "0.2.0");
	assert.equal(normalizeReleaseVersion("0.2.0-beta.1"), "0.2.0-beta.1");
	assert.equal(normalizeReleaseVersion("vv0.2.0"), undefined);
	assert.equal(parseReleaseTag("v0.2.0")?.minor, 2);
	assert.equal(parseReleaseTag("0.2.0"), undefined);
});

test("orders SemVer core versions and prereleases according to SemVer 2.0.0", () => {
	const ordered = [
		"0.1.0",
		"0.1.5",
		"0.2.0-alpha",
		"0.2.0-alpha.1",
		"0.2.0-alpha.2",
		"0.2.0-alpha.10",
		"0.2.0-alpha.beta",
		"0.2.0-beta",
		"0.2.0-rc.1",
		"0.2.0",
		"1.0.0",
	];
	for (let i = 0; i < ordered.length; i += 1) {
		const left = parseSemVer(ordered[i] ?? "");
		assert.ok(left !== undefined);
		assert.equal(compareSemVer(left, left), 0);
		assert.equal(isNewerVersion(ordered[i] ?? "", ordered[i] ?? ""), false);
		for (let j = i + 1; j < ordered.length; j += 1) {
			const right = parseSemVer(ordered[j] ?? "");
			assert.ok(right !== undefined);
			assert.equal(
				compareSemVer(left, right),
				-1,
				`${ordered[i]} < ${ordered[j]}`,
			);
			assert.equal(
				compareSemVer(right, left),
				1,
				`${ordered[j]} > ${ordered[i]}`,
			);
			assert.equal(isNewerVersion(ordered[i] ?? "", ordered[j] ?? ""), true);
			assert.equal(isNewerVersion(ordered[j] ?? "", ordered[i] ?? ""), false);
		}
	}
	assert.equal(isNewerVersion("0.1.5", "v0.2.0"), true);
	assert.equal(isNewerVersion("0.1.5", "not-a-version"), false);
	assert.equal(isNewerVersion("not-a-version", "0.2.0"), false);
});

test("validates ReleaseManifest asset names, digests, and sizes", () => {
	const valid = ReleaseManifest.safeParse({
		version: "0.2.0",
		assets: {
			"darwin-arm64": {
				name: "Pupa-0.2.0-darwin-arm64.zip",
				sha256: shaA,
				size: 1024,
			},
			"darwin-x64": {
				name: "Pupa-0.2.0-darwin-x64.zip",
				sha256: shaB,
				size: 2048,
			},
		},
	});
	assert.equal(valid.success, true);
	assert.equal(CompleteReleaseManifest.safeParse(valid.data).success, true);

	assert.equal(
		CompleteReleaseManifest.safeParse({
			version: "0.2.0",
			assets: {
				"darwin-arm64": {
					name: "Pupa-0.2.0-darwin-arm64.zip",
					sha256: shaA,
					size: 1024,
				},
			},
		}).success,
		false,
	);

	for (const broken of [
		{
			version: "v0.2.0",
			assets: {
				"darwin-arm64": {
					name: "Pupa-0.2.0-darwin-arm64.zip",
					sha256: shaA,
					size: 1024,
				},
			},
		},
		{
			version: "0.2.0",
			assets: {},
		},
		{
			version: "0.2.0",
			assets: {
				"darwin-arm64": {
					name: "Pupa-0.9.9-darwin-arm64.zip",
					sha256: shaA,
					size: 1024,
				},
			},
		},
		{
			version: "0.2.0",
			assets: {
				"darwin-arm64": {
					name: releaseArchiveName("0.2.0", "arm64"),
					sha256: "ABCD",
					size: 1024,
				},
			},
		},
		{
			version: "0.2.0",
			assets: {
				"darwin-arm64": {
					name: releaseArchiveName("0.2.0", "arm64"),
					sha256: shaA,
					size: 0,
				},
			},
		},
	]) {
		assert.equal(ReleaseManifest.safeParse(broken).success, false);
	}
});

test("resolves default and overridden update URLs and parses GitHub digests", () => {
	assert.deepEqual(resolveUpdateUrl({}), {
		ok: true,
		url: defaultUpdateUrl,
	});
	assert.deepEqual(
		resolveUpdateUrl({ PUPA_UPDATE_URL: " http://127.0.0.1:8787/latest " }),
		{ ok: true, url: "http://127.0.0.1:8787/latest" },
	);
	assert.equal(
		resolveUpdateUrl({ PUPA_UPDATE_URL: "ftp://example.com/latest" }).ok,
		false,
	);
	assert.equal(
		resolveUpdateUrl({ PUPA_UPDATE_URL: "https://user:pass@example.com/x" }).ok,
		false,
	);

	assert.equal(releaseTargetForArch("arm64"), "darwin-arm64");
	assert.equal(releaseTargetForArch("x64"), "darwin-x64");
	assert.equal(releaseTargetForArch("ia32"), undefined);

	assert.deepEqual(parseGitHubSha256Digest(null), { kind: "absent" });
	assert.deepEqual(parseGitHubSha256Digest(`sha256:${shaA.toUpperCase()}`), {
		kind: "sha256",
		sha256: shaA,
	});
	assert.equal(parseGitHubSha256Digest("sha256:nothex").kind, "invalid");
});
