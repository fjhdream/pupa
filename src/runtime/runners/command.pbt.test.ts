import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { pbtOptions } from "../../../packages/contract/src/pbt.ts";
import { unsandboxedStartupVariables } from "../../../packages/contract/src/permissions.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import { launchOutsideWorkspace } from "./command.ts";
import {
	commandNames,
	envWithSafePath,
	lookupCommand,
	pathOutside,
	spawnTarget,
	trustedCommand,
	withoutNodeStartup,
} from "./command-lookup.ts";
import {
	blockedLaunchRoots,
	confineRuntimeDir,
	scratchDirFor,
} from "./confine.ts";
import { confineHookCommand, selectHookExecutable } from "./hook-command.ts";

const strictWithin = (root: string, candidate: string): boolean => {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate === root || candidate.startsWith(prefix);
};

const writeExec = (filePath: string, content = "#!/bin/sh\n"): void => {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, content);
	chmodSync(filePath, 0o755);
};

const withTempRoot = (work: (root: string) => void): void => {
	const raw = mkdtempSync(join(tmpdir(), "pupa-pbt-cmd-"));
	const root = realpathSync.native(raw);
	try {
		work(root);
	} finally {
		rmSync(raw, { recursive: true, force: true });
	}
};

const realOrSelf = (target: string): string => {
	try {
		return realpathSync.native(target);
	} catch {
		return target;
	}
};

const isInAnyRoot = (roots: readonly string[], candidate: string): boolean => {
	const realCandidate = realOrSelf(candidate);
	return roots.some((root) => {
		const realRoot = realOrSelf(root);
		return (
			strictWithin(root, candidate) ||
			strictWithin(root, realCandidate) ||
			strictWithin(realRoot, candidate) ||
			strictWithin(realRoot, realCandidate)
		);
	});
};

