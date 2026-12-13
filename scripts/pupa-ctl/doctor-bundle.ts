import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	createDiagnosticHub,
	type DiagnosticBundle,
	type DiagnosticFault,
	type DiagnosticSink,
	encodeCanonicalJson,
	encodeClipboardMarkdownKv16KB,
	formatTextUtf8Bytes,
	type Redacted,
	type RedactionPolicy,
	scrubText,
} from "../../packages/contract/src/diagnostics/index.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";

export const DEFAULT_DOCTOR_BUNDLE_MAX_BYTES = 256 * 1024;
export const DEFAULT_LOG_TAIL_LINES = 25;
const MAX_LOG_TAIL_READ_BYTES = 32 * 1024;

export type DoctorCheck = Readonly<{
	name: string;
	ok: boolean;
	detail: string;
}>;

export type DoctorBundleFormat = "json" | "text";

export type DoctorBundleSinkOptions = Readonly<{
	outPath?: string;
	format?: DoctorBundleFormat;
	maxBytes?: number;
	write?: (chunk: string) => void;
}>;

export type DoctorBundleSinkContext = Readonly<{
	outPath?: string;
	format?: DoctorBundleFormat;
	maxBytes?: number;
}>;

export type DoctorBundleSinkResult =
	| { ok: true; method: "file"; bytes: number; location: string }
	| { ok: true; method: "stdout"; bytes: number }
	| { ok: false; reason: string; fallbackText?: string };

export type DoctorBundleSink = Readonly<{
	id: string;
	emit: (
		bundle: Redacted<DiagnosticBundle>,
		context?: DoctorBundleSinkContext,
	) => Promise<DoctorBundleSinkResult>;
}>;

export type EmitDoctorBundleInput = Readonly<{
	session: string;
	checks: readonly DoctorCheck[];
	hasSessionRecord: boolean;
	leftoverProcesses?: number;
	serverLogPath?: string;
	daemonLogPath?: string;
	serverLogTail?: readonly string[];
	maxLogTailLines?: number;
	outPath?: string;
	format?: DoctorBundleFormat;
	maxBytes?: number;
	identityMode?: RedactionPolicy["identityMode"];
	workspaceRoots?: readonly string[];
	env?: NodeJS.ProcessEnv;
	appVersion?: string;
	clock?: () => string;
	write?: (chunk: string) => void;
}>;

export type EmitDoctorBundleResult = Readonly<{
	allOk: boolean;
	result: DoctorBundleSinkResult;
}>;

const readPackageVersion = (): string => {
	try {
		const raw = readFileSync(
			new URL("../../package.json", import.meta.url),
			"utf8",
		);
		const parsed: unknown = JSON.parse(raw);
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			"version" in parsed &&
			typeof parsed.version === "string" &&
			parsed.version.length > 0
		) {
			return parsed.version;
		}
	} catch {}
	return process.env.npm_package_version ?? "0.0.0";
};

const defaultAppVersion = readPackageVersion();

const resolveIdentityMode = (
	explicit?: RedactionPolicy["identityMode"],
	env: NodeJS.ProcessEnv = process.env,
): RedactionPolicy["identityMode"] => {
	if (explicit !== undefined) return explicit;
	return env.PUPA_DIAG_IDENTITY_MODE?.trim().toLowerCase() === "internal-team"
		? "internal-team"
		: "strict";
};

const readRedactedLogTail = (
	logPath: string | undefined,
	maxLines: number,
	policy: RedactionPolicy,
): string[] | undefined => {
	if (logPath === undefined || logPath === "") return undefined;
	const lineCap = Math.max(0, Math.floor(maxLines));
	if (lineCap === 0) return undefined;
	const stat = lstatSync(logPath, { throwIfNoEntry: false });
	if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
		return undefined;
	}
	let fd: number | undefined;
	try {
		fd = openSync(logPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const size = fstatSync(fd).size;
		if (size <= 0) return undefined;
		const toRead = Math.min(size, MAX_LOG_TAIL_READ_BYTES);
		const start = size - toRead;
		const buffer = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const read = readSync(
				fd,
				buffer,
				offset,
				toRead - offset,
				start + offset,
			);
			if (read <= 0) break;
			offset += read;
		}
		if (offset === 0) return undefined;
		let text = buffer.subarray(0, offset).toString("utf8");
		if (start > 0) {
			const firstNewline = text.indexOf("\n");
			if (firstNewline < 0) return undefined;
			text = text.slice(firstNewline + 1);
		}
		const lines = text
			.split(/\r?\n/)
			.filter((line) => line.trim().length > 0)
			.slice(-lineCap)
			.map((line) => scrubText(line, policy));
		return lines.length > 0 ? lines : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
};

