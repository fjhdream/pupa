import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLogger } from "../runtime/log.ts";
import { bundleInfo, desktopIdentity } from "./identity.ts";
import {
	type ReleaseManifest,
	releaseArchiveName,
	releaseManifestName,
} from "./release.ts";
import { redactSecrets, resolveGitHubToken } from "./update-github.ts";
import { createDesktopUpdater, type UpdaterState } from "./updater.ts";

const scratchDirs: string[] = [];
after(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

const createSignedAppBundle = (bundlePath: string, version: string) => {
	const contents = join(bundlePath, "Contents");
	const macOs = join(contents, "MacOS");
	const resources = join(contents, "Resources");
	mkdirSync(macOs, { recursive: true });
	mkdirSync(resources, { recursive: true });
	writeFileSync(
		join(macOs, desktopIdentity.executable),
		`#!/bin/sh\necho "${version}"\n`,
		{ mode: 0o755 },
	);
	writeFileSync(join(resources, "version.txt"), version);
	writeFileSync(
		join(contents, "Info.plist"),
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
			'<plist version="1.0"><dict></dict></plist>',
		].join("\n"),
	);
	for (const [key, value] of Object.entries(bundleInfo(version))) {
		execFileSync("plutil", [
			"-replace",
			key,
			"-string",
			value,
			join(contents, "Info.plist"),
		]);
	}
	execFileSync("codesign", ["--force", "--deep", "--sign", "-", bundlePath]);
};

let fixtureZipBytes: Buffer;
let fixtureZipSha256: string;
let fixtureManifestBytes: Buffer;
const archiveName = releaseArchiveName("0.2.0", "arm64");

before(() => {
	if (process.platform !== "darwin") return;
	const buildDir = makeTempDir("pupa-updater-fixture-");
	const appPath = join(buildDir, "Pupa.app");
	createSignedAppBundle(appPath, "0.2.0");
	const zipPath = join(buildDir, archiveName);
	execFileSync(
		"ditto",
		["-c", "-k", "--sequesterRsrc", "--keepParent", "Pupa.app", zipPath],
		{ cwd: buildDir },
	);
	fixtureZipBytes = readFileSync(zipPath);
	fixtureZipSha256 = createHash("sha256").update(fixtureZipBytes).digest("hex");
	const manifest: ReleaseManifest = {
		version: "0.2.0",
		assets: {
			"darwin-arm64": {
				name: archiveName,
				sha256: fixtureZipSha256,
				size: fixtureZipBytes.length,
			},
		},
	};
	fixtureManifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
});

const withHttpServer = async (
	handler: (req: IncomingMessage, res: ServerResponse, origin: string) => void,
	run: (origin: string) => Promise<void>,
) => {
	let origin = "";
	const server = createServer((req, res) => handler(req, res, origin));
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	origin = `http://127.0.0.1:${address.port}`;
	try {
		await run(origin);
	} finally {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	}
};

test("resolves GitHub token precedence, times out stuck gh CLI, and scrubs secrets", async () => {
	const dir = makeTempDir("pupa-gh-token-");
	const okGh = join(dir, "gh-ok");
	writeFileSync(
		okGh,
		'#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "token" ] && [ "$3" = "--hostname" ] && [ "$4" = "github.com" ]; then printf "ghp_from_cli_999\\n"; exit 0; fi\nexit 1\n',
		{ mode: 0o755 },
	);
	const slowGh = join(dir, "gh-slow");
	writeFileSync(slowGh, "#!/bin/sh\nsleep 10\n", { mode: 0o755 });

	assert.equal(
		await resolveGitHubToken({
			env: {
				PUPA_GITHUB_TOKEN: "ghp_pupa_1",
				GH_TOKEN: "ghp_gh_2",
				GITHUB_TOKEN: "ghp_actions_3",
			},
			ghCommand: okGh,
		}),
		"ghp_pupa_1",
	);
	assert.equal(
		await resolveGitHubToken({
			env: { GH_TOKEN: "ghp_gh_2", GITHUB_TOKEN: "ghp_actions_3" },
			ghCommand: okGh,
		}),
		"ghp_gh_2",
	);
	assert.equal(
		await resolveGitHubToken({
			env: { GITHUB_TOKEN: "ghp_actions_3" },
			ghCommand: okGh,
		}),
		"ghp_actions_3",
	);
	assert.equal(
		await resolveGitHubToken({ env: {}, ghCommand: okGh }),
		"ghp_from_cli_999",
	);
	assert.equal(
		await resolveGitHubToken({
			env: {},
			ghCommand: slowGh,
			timeoutMs: 150,
		}),
		undefined,
	);

	const scrubbed = redactSecrets(
		"failed with custom-secret-value and Bearer ghp_abc123XYZ and github_pat_999",
		"custom-secret-value",
	);
	assert.equal(scrubbed.includes("custom-secret-value"), false);
	assert.equal(scrubbed.includes("ghp_abc123XYZ"), false);
	assert.equal(scrubbed.includes("github_pat_999"), false);
});