const envPathWithKey = (
	pathKey: "PATH" | "Path",
	entries: readonly string[],
	extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv => ({
	...extra,
	[pathKey]: entries.join(delimiter),
});

test("PBT: lookupCommand and launchOutsideWorkspace never return executables inside workspace, scratch, or runtime (including relative PATH & pathBase)", () => {
	const scenarioArb = fc.record({
		command: fc.constantFrom("claude", "codex", "grok", "my-tool"),
		wsSubdir: fc.constantFrom("", "bin", "node_modules/.bin", ".bin"),
		scratchSubdir: fc.constantFrom("", "bin", "tools"),
		hasWsDecoy: fc.boolean(),
		hasDefaultScratchDecoy: fc.boolean(),
		hasCustomScratchDecoy: fc.boolean(),
		hasOutsideSymlinkToWs: fc.boolean(),
		hasOutsideSymlinkToScratch: fc.boolean(),
		hasSafeInSafeBin: fc.boolean(),
		hasSafeInPathBase: fc.boolean(),
		useRelativePathEntries: fc.boolean(),
		pathKey: fc.constantFrom<"PATH" | "Path">("PATH", "Path"),
		orderSeed: fc.integer({ min: 0, max: 5 }),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				const workspace = join(root, "work");
				const pathBase = join(root, "machine-cwd");
				const customScratch = join(root, "custom-scratch");
				const safeBin = join(root, "safe-bin");
				const outsideLinks = join(root, "outside-links");
				const defaultScratch = scratchDirFor(workspace);

				mkdirSync(workspace, { recursive: true });
				mkdirSync(pathBase, { recursive: true });
				mkdirSync(customScratch, { recursive: true });
				mkdirSync(safeBin, { recursive: true });
				mkdirSync(outsideLinks, { recursive: true });

				try {
					const wsDecoyDir =
						scenario.wsSubdir === ""
							? workspace
							: join(workspace, scenario.wsSubdir);
					const customScratchDecoyDir =
						scenario.scratchSubdir === ""
							? customScratch
							: join(customScratch, scenario.scratchSubdir);
					const defaultScratchDecoyDir = join(defaultScratch, "bin");

					const wsDecoy = join(wsDecoyDir, scenario.command);
					const customScratchDecoy = join(
						customScratchDecoyDir,
						scenario.command,
					);
					const defaultScratchDecoy = join(
						defaultScratchDecoyDir,
						scenario.command,
					);
					const safeBinExec = join(safeBin, scenario.command);
					const pathBaseExec = join(pathBase, scenario.command);

					if (scenario.hasWsDecoy) writeExec(wsDecoy);
					if (scenario.hasCustomScratchDecoy) writeExec(customScratchDecoy);
					if (scenario.hasDefaultScratchDecoy) writeExec(defaultScratchDecoy);
					if (scenario.hasSafeInSafeBin) writeExec(safeBinExec);
					if (scenario.hasSafeInPathBase) writeExec(pathBaseExec);

					const linkWsDir = join(outsideLinks, "link-ws");
					const linkScratchDir = join(outsideLinks, "link-scratch");
					if (scenario.hasOutsideSymlinkToWs && scenario.hasWsDecoy) {
						mkdirSync(linkWsDir, { recursive: true });
						symlinkSync(wsDecoy, join(linkWsDir, scenario.command));
					}
					if (
						scenario.hasOutsideSymlinkToScratch &&
						scenario.hasCustomScratchDecoy
					) {
						mkdirSync(linkScratchDir, { recursive: true });
						symlinkSync(
							customScratchDecoy,
							join(linkScratchDir, scenario.command),
						);
					}

					const toEntry = (dir: string) =>
						scenario.useRelativePathEntries
							? relative(pathBase, dir) || "."
							: dir;

					const entries: string[] = [
						"",
						toEntry(wsDecoyDir),
						toEntry(customScratchDecoyDir),
						...(scenario.hasDefaultScratchDecoy
							? [defaultScratchDecoyDir]
							: []),
						...(scenario.hasOutsideSymlinkToWs && scenario.hasWsDecoy
							? [linkWsDir]
							: []),
						...(scenario.hasOutsideSymlinkToScratch &&
						scenario.hasCustomScratchDecoy
							? [linkScratchDir]
							: []),
						...(scenario.hasSafeInPathBase ? ["."] : []),
						...(scenario.hasSafeInSafeBin ? [toEntry(safeBin)] : []),
					];

					// Rotate entries deterministically to exercise varied PATH orderings
					const shift =
						entries.length === 0 ? 0 : scenario.orderSeed % entries.length;
					const ordered = [...entries.slice(shift), ...entries.slice(0, shift)];

					const env = envPathWithKey(scenario.pathKey, ordered);
					const blocked = blockedLaunchRoots(workspace, customScratch);
					const looked = lookupCommand(
						scenario.command,
						pathBase,
						env,
						blocked,
					);

					const hasAnySafe =
						scenario.hasSafeInSafeBin || scenario.hasSafeInPathBase;
					const hasAnyBlocked =
						scenario.hasWsDecoy ||
						scenario.hasCustomScratchDecoy ||
						scenario.hasDefaultScratchDecoy;

					if (looked.kind === "found") {
						assert.equal(
							isInAnyRoot(blocked, looked.path),
							false,
							`lookupCommand returned blocked executable: ${looked.path}`,
						);
						assert.equal(
							hasAnySafe,
							true,
							`lookupCommand found ${looked.path} when no safe executable existed`,
						);
						const launched = launchOutsideWorkspace(
							scenario.command,
							workspace,
							env,
							"TestCLI",
							pathBase,
							customScratch,
						);
						assert.equal(launched.command, looked.path);
						assert.equal(isInAnyRoot(blocked, launched.command), false);
						// Child PATH must have no entry resolving inside blocked roots from workspace cwd
						const childPath = launched.env[scenario.pathKey] ?? "";
						for (const dir of childPath.split(delimiter).filter(Boolean)) {
							const abs = isAbsolute(dir) ? dir : join(workspace, dir);
							assert.equal(
								isInAnyRoot(blocked, abs),
								false,
								`launchOutsideWorkspace kept blocked dir ${dir} (resolved ${abs})`,
							);
						}
					} else if (hasAnySafe) {
						assert.fail(
							`expected lookupCommand to find safe executable, got ${looked.kind}`,
						);
					} else if (hasAnyBlocked) {
						assert.equal(looked.kind, "blocked");
						assert.throws(
							() =>
								launchOutsideWorkspace(
									scenario.command,
									workspace,
									env,
									"TestCLI",
									pathBase,
									customScratch,
								),
							(error: unknown) =>
								error instanceof RunnerFailedError &&
								error.failure.reason === "agent",
						);
					} else {
						assert.equal(looked.kind, "missing");
					}

					// Direct slash-containing command pointing inside workspace/scratch is always blocked
					if (scenario.hasWsDecoy) {
						const direct = lookupCommand(wsDecoy, pathBase, env, blocked);
						assert.equal(direct.kind, "blocked");
					}
					if (scenario.hasCustomScratchDecoy) {
						const direct = lookupCommand(
							customScratchDecoy,
							pathBase,
							env,
							blocked,
						);
						assert.equal(direct.kind, "blocked");
					}
				} finally {
					rmSync(defaultScratch, { recursive: true, force: true });
				}
			});
		}),
		pbtOptions("command/lookup-workspace-scratch-and-relative-path", {
			runs: 50,
			examples: [
				// 8d1db65: relative PATH "." with decoy in workspace and real binary in pathBase
				[
					{
						command: "codex",
						wsSubdir: "",
						scratchSubdir: "",
						hasWsDecoy: true,
						hasDefaultScratchDecoy: false,
						hasCustomScratchDecoy: false,
						hasOutsideSymlinkToWs: false,
						hasOutsideSymlinkToScratch: false,
						hasSafeInSafeBin: false,
						hasSafeInPathBase: true,
						useRelativePathEntries: true,
						pathKey: "PATH",
						orderSeed: 0,
					},
				],
				// ea0f1ee: workspace + scratch decoys + outside symlink before safe bin
				[
					{
						command: "claude",
						wsSubdir: "node_modules/.bin",
						scratchSubdir: "bin",
						hasWsDecoy: true,
						hasDefaultScratchDecoy: true,
						hasCustomScratchDecoy: true,
						hasOutsideSymlinkToWs: true,
						hasOutsideSymlinkToScratch: true,
						hasSafeInSafeBin: true,
						hasSafeInPathBase: false,
						useRelativePathEntries: false,
						pathKey: "Path",
						orderSeed: 0,
					},
				],
			],
		}),
	);
});