const collectFailedLogTail = (
	input: EmitDoctorBundleInput,
	policy: RedactionPolicy,
): string[] | undefined => {
	const maxLines = Math.max(
		0,
		Math.floor(input.maxLogTailLines ?? DEFAULT_LOG_TAIL_LINES),
	);
	if (maxLines === 0) return undefined;
	if (input.serverLogTail !== undefined) {
		const cleaned = input.serverLogTail
			.filter((line) => line.trim().length > 0)
			.slice(-maxLines)
			.map((line) => scrubText(line, policy));
		return cleaned.length > 0 ? cleaned : undefined;
	}
	for (const candidate of [input.serverLogPath, input.daemonLogPath]) {
		const tail = readRedactedLogTail(candidate, maxLines, policy);
		if (tail !== undefined) return tail;
	}
	return undefined;
};

const writeAtomicFile = (
	outPath: string,
	text: string,
	bytes: number,
): DoctorBundleSinkResult => {
	if (outPath.trim() === "") {
		return { ok: false, reason: "invalid_out_path", fallbackText: text };
	}
	const existing = lstatSync(outPath, { throwIfNoEntry: false });
	if (existing?.isSymbolicLink()) {
		return { ok: false, reason: "out_path_is_symlink", fallbackText: text };
	}
	if (existing?.isDirectory()) {
		return { ok: false, reason: "out_path_is_directory", fallbackText: text };
	}

	const tmpPath = `${outPath}.tmp`;
	const tmpExisting = lstatSync(tmpPath, { throwIfNoEntry: false });
	if (tmpExisting?.isSymbolicLink()) {
		return { ok: false, reason: "tmp_path_is_symlink", fallbackText: text };
	}

	let fd: number | undefined;
	let tmpWritten = false;
	try {
		mkdirSync(dirname(outPath), { recursive: true });
		const openFlags =
			constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_TRUNC |
			(constants.O_NOFOLLOW ?? 0);
		fd = openSync(tmpPath, openFlags, 0o600);
		tmpWritten = true;
		fchmodSync(fd, 0o600);
		writeFileSync(fd, text, "utf8");
		closeSync(fd);
		fd = undefined;

		const recheck = lstatSync(outPath, { throwIfNoEntry: false });
		if (recheck?.isSymbolicLink()) {
			rmSync(tmpPath, { force: true });
			tmpWritten = false;
			return { ok: false, reason: "out_path_is_symlink", fallbackText: text };
		}

		renameSync(tmpPath, outPath);
		tmpWritten = false;
		return { ok: true, method: "file", bytes, location: outPath };
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		if (tmpWritten) {
			try {
				rmSync(tmpPath, { force: true });
			} catch {}
		}
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			reason: `write_failed: ${message}`,
			fallbackText: text,
		};
	}
};

export const createDoctorBundleSink = (
	options: DoctorBundleSinkOptions = {},
): DoctorBundleSink =>
	({
		id: "pupa-ctl-doctor-bundle",
		async emit(
			bundle: Redacted<DiagnosticBundle>,
			context?: DoctorBundleSinkContext,
		): Promise<DoctorBundleSinkResult> {
			const format = context?.format ?? options.format ?? "json";
			const maxBytes = context?.maxBytes ?? options.maxBytes;
			const outPath = context?.outPath ?? options.outPath;

			const text =
				format === "text"
					? encodeClipboardMarkdownKv16KB(
							bundle,
							maxBytes === undefined ? undefined : { maxBytes },
						)
					: encodeCanonicalJson(bundle, {
							maxBytes: maxBytes ?? DEFAULT_DOCTOR_BUNDLE_MAX_BYTES,
						});
			const bytes = formatTextUtf8Bytes(text);

			if (outPath !== undefined) {
				return writeAtomicFile(outPath, text, bytes);
			}

			try {
				if (options.write !== undefined) {
					options.write(text);
				} else {
					process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
				}
				return { ok: true, method: "stdout", bytes };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					reason: `stdout_write_failed: ${message}`,
					fallbackText: text,
				};
			}
		},
	}) satisfies DiagnosticSink<DoctorBundleSinkContext>;