test("public release check prefers browser_download_url, skips manifest fetch when up-to-date, deduplicates concurrent checks, and installs on exit", {
	skip: process.platform !== "darwin",
}, async () => {
	const dir = makeTempDir("pupa-public-update-");
	const targetApp = join(dir, "Pupa.app");
	const downloadDir = join(dir, "updates");
	createSignedAppBundle(targetApp, "0.1.5");

	let latestHits = 0;
	let manifestHits = 0;
	let zipHits = 0;

	await withHttpServer(
		(req, res, origin) => {
			if (req.url === "/releases/latest") {
				latestHits += 1;
				setTimeout(() => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							tag_name: "v0.2.0",
							draft: false,
							assets: [
								{
									name: releaseManifestName,
									url: `${origin}/api-assets/manifest`,
									browser_download_url: `${origin}/browser/manifest`,
									size: fixtureManifestBytes.length,
								},
								{
									name: archiveName,
									url: `${origin}/api-assets/zip`,
									browser_download_url: `${origin}/browser/zip`,
									size: fixtureZipBytes.length,
									digest: `sha256:${fixtureZipSha256}`,
								},
							],
						}),
					);
				}, 25);
				return;
			}
			if (req.url === "/browser/manifest") {
				manifestHits += 1;
				res.writeHead(302, { location: `${origin}/cdn/manifest` });
				res.end();
				return;
			}
			if (req.url === "/browser/zip") {
				zipHits += 1;
				res.writeHead(302, { location: `${origin}/cdn/zip` });
				res.end();
				return;
			}
			if (req.url === "/cdn/manifest") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(fixtureManifestBytes);
				return;
			}
			if (req.url === "/cdn/zip") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(fixtureZipBytes);
				return;
			}
			res.writeHead(404).end();
		},
		async (origin) => {
			const upToDateUpdater = createDesktopUpdater({
				currentVersion: "0.2.0",
				arch: "arm64",
				platform: "darwin",
				isPackaged: true,
				bundlePath: targetApp,
				updateUrl: `${origin}/releases/latest`,
				downloadDir,
				env: {},
				log: createLogger(() => {}),
			});
			const same = await upToDateUpdater.check();
			assert.deepEqual(same, {
				kind: "up-to-date",
				currentVersion: "0.2.0",
			});
			assert.equal(upToDateUpdater.state().kind, "idle");
			assert.equal(manifestHits, 0);
			assert.equal(zipHits, 0);
			upToDateUpdater.stop();

			latestHits = 0;
			const seenStates: UpdaterState[] = [];
			const fakeParent = spawn(
				process.execPath,
				["-e", "setTimeout(() => {}, 250)"],
				{ stdio: "ignore" },
			);
			assert.ok(fakeParent.pid !== undefined);
			const parentExited = once(fakeParent, "exit");

			const updater = createDesktopUpdater({
				currentVersion: "0.1.5",
				arch: "arm64",
				platform: "darwin",
				isPackaged: true,
				bundlePath: targetApp,
				updateUrl: `${origin}/releases/latest`,
				downloadDir,
				env: { PATH: process.env.PATH },
				parentPid: fakeParent.pid,
				log: createLogger(() => {}),
				onChange: (state) => {
					seenStates.push(state);
				},
			});

			const [one, two, three] = await Promise.all([
				updater.check(),
				updater.check(),
				updater.check(),
			]);
			assert.equal(latestHits, 1);
			assert.equal(manifestHits, 1);
			assert.equal(zipHits, 1);
			assert.deepEqual(one, { kind: "ready", version: "0.2.0" });
			assert.deepEqual(two, one);
			assert.deepEqual(three, one);
			assert.deepEqual(
				[...new Set(seenStates.map((state) => state.kind))],
				["checking", "downloading", "ready"],
			);
			const percents = seenStates.flatMap((state) =>
				state.kind === "downloading" ? [state.percent] : [],
			);
			assert.equal(percents[0], 0);
			assert.equal(percents.at(-1), 100);
			assert.equal(existsSync(downloadDir), false);
			assert.equal(updater.state().kind, "ready");

			updater.stop();
			assert.equal(updater.applyStagedOnExit(), true);
			assert.equal(updater.applyStagedOnExit(), false);

			await parentExited;
			for (let waited = 0; waited < 10_000; waited += 50) {
				try {
					const ver = readFileSync(
						join(targetApp, "Contents", "Resources", "version.txt"),
						"utf8",
					);
					if (ver === "0.2.0") break;
				} catch {}
				await delay(50);
			}
			assert.equal(
				readFileSync(
					join(targetApp, "Contents", "Resources", "version.txt"),
					"utf8",
				),
				"0.2.0",
			);
		},
	);
});