test("PBT: lookupCommand('grok') accepts .grok/bin/grok (direct or symlinked outside .grok) and never returns workspace, scratch, or runtime decoys", () => {
	const scenarioArb = fc.record({
		hasGrokDirect: fc.boolean(),
		hasGrokSymlinkOut: fc.boolean(),
		hasWsGrokDecoy: fc.boolean(),
		hasScratchGrokDecoy: fc.boolean(),
		hasOutsideSymlinkToWs: fc.boolean(),
		hasOutsideSymlinkToScratch: fc.boolean(),
		useRelativeGrokPath: fc.boolean(),
		orderSeed: fc.integer({ min: 0, max: 5 }),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				const workspace = join(root, "work");
				const scratch = join(root, "scratch");
				const homeDir = join(root, "home");
				const grokBin = join(homeDir, ".grok", "bin");
				const grokSymDir = join(homeDir, ".grok", "shims");
				const grokDownloadsDir = join(root, "downloads", "grok-1.0.106");
				const outsideToWsDir = join(root, "outside-to-ws");
				const outsideToScratchDir = join(root, "outside-to-scratch");

				mkdirSync(workspace, { recursive: true });
				mkdirSync(scratch, { recursive: true });
				mkdirSync(grokBin, { recursive: true });
				mkdirSync(grokSymDir, { recursive: true });
				mkdirSync(grokDownloadsDir, { recursive: true });
				mkdirSync(outsideToWsDir, { recursive: true });
				mkdirSync(outsideToScratchDir, { recursive: true });

				const grokDirectExec = join(grokBin, "grok");
				const grokDownloadedReal = join(grokDownloadsDir, "grok");
				const grokSymlinkPath = join(grokSymDir, "grok");
				const wsGrokDecoy = join(workspace, "grok");
				const scratchGrokDecoy = join(scratch, "grok");

				if (scenario.hasGrokDirect) writeExec(grokDirectExec);
				if (scenario.hasGrokSymlinkOut) {
					writeExec(grokDownloadedReal);
					symlinkSync(grokDownloadedReal, grokSymlinkPath);
				}
				if (scenario.hasWsGrokDecoy) {
					writeExec(wsGrokDecoy);
					if (scenario.hasOutsideSymlinkToWs) {
						symlinkSync(wsGrokDecoy, join(outsideToWsDir, "grok"));
					}
				}
				if (scenario.hasScratchGrokDecoy) {
					writeExec(scratchGrokDecoy);
					if (scenario.hasOutsideSymlinkToScratch) {
						symlinkSync(scratchGrokDecoy, join(outsideToScratchDir, "grok"));
					}
				}

				const entries: string[] = [
					workspace,
					scratch,
					...(scenario.hasWsGrokDecoy && scenario.hasOutsideSymlinkToWs
						? [outsideToWsDir]
						: []),
					...(scenario.hasScratchGrokDecoy &&
					scenario.hasOutsideSymlinkToScratch
						? [outsideToScratchDir]
						: []),
					...(scenario.hasGrokDirect
						? [scenario.useRelativeGrokPath ? ".grok/bin" : grokBin]
						: []),
					...(scenario.hasGrokSymlinkOut
						? [scenario.useRelativeGrokPath ? ".grok/shims" : grokSymDir]
						: []),
				];
				const shift =
					entries.length === 0 ? 0 : scenario.orderSeed % entries.length;
				const ordered = [...entries.slice(shift), ...entries.slice(0, shift)];

				const blocked = blockedLaunchRoots(workspace, scratch);
				const looked = lookupCommand(
					"grok",
					homeDir,
					{ PATH: ordered.join(delimiter) },
					blocked,
				);

				const hasSafe = scenario.hasGrokDirect || scenario.hasGrokSymlinkOut;
				const hasBlocked =
					scenario.hasWsGrokDecoy || scenario.hasScratchGrokDecoy;
				const validSafePaths = [
					...(scenario.hasGrokDirect
						? [realpathSync.native(grokDirectExec)]
						: []),
					...(scenario.hasGrokSymlinkOut
						? [realpathSync.native(grokDownloadedReal)]
						: []),
				];

				if (looked.kind === "found") {
					assert.equal(
						isInAnyRoot(blocked, looked.path),
						false,
						`lookupCommand('grok') returned blocked executable: ${looked.path}`,
					);
					assert.equal(
						validSafePaths.includes(looked.path),
						true,
						`lookupCommand('grok') returned unexpected path: ${looked.path}`,
					);
				} else if (hasSafe) {
					assert.fail(
						`expected lookupCommand('grok') to find .grok executable, got ${looked.kind}`,
					);
				} else if (hasBlocked) {
					assert.equal(looked.kind, "blocked");
				} else {
					assert.equal(looked.kind, "missing");
				}
			});
		}),
		pbtOptions("command/grok-lookup-accepts-dot-grok-and-blocks-workspace", {
			runs: 50,
			examples: [
				[
					{
						hasGrokDirect: true,
						hasGrokSymlinkOut: false,
						hasWsGrokDecoy: false,
						hasScratchGrokDecoy: false,
						hasOutsideSymlinkToWs: false,
						hasOutsideSymlinkToScratch: false,
						useRelativeGrokPath: false,
						orderSeed: 0,
					},
				],
				[
					{
						hasGrokDirect: false,
						hasGrokSymlinkOut: true,
						hasWsGrokDecoy: false,
						hasScratchGrokDecoy: false,
						hasOutsideSymlinkToWs: false,
						hasOutsideSymlinkToScratch: false,
						useRelativeGrokPath: false,
						orderSeed: 0,
					},
				],
				[
					{
						hasGrokDirect: true,
						hasGrokSymlinkOut: true,
						hasWsGrokDecoy: true,
						hasScratchGrokDecoy: true,
						hasOutsideSymlinkToWs: true,
						hasOutsideSymlinkToScratch: true,
						useRelativeGrokPath: true,
						orderSeed: 0,
					},
				],
				[
					{
						hasGrokDirect: false,
						hasGrokSymlinkOut: false,
						hasWsGrokDecoy: true,
						hasScratchGrokDecoy: true,
						hasOutsideSymlinkToWs: true,
						hasOutsideSymlinkToScratch: true,
						useRelativeGrokPath: false,
						orderSeed: 0,
					},
				],
			],
		}),
	);
});