export const emitDoctorBundle = async (
	input: EmitDoctorBundleInput,
): Promise<EmitDoctorBundleResult> => {
	const identityMode = resolveIdentityMode(input.identityMode, input.env);
	const policy: RedactionPolicy = {
		identityMode,
		...(input.workspaceRoots === undefined
			? {}
			: { workspaceRoots: input.workspaceRoots }),
	};
	const allOk = input.checks.every((check) => check.ok);
	const failedChecks = input.checks
		.filter((check) => !check.ok)
		.map((check) => check.name);
	const failedLogTail = allOk ? undefined : collectFailedLogTail(input, policy);
	const leftoverProcesses = input.leftoverProcesses ?? 0;

	const hub = createDiagnosticHub({
		surface: "cli",
		runtime: {
			appVersion: input.appVersion ?? defaultAppVersion,
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			os: `${process.platform}-${process.arch}`,
			engine: `pupa-ctl / node ${process.version}`,
			mode: "local",
		},
		defaultPolicy: policy,
		...(input.clock === undefined ? {} : { clock: input.clock }),
	});

	hub.registerContributor({
		id: "doctor_checks",
		priority: 95,
		collectSync: () => ({
			session: input.session,
			allOk,
			checkCount: input.checks.length,
			failedChecks,
			checks: input.checks.map((check) => ({
				name: check.name,
				ok: check.ok,
				detail: check.detail,
			})),
		}),
	});

	hub.registerContributor({
		id: "cli_runtime",
		priority: 70,
		collectSync: () => ({
			nodeVersion: process.version,
			platform: process.platform,
			arch: process.arch,
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			identityMode,
			hasSessionRecord: input.hasSessionRecord,
			leftoverProcesses,
			...(failedLogTail === undefined ? {} : { serverLogTail: failedLogTail }),
		}),
	});

	if (allOk) {
		hub.recordEvent({
			level: "info",
			domain: "pupa-ctl",
			event: "doctor.passed",
			fields: {
				session: input.session,
				checkCount: input.checks.length,
				hasSessionRecord: input.hasSessionRecord,
			},
		});
	} else {
		for (const check of input.checks) {
			if (!check.ok) {
				hub.recordEvent({
					level: "error",
					domain: "pupa-ctl",
					event: "doctor.check_failed",
					fields: {
						session: input.session,
						check: check.name,
						detail: check.detail,
					},
				});
			}
		}
	}

	const fault: DiagnosticFault = {
		kind: "domain",
		domain: "pupa-ctl",
		visibility: allOk ? "manual-capture" : "ui-visible",
		faultClass: "system",
		code: allOk ? "doctor_healthy" : "doctor_failed",
		surfaceMessage: allOk
			? `pupa-ctl doctor passed (${input.checks.length} checks) for session ${input.session}`
			: `pupa-ctl doctor failed (${failedChecks.length}/${input.checks.length}: ${failedChecks.join(", ")}) for session ${input.session}`,
		primarySlice: "doctor_checks",
	};

	const sink = createDoctorBundleSink({
		...(input.outPath === undefined ? {} : { outPath: input.outPath }),
		...(input.format === undefined ? {} : { format: input.format }),
		...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
		...(input.write === undefined ? {} : { write: input.write }),
	});

	const rawResult = await hub.emit(sink, { fault, policy });
	const result: DoctorBundleSinkResult = rawResult.ok
		? rawResult.method === "file" && input.outPath !== undefined
			? {
					ok: true,
					method: "file",
					bytes: rawResult.bytes,
					location: input.outPath,
				}
			: { ok: true, method: "stdout", bytes: rawResult.bytes }
		: rawResult;

	return { allOk, result };
};