test("private repository 404 retries with gh auth token, uses API asset.url, strips Authorization on blob redirect, rejects SHA-256 mismatch, and never logs token", {
	skip: process.platform !== "darwin",
}, async () => {
	const dir = makeTempDir("pupa-private-update-");
	const appsDir = join(dir, "Apps");
	const targetApp = join(appsDir, "Pupa.app");
	createSignedAppBundle(targetApp, "0.1.5");

	const secretToken = "ghp_topSecretPrivateRepoToken12345";
	const ghShim = join(dir, "gh");
	writeFileSync(
		ghShim,
		`#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(secretToken)}\n`,
		{ mode: 0o755 },
	);

	let serveTamperedZip = true;
	const authHeadersSeen: (string | undefined)[] = [];
	const cdnAuthHeadersSeen: (string | undefined)[] = [];

	await withHttpServer(
		(req, res, origin) => {
			if (req.url?.startsWith("/cdn/")) {
				cdnAuthHeadersSeen.push(req.headers.authorization);
				if (req.headers.authorization !== undefined) {
					res.writeHead(400, { "content-type": "text/plain" });
					res.end("S3 rejects dual Authorization + signed URL");
					return;
				}
				if (req.url === "/cdn/manifest") {
					res.writeHead(200, { "content-type": "application/octet-stream" });
					res.end(fixtureManifestBytes);
					return;
				}
				if (req.url === "/cdn/zip") {
					const payload = Buffer.from(fixtureZipBytes);
					if (serveTamperedZip && payload[0] !== undefined) {
						payload[0] = payload[0] ^ 0xff;
					}
					res.writeHead(200, { "content-type": "application/octet-stream" });
					res.end(payload);
					return;
				}
			}

			authHeadersSeen.push(req.headers.authorization);
			if (req.headers.authorization !== `Bearer ${secretToken}`) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ message: "Not Found" }));
				return;
			}

			if (req.url === "/repos/fjhdream/pupa/releases/latest") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						tag_name: "v0.2.0",
						draft: false,
						assets: [
							{
								name: releaseManifestName,
								url: `${origin}/repos/fjhdream/pupa/releases/assets/1`,
								browser_download_url: `${origin}/private-browser-blocked/manifest`,
								size: fixtureManifestBytes.length,
							},
							{
								name: archiveName,
								url: `${origin}/repos/fjhdream/pupa/releases/assets/2`,
								browser_download_url: `${origin}/private-browser-blocked/zip`,
								size: fixtureZipBytes.length,
								digest: `sha256:${fixtureZipSha256}`,
							},
						],
					}),
				);
				return;
			}
			if (req.url === "/repos/fjhdream/pupa/releases/assets/1") {
				assert.equal(req.headers.accept, "application/octet-stream");
				res.writeHead(302, { location: `${origin}/cdn/manifest` });
				res.end();
				return;
			}
			if (req.url === "/repos/fjhdream/pupa/releases/assets/2") {
				assert.equal(req.headers.accept, "application/octet-stream");
				res.writeHead(302, { location: `${origin}/cdn/zip` });
				res.end();
				return;
			}
			res.writeHead(404).end();
		},
		async (origin) => {
			const logLines: string[] = [];
			const updater = createDesktopUpdater({
				currentVersion: "0.1.5",
				arch: "arm64",
				platform: "darwin",
				isPackaged: true,
				bundlePath: targetApp,
				downloadDir: join(dir, "updates"),
				env: {
					PUPA_UPDATE_URL: `${origin}/repos/fjhdream/pupa/releases/latest`,
					PATH: process.env.PATH,
				},
				ghCommand: ghShim,
				log: createLogger((line) => {
					logLines.push(line);
				}),
			});

			const rejected = await updater.check();
			assert.equal(rejected.kind, "error");
			if (rejected.kind === "error") {
				assert.match(rejected.message, /sha256-mismatch/);
			}
			assert.equal(updater.state().kind, "error");
			assert.equal(authHeadersSeen[0], undefined);
			assert.equal(authHeadersSeen[1], `Bearer ${secretToken}`);
			assert.deepEqual(cdnAuthHeadersSeen, [undefined, undefined]);
			assert.deepEqual(
				readdirSync(appsDir).filter((name) => name.startsWith(".pupa-update-")),
				[],
			);

			serveTamperedZip = false;
			const succeeded = await updater.check();
			assert.deepEqual(succeeded, { kind: "ready", version: "0.2.0" });
			const readyState = updater.state();
			assert.equal(readyState.kind, "ready");
			if (readyState.kind === "ready") {
				assert.equal(readyState.relaunchOnQuit, false);
				assert.equal(existsSync(readyState.stagedBundlePath), true);
				assert.equal(
					dirname(dirname(readyState.stagedBundlePath)),
					dirname(readyState.targetBundlePath),
				);
			}
			assert.equal(updater.markRelaunchOnQuit(), true);
			const markedState = updater.state();
			assert.equal(markedState.kind, "ready");
			if (markedState.kind === "ready") {
				assert.equal(markedState.relaunchOnQuit, true);
			}
			assert.equal(
				logLines.some((line) => line.includes(secretToken)),
				false,
			);
			updater.stop();
		},
	);
});