test("PBT: pathOutside and envWithSafePath drop workspace/scratch dirs (including relative & symlinked) and dirs whose node resolves inside them", () => {
	const scenarioArb = fc.record({
		wsSubdir: fc.constantFrom("", "bin", "node_modules/.bin", ".bin"),
		scratchSubdir: fc.constantFrom("", "bin"),
		includeRelativeWs: fc.boolean(),
		includeRelativeSafe: fc.boolean(),
		includeLinkedWsDir: fc.boolean(),
		includePoisonedNodeWs: fc.boolean(),
		includePoisonedNodeScratch: fc.boolean(),
		pathKey: fc.constantFrom<"PATH" | "Path">("PATH", "Path"),
		orderSeed: fc.integer({ min: 0, max: 5 }),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				const workspace = join(root, "work");
				const scratch = join(root, "scratch");
				const safeBin = join(root, "safe-bin");
				const safeBin2 = join(root, "safe-bin-2");
				const linkedWsDir = join(root, "linked-ws");
				const poisonedWsNodeDir = join(root, "poisoned-ws-node");
				const poisonedScratchNodeDir = join(root, "poisoned-scratch-node");

				const wsDir =
					scenario.wsSubdir === ""
						? workspace
						: join(workspace, scenario.wsSubdir);
				const scratchDir =
					scenario.scratchSubdir === ""
						? scratch
						: join(scratch, scenario.scratchSubdir);

				mkdirSync(wsDir, { recursive: true });
				mkdirSync(scratchDir, { recursive: true });
				mkdirSync(safeBin, { recursive: true });
				mkdirSync(safeBin2, { recursive: true });
				mkdirSync(poisonedWsNodeDir, { recursive: true });
				mkdirSync(poisonedScratchNodeDir, { recursive: true });

				writeExec(join(safeBin, "node"));
				writeExec(join(wsDir, "node"));
				writeExec(join(scratchDir, "node"));

				symlinkSync(wsDir, linkedWsDir);
				symlinkSync(join(wsDir, "node"), join(poisonedWsNodeDir, "node"));
				symlinkSync(
					join(scratchDir, "node"),
					join(poisonedScratchNodeDir, "node"),
				);

				const relSafe = relative(workspace, safeBin2);
				const expectedSafeEntries = [
					safeBin,
					...(scenario.includeRelativeSafe ? [relSafe] : [safeBin2]),
				];

				const entries: string[] = [
					"",
					wsDir,
					scratchDir,
					...(scenario.includeRelativeWs
						? [scenario.wsSubdir === "" ? "." : scenario.wsSubdir]
						: []),
					...(scenario.includeLinkedWsDir ? [linkedWsDir] : []),
					...(scenario.includePoisonedNodeWs ? [poisonedWsNodeDir] : []),
					...(scenario.includePoisonedNodeScratch
						? [poisonedScratchNodeDir]
						: []),
					...expectedSafeEntries,
				];

				const shift =
					entries.length === 0 ? 0 : scenario.orderSeed % entries.length;
				const ordered = [...entries.slice(shift), ...entries.slice(0, shift)];

				const env = envPathWithKey(scenario.pathKey, ordered);
				const blocked = blockedLaunchRoots(workspace, scratch);
				const sanitized = pathOutside(env, workspace, blocked);
				const kept = sanitized === "" ? [] : sanitized.split(delimiter);

				// Every retained directory must be outside all blocked roots and must not hold a poisoned node
				for (const dir of kept) {
					const abs = isAbsolute(dir) ? dir : join(workspace, dir);
					assert.equal(
						isInAnyRoot(blocked, abs),
						false,
						`pathOutside retained blocked directory ${dir} (resolved ${abs})`,
					);
					const nodeCandidate = join(abs, "node");
					try {
						const realNode = realpathSync.native(nodeCandidate);
						assert.equal(
							isInAnyRoot(blocked, realNode),
							false,
							`pathOutside retained directory ${dir} whose node resolves to blocked ${realNode}`,
						);
					} catch {
						// no node binary in this safe dir
					}
				}

				// Safe entries are preserved in their original relative order
				const expectedOrder = ordered.filter((e) =>
					expectedSafeEntries.includes(e),
				);
				assert.deepEqual(kept, expectedOrder);

				// envWithSafePath updates the matching PATH/Path key without mutating original env
				const wrapped = envWithSafePath(env, workspace, blocked);
				assert.equal(wrapped[scenario.pathKey], sanitized);
				assert.notEqual(wrapped, env);
			});
		}),
		pbtOptions("command/path-outside-drops-blocked-and-poisoned-node", {
			runs: 50,
			examples: [
				[
					{
						wsSubdir: "node_modules/.bin",
						scratchSubdir: "bin",
						includeRelativeWs: true,
						includeRelativeSafe: true,
						includeLinkedWsDir: true,
						includePoisonedNodeWs: true,
						includePoisonedNodeScratch: true,
						pathKey: "Path",
						orderSeed: 0,
					},
				],
			],
		}),
	);
});

