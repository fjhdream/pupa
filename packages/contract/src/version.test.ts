import assert from "node:assert/strict";
import { test } from "node:test";
import {
	compareVersions,
	contractVersion,
	formatVersion,
	parseVersion,
	skewOf,
	unversioned,
	version,
	versionOf,
} from "./version.ts";

test("versions are MAJOR.MINOR.PATCH and compare part by part", () => {
	assert.deepEqual(parseVersion("2.10.3"), { major: 2, minor: 10, patch: 3 });
	for (const text of ["2", "2.1", "v2.1.0", "02.1.0", "2.1.0-beta", ""]) {
		assert.equal(parseVersion(text), undefined, text);
	}
	assert.ok(compareVersions(version("2.10.0"), version("2.9.9")) > 0);
	assert.ok(compareVersions(version("1.9.9"), version("2.0.0")) < 0);
	assert.equal(compareVersions(version("2.1.3"), version("2.1.3")), 0);
	assert.equal(formatVersion(version("2.1.3")), "2.1.3");
	for (const current of Object.values(contractVersion)) {
		assert.equal(formatVersion(version(current)), current);
	}
});

test("a client from an older major is too old, and one newer than the server is still served", () => {
	const window = { current: version("3.2.0"), oldestMajor: 2 };
	assert.equal(skewOf(version("1.9.9"), window), "client-too-old");
	assert.equal(skewOf(version("2.0.0"), window), "ok");
	assert.equal(skewOf(version("3.2.0"), window), "ok");
	assert.equal(skewOf(version("3.3.0"), window), "server-too-old");
	assert.equal(skewOf(version("4.0.0"), window), "server-too-old");
});

test("a request without a readable version counts as 1.0.0", () => {
	assert.deepEqual(versionOf("1.1.0"), version("1.1.0"));
	for (const sent of [undefined, "", "2", "two"]) {
		assert.deepEqual(versionOf(sent), unversioned);
	}
	assert.equal(formatVersion(unversioned), "1.0.0");
});