type ZipReply = "whole" | "half-then-cut" | "half-then-silence" | "unavailable";

function withReleaseServer(
	run: (release: {
		updater(): ReturnType<typeof createDesktopUpdater>;
		states: UpdaterState[];
		ranges: Array<string | undefined>;
		downloadDir: string;
		reply(...next: ZipReply[]): void;
		ignoreRanges(): void;
	}) => Promise<void>,
) {
	const dir = makeTempDir("pupa-resumed-update-");
	const targetApp = join(dir, "Pupa.app");
	const downloadDir = join(dir, "updates");
	createSignedAppBundle(targetApp, "0.1.5");
	const states: UpdaterState[] = [];
	const ranges: Array<string | undefined> = [];
	let replies: ZipReply[] = [];
	let honorsRanges = true;

	return withHttpServer(
		(req, res, origin) => {
			if (req.url === "/latest") {
				res.end(
					JSON.stringify({
						tag_name: "v0.2.0",
						assets: [
							{
								name: releaseManifestName,
								url: `${origin}/manifest`,
								size: fixtureManifestBytes.length,
							},
							{
								name: archiveName,
								url: `${origin}/zip`,
								size: fixtureZipBytes.length,
							},
						],
					}),
				);
				return;
			}
			if (req.url === "/manifest") {
				res.end(fixtureManifestBytes);
				return;
			}
			ranges.push(req.headers.range);
			const reply = replies.shift() ?? "whole";
			if (reply === "unavailable") {
				res.writeHead(503).end();
				return;
			}
			const start = honorsRanges
				? Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0)
				: 0;
			const rest = fixtureZipBytes.subarray(start);
			res.writeHead(start === 0 ? 200 : 206, {
				"content-length": rest.length,
			});
			if (reply === "whole") {
				res.end(rest);
				return;
			}
			res.write(rest.subarray(0, Math.ceil(rest.length / 2)), () => {
				if (reply === "half-then-cut") setTimeout(() => res.destroy(), 50);
			});
		},
		(origin) =>
			run({
				updater: () =>
					createDesktopUpdater({
						currentVersion: "0.1.5",
						arch: "arm64",
						platform: "darwin",
						isPackaged: true,
						bundlePath: targetApp,
						updateUrl: `${origin}/latest`,
						downloadDir,
						stallMs: 400,
						retryMs: 10,
						env: {},
						log: createLogger(() => {}),
						onChange: (state) => states.push(state),
					}),
				states,
				ranges,
				downloadDir,
				reply: (...next) => {
					replies = next;
				},
				ignoreRanges: () => {
					honorsRanges = false;
				},
			}),
	);
}