test("PBT: Windows .cmd/.bat shim inspection, spawnTarget, trustedCommand, and confineHookCommand reject workspace/scratch payloads and binaries", () => {
	const poisonKindArb = fc.constantFrom(
		"payload-symlink-workspace",
		"payload-symlink-scratch",
		"node-exe-symlink-workspace",
		"node-exe-symlink-scratch",
		"dotdot-payload-workspace",
		"subdir-symlink-workspace",
	);

	const scenarioArb = fc.record({
		poisonKind: poisonKindArb,
		ext: fc.constantFrom(".cmd", ".bat"),
		dp0Case: fc.constantFrom("%dp0%", "%DP0%"),
		includeSafeShim: fc.boolean(),
		includeExtensionlessBashShim: fc.boolean(),
		electron: fc.boolean(),
		hookPlatform: fc.constantFrom<NodeJS.Platform>("darwin", "linux", "win32"),
	});

	fc.assert(
		fc.property(scenarioArb, (scenario) => {
			withTempRoot((root) => {
				const workspace = join(root, "work");
				const scratch = join(root, "scratch");
				const poisonDir = join(root, "poison-bin");
				const safeDir = join(root, "safe-bin");
				const systemRoot = join(root, "win-system");

				mkdirSync(join(workspace, "sub"), { recursive: true });
				mkdirSync(join(scratch, "sub"), { recursive: true });
				mkdirSync(poisonDir, { recursive: true });
				mkdirSync(safeDir, { recursive: true });
				mkdirSync(join(systemRoot, "System32"), { recursive: true });

				const wsPayload = join(workspace, "cli.js");
				const scratchPayload = join(scratch, "cli.js");
				const wsNodeExe = join(workspace, "node.exe");
				const scratchNodeExe = join(scratch, "node.exe");
				writeFileSync(wsPayload, "");
				writeFileSync(scratchPayload, "");
				writeFileSync(wsNodeExe, "");
				writeFileSync(scratchNodeExe, "");

				let poisonShimContent: string;
				switch (scenario.poisonKind) {
					case "payload-symlink-workspace":
						symlinkSync(wsPayload, join(poisonDir, "cli.js"));
						poisonShimContent = `@ECHO off\r\n"%_prog%" "${scenario.dp0Case}\\cli.js" %*\r\n`;
						break;
					case "payload-symlink-scratch":
						symlinkSync(scratchPayload, join(poisonDir, "cli.js"));
						poisonShimContent = `@ECHO off\r\n"%_prog%" "${scenario.dp0Case}\\cli.js" %*\r\n`;
						break;
					case "node-exe-symlink-workspace":
						symlinkSync(wsNodeExe, join(poisonDir, "node.exe"));
						writeFileSync(join(poisonDir, "cli.js"), "");
						poisonShimContent = `@ECHO off\r\nIF EXIST "${scenario.dp0Case}\\node.exe" SET "_prog=${scenario.dp0Case}\\node.exe"\r\n"%_prog%" "${scenario.dp0Case}\\cli.js" %*\r\n`;
						break;
					case "node-exe-symlink-scratch":
						symlinkSync(scratchNodeExe, join(poisonDir, "node.exe"));
						writeFileSync(join(poisonDir, "cli.js"), "");
						poisonShimContent = `@ECHO off\r\nIF EXIST "${scenario.dp0Case}\\node.exe" SET "_prog=${scenario.dp0Case}\\node.exe"\r\n"%_prog%" "${scenario.dp0Case}\\cli.js" %*\r\n`;
						break;
					case "dotdot-payload-workspace":
						poisonShimContent = `@ECHO off\r\n"%_prog%" "${scenario.dp0Case}\\..\\work\\cli.js" %*\r\n`;
						break;
					case "subdir-symlink-workspace":
						symlinkSync(join(workspace, "sub"), join(poisonDir, "linked-sub"));
						poisonShimContent = `@ECHO off\r\n"%_prog%" "${scenario.dp0Case}\\linked-sub\\not-yet.js" %*\r\n`;
						break;
					default: {
						const exhaustive: never = scenario.poisonKind;
						throw new Error(`Unhandled poisonKind: ${String(exhaustive)}`);
					}
				}

				const shimName = `claude${scenario.ext}`;
				writeExec(join(poisonDir, shimName), poisonShimContent);

				if (scenario.includeSafeShim) {
					if (scenario.includeExtensionlessBashShim) {
						writeExec(join(safeDir, "claude"), "#!/bin/sh\n");
					}
					writeFileSync(join(safeDir, "node.exe"), "");
					writeFileSync(join(safeDir, "cli.js"), "");
					writeExec(
						join(safeDir, shimName),
						`@ECHO off\r\nIF EXIST "${scenario.dp0Case}\\node.exe" SET "_prog=${scenario.dp0Case}\\node.exe"\r\n"%_prog%" "${scenario.dp0Case}\\cli.js" %*\r\n`,
					);
				}

				const blocked = blockedLaunchRoots(workspace, scratch);
				const env: NodeJS.ProcessEnv = {
					PATH: [
						poisonDir,
						...(scenario.includeSafeShim ? [safeDir] : []),
					].join(delimiter),
					PATHEXT: scenario.ext,
				};

				// commandNames on win32 expands PATHEXT and preserves explicit extension
				assert.deepEqual(commandNames("claude", env, "win32"), [shimName]);
				assert.deepEqual(commandNames(shimName, env, "win32"), [shimName]);

				const looked = lookupCommand(
					"claude",
					workspace,
					env,
					blocked,
					"win32",
				);
				if (scenario.includeSafeShim) {
					assert.equal(looked.kind, "found");
					if (looked.kind !== "found") return;
					assert.equal(
						looked.path,
						realpathSync.native(join(safeDir, shimName)),
					);
					assert.notEqual(
						looked.path,
						realpathSync.native(join(poisonDir, shimName)),
					);
				} else {
					assert.equal(looked.kind, "blocked");
				}

				// trustedCommand, spawnTarget, confineHookCommand reject workspace cmd.exe / taskkill
				writeExec(join(workspace, "taskkill"));
				writeExec(join(workspace, "cmd.exe"));
				const safeTaskkill = join(systemRoot, "System32", "taskkill.exe");
				const safeCmd = join(systemRoot, "System32", "cmd.exe");
				writeExec(safeTaskkill);
				writeExec(safeCmd);

				const winEnv: NodeJS.ProcessEnv = {
					PATH: `${workspace}${delimiter}${scratch}`,
					ComSpec: join(workspace, "cmd.exe"),
					SystemRoot: systemRoot,
				};

				const resolvedKill = trustedCommand(
					"taskkill",
					workspace,
					winEnv,
					blocked,
					"taskkill.exe",
				);
				assert.equal(resolvedKill, realpathSync.native(safeTaskkill));

				const target = spawnTarget(
					join(safeDir, shimName),
					["--version"],
					"win32",
					{ cwd: workspace, env: winEnv, blocked },
				);
				assert.equal(target.command, realpathSync.native(safeCmd));
				assert.equal(target.verbatim, true);

				const hook = confineHookCommand({
					executable: join(safeDir, "node"),
					script: join(safeDir, "confine-hook.ts"),
					workspace,
					electron: scenario.electron,
					platform: scenario.hookPlatform,
					env: winEnv,
					blocked,
				});
				const hookJoined = [hook.command, ...hook.args].join(" ");
				if (scenario.electron) {
					assert.match(hookJoined, /ELECTRON_RUN_AS_NODE=1/);
					if (scenario.hookPlatform === "win32") {
						assert.equal(hook.command, realpathSync.native(safeCmd));
					}
				} else {
					assert.doesNotMatch(hookJoined, /ELECTRON_RUN_AS_NODE/);
				}
			});
		}),
		pbtOptions("command/windows-cmd-shim-and-trusted-commands", {
			runs: 50,
			examples: [
				// ea0f1ee: .cmd shim whose payload links into workspace
				[
					{
						poisonKind: "payload-symlink-workspace",
						ext: ".cmd",
						dp0Case: "%dp0%",
						includeSafeShim: true,
						includeExtensionlessBashShim: true,
						electron: true,
						hookPlatform: "win32",
					},
				],
				// ea0f1ee: .cmd shim whose node.exe links into workspace
				[
					{
						poisonKind: "node-exe-symlink-workspace",
						ext: ".cmd",
						dp0Case: "%DP0%",
						includeSafeShim: false,
						includeExtensionlessBashShim: false,
						electron: false,
						hookPlatform: "darwin",
					},
				],
			],
		}),
	);
});

test("PBT: selectHookExecutable never returns a blocked interpreter and withoutNodeStartup strips all startup vars case-insensitively", () => {
	const execLocationArb = fc.constantFrom(
		"workspace",
		"scratch",
		"default-scratch",
		"runtime",
		"safe",
	);

	fc.assert(
		fc.property(
			execLocationArb,
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			(execLocation, hasSafeNodeOnPath, hasBlockedNodeOnPath, electron) => {
				withTempRoot((root) => {
					const workspace = join(root, "work");
					const customScratch = join(root, "scratch");
					const defaultScratch = scratchDirFor(workspace);
					const runtimeDir = join(root, "runtime");
					const safeBin = join(root, "safe-bin");

					mkdirSync(workspace, { recursive: true });
					mkdirSync(customScratch, { recursive: true });
					mkdirSync(runtimeDir, { recursive: true });
					mkdirSync(safeBin, { recursive: true });

					try {
						const execPathMap = {
							workspace: join(
								workspace,
								"node_modules",
								"electron",
								"Electron",
							),
							scratch: join(customScratch, "bin", "node"),
							"default-scratch": join(defaultScratch, "bin", "node"),
							runtime: join(runtimeDir, "node"),
							safe: join(safeBin, "exec-node"),
						};
						const execPath = execPathMap[execLocation];
						writeExec(execPath);

						const pathEntries: string[] = [];
						if (hasBlockedNodeOnPath) {
							writeExec(join(workspace, "node"));
							writeExec(join(customScratch, "node"));
							pathEntries.push(workspace, customScratch);
						}
						const safeNode = join(safeBin, "node");
						if (hasSafeNodeOnPath) {
							writeExec(safeNode);
							pathEntries.push(safeBin);
						}

						const selected = selectHookExecutable({
							execPath,
							workspace,
							scratchDir: customScratch,
							env: { PATH: pathEntries.join(delimiter) },
							runtimeDir,
							electron,
						});

						// Must NEVER select an interpreter inside workspace or scratch
						const forbiddenExecRoots = [
							workspace,
							customScratch,
							defaultScratch,
						];
						assert.equal(
							isInAnyRoot(forbiddenExecRoots, selected.executable),
							false,
							`selectHookExecutable picked blocked executable: ${selected.executable}`,
						);

						if (execLocation === "safe") {
							assert.equal(selected.executable, realpathSync.native(execPath));
							assert.equal(selected.electron, electron);
							assert.equal(selected.copyFrom, undefined);
						} else if (hasSafeNodeOnPath) {
							assert.equal(selected.executable, realpathSync.native(safeNode));
							assert.equal(selected.electron, false);
							assert.equal(selected.copyFrom, undefined);
						} else {
							assert.equal(selected.executable, join(runtimeDir, "node"));
							assert.equal(selected.electron, electron);
							assert.equal(selected.copyFrom, execPath);
						}
					} finally {
						rmSync(defaultScratch, { recursive: true, force: true });
					}
				});
			},
		),
		pbtOptions("command/select-hook-executable", {
			runs: 40,
			examples: [
				["workspace", true, true, true],
				["default-scratch", false, true, true],
				["safe", false, false, false],
			],
		}),
	);

	// withoutNodeStartup strips every unsandboxedStartupVariables entry regardless of casing
	const startupList = [...unsandboxedStartupVariables];
	const caseVariant = (base: string) =>
		fc
			.array(fc.boolean(), { minLength: base.length, maxLength: base.length })
			.map((mask) =>
				base
					.split("")
					.map((ch, idx) => (mask[idx] ? ch.toUpperCase() : ch))
					.join(""),
			);

	fc.assert(
		fc.property(
			fc.array(
				fc.tuple(
					fc.oneof(
						fc.constantFrom(...startupList).chain(caseVariant),
						fc.constantFrom("PATH", "HOME", "NPM_TOKEN", "LC_ALL", "SAFE_VAR"),
					),
					fc.string({ minLength: 1, maxLength: 20 }),
				),
				{ minLength: 1, maxLength: 16 },
			),
			(entries) => {
				const env: NodeJS.ProcessEnv = {};
				for (const [k, v] of entries) env[k] = v;
				const cleaned = withoutNodeStartup(env);
				for (const key of Object.keys(cleaned)) {
					assert.equal(
						unsandboxedStartupVariables.has(key.toLowerCase()),
						false,
						`withoutNodeStartup leaked startup var: ${key}`,
					);
				}
				for (const [k, v] of Object.entries(env)) {
					if (!unsandboxedStartupVariables.has(k.toLowerCase())) {
						assert.equal(cleaned[k], v);
					}
				}
			},
		),
		pbtOptions("command/without-node-startup", {
			runs: 150,
			examples: [
				[
					[
						["NODE_OPTIONS", "--require ./evil.cjs"],
						["Node_Path", "/work/node_modules"],
						["LD_PRELOAD", "/work/hook.so"],
						["DYLD_INSERT_LIBRARIES", "/work/hook.dylib"],
						["DYLD_VERSIONED_LIBRARY_PATH", "/work/lib"],
						["DYLD_VERSIONED_FRAMEWORK_PATH", "/work/fw"],
						["PATH", "/usr/bin"],
					],
				],
			],
		}),
	);
});