function half() {
	return Math.ceil(fixtureZipBytes.length / 2);
}

for (const interruption of ["half-then-cut", "half-then-silence"] as const) {
	test(
		`a download continues where it stopped: ${interruption}`,
		{
			skip: process.platform !== "darwin",
		},
		() =>
			withReleaseServer(async ({ updater, states, ranges, reply }) => {
				reply(interruption);
				assert.deepEqual(await updater().check(), {
					kind: "ready",
					version: "0.2.0",
				});
				assert.deepEqual(ranges, [undefined, `bytes=${half()}-`]);
				const percents = states.flatMap((state) =>
					state.kind === "downloading" ? [state.percent] : [],
				);
				assert.ok(percents.includes(50));
				assert.deepEqual(
					percents,
					percents.toSorted((left, right) => left - right),
				);
			}),
	);
}

test(
	"a download that failed is continued after Pupa restarts",
	{
		skip: process.platform !== "darwin",
	},
	() =>
		withReleaseServer(async ({ updater, ranges, downloadDir, reply }) => {
			reply("half-then-cut", "unavailable", "unavailable", "unavailable");
			const failed = await updater().check();
			assert.equal(failed.kind, "error");
			assert.equal(ranges.length, 4);

			writeFileSync(join(downloadDir, "older-release.zip"), "old");
			ranges.length = 0;
			assert.deepEqual(await updater().check(), {
				kind: "ready",
				version: "0.2.0",
			});
			assert.deepEqual(ranges, [`bytes=${half()}-`]);
			assert.equal(existsSync(downloadDir), false);
		}),
);

test(
	"a server that ignores ranges sends the whole archive again",
	{
		skip: process.platform !== "darwin",
	},
	() =>
		withReleaseServer(async ({ updater, ranges, reply, ignoreRanges }) => {
			ignoreRanges();
			reply("half-then-cut");
			assert.deepEqual(await updater().check(), {
				kind: "ready",
				version: "0.2.0",
			});
			assert.equal(ranges.length, 2);
		}),
);

test(
	"a damaged partial download is thrown away",
	{
		skip: process.platform !== "darwin",
	},
	() =>
		withReleaseServer(async ({ updater, ranges, downloadDir, reply }) => {
			reply("half-then-cut", "unavailable", "unavailable", "unavailable");
			await updater().check();
			const [partial] = readdirSync(downloadDir);
			assert.ok(partial !== undefined);
			writeFileSync(join(downloadDir, partial), Buffer.alloc(half()));

			const damaged = await updater().check();
			assert.equal(damaged.kind, "error");
			if (damaged.kind === "error") {
				assert.match(damaged.message, /sha256-mismatch/);
			}
			assert.deepEqual(readdirSync(downloadDir), []);

			ranges.length = 0;
			assert.deepEqual(await updater().check(), {
				kind: "ready",
				version: "0.2.0",
			});
			assert.deepEqual(ranges, [undefined]);
		}),
);