test("PBT: blocked-root containment holds for valid POSIX subdirectories starting with '..' (e.g. '..bin')", () => {
	const dotDotDirArb = fc.constantFrom("..bin", "..cache", "...", "..a");
	const rootKindArb = fc.constantFrom("workspace", "scratch");
	const checkKindArb = fc.constantFrom(
		"lookup-absolute",
		"lookup-relative",
		"path-outside-absolute",
		"path-outside-relative",
		"win32-cmd-shim",
	);

	fc.assert(
		fc.property(
			dotDotDirArb,
			rootKindArb,
			checkKindArb,
			(dirName, rootKind, checkKind) => {
				withTempRoot((root) => {
					const workspace = join(root, "work");
					const scratch = join(root, "scratch");
					const shimDir = join(root, "shim-bin");
					const targetRoot = rootKind === "workspace" ? workspace : scratch;
					const evilDir = join(targetRoot, dirName);

					mkdirSync(workspace, { recursive: true });
					mkdirSync(scratch, { recursive: true });
					mkdirSync(evilDir, { recursive: true });
					mkdirSync(shimDir, { recursive: true });

					const blocked = blockedLaunchRoots(workspace, scratch);
					assert.equal(strictWithin(targetRoot, evilDir), true);

					if (
						checkKind === "lookup-absolute" ||
						checkKind === "lookup-relative"
					) {
						const evilBin = join(evilDir, "claude");
						writeExec(evilBin);
						const pathEntry =
							checkKind === "lookup-relative"
								? relative(targetRoot, evilDir)
								: evilDir;
						const looked = lookupCommand(
							"claude",
							targetRoot,
							{ PATH: pathEntry },
							blocked,
						);
						assert.notEqual(
							looked.kind,
							"found",
							`lookupCommand returned executable inside ${rootKind}/${dirName}: ${looked.kind === "found" ? looked.path : ""}`,
						);
					} else if (
						checkKind === "path-outside-absolute" ||
						checkKind === "path-outside-relative"
					) {
						const pathEntry =
							checkKind === "path-outside-relative"
								? relative(targetRoot, evilDir)
								: evilDir;
						const kept = pathOutside({ PATH: pathEntry }, targetRoot, blocked);
						assert.equal(
							kept,
							"",
							`pathOutside retained blocked directory ${pathEntry} (${evilDir})`,
						);
					} else {
						const evilPayload = join(evilDir, "cli.js");
						writeFileSync(evilPayload, "");
						symlinkSync(evilPayload, join(shimDir, "cli.js"));
						writeExec(
							join(shimDir, "claude.cmd"),
							'@ECHO off\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n',
						);
						const looked = lookupCommand(
							"claude",
							workspace,
							{ PATH: shimDir, PATHEXT: ".cmd" },
							blocked,
							"win32",
						);
						assert.notEqual(
							looked.kind,
							"found",
							`win32 lookupCommand accepted .cmd shim whose payload resolves into ${rootKind}/${dirName}`,
						);
					}
				});
			},
		),
		pbtOptions("command/blocked-root-dotdot-prefixed-subdirs", {
			runs: 40,
			examples: [
				["..bin", "workspace", "lookup-absolute"],
				["..bin", "workspace", "path-outside-relative"],
				["..bin", "scratch", "win32-cmd-shim"],
			],
		}),
	);
});

test("PBT: pathOutside and Windows .cmd shim inspection reject dangling symlinks pointing into workspace or scratch", () => {
	const rootKindArb = fc.constantFrom("workspace", "scratch");
	const checkKindArb = fc.constantFrom(
		"path-outside-dangling-dir",
		"win32-cmd-dangling-payload",
	);

	fc.assert(
		fc.property(
			rootKindArb,
			checkKindArb,
			fc.constantFrom("future-bin", "sub/future-dir", "planted"),
			(rootKind, checkKind, missingName) => {
				withTempRoot((root) => {
					const workspace = join(root, "work");
					const scratch = join(root, "scratch");
					const outside = join(root, "outside");
					mkdirSync(workspace, { recursive: true });
					mkdirSync(scratch, { recursive: true });
					mkdirSync(outside, { recursive: true });

					const targetRoot = rootKind === "workspace" ? workspace : scratch;
					const blocked = blockedLaunchRoots(workspace, scratch);
					const runtime = confineRuntimeDir();
					assert.equal(isInAnyRoot(blocked, runtime), true);

					if (checkKind === "path-outside-dangling-dir") {
						const danglingDir = join(outside, "dangling-bin");
						symlinkSync(join(targetRoot, missingName), danglingDir);
						const kept = pathOutside({ PATH: danglingDir }, workspace, blocked);
						assert.equal(
							kept,
							"",
							`pathOutside retained dangling symlink ${danglingDir} -> ${join(targetRoot, missingName)}`,
						);
					} else {
						const shimDir = join(outside, "shim-bin");
						mkdirSync(shimDir, { recursive: true });
						const danglingTarget = join(targetRoot, `${missingName}.js`);
						symlinkSync(danglingTarget, join(shimDir, "cli.js"));
						writeExec(
							join(shimDir, "claude.cmd"),
							'@ECHO off\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n',
						);
						const looked = lookupCommand(
							"claude",
							workspace,
							{ PATH: shimDir, PATHEXT: ".cmd" },
							blocked,
							"win32",
						);
						assert.notEqual(
							looked.kind,
							"found",
							`win32 lookupCommand accepted .cmd shim with dangling symlink cli.js -> ${danglingTarget}`,
						);
					}
				});
			},
		),
		pbtOptions("command/dangling-symlink-into-blocked-root", {
			runs: 40,
			examples: [
				["workspace", "path-outside-dangling-dir", "future-bin"],
				["workspace", "win32-cmd-dangling-payload", "future"],
			],
		}),
	);
});
