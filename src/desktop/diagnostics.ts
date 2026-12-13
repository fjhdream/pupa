import {
	appendFileSync,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	type CausalContext,
	createDiagnosticHub,
	type DiagnosticEventInput,
	type DiagnosticEventRecord,
	type DiagnosticFault,
	type DiagnosticHub,
	encodeClipboardMarkdownKv16KB,
	type RedactionPolicy,
	redactValue,
	scrubText,
} from "../../packages/contract/src/diagnostics/index.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import {
	type DiagnosticIdentityMode,
	diagnosticIdentityModeFromEnv,
} from "../runtime/diagnostics/index.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { StartupPerf } from "./startup-perf.ts";

export const DIAG_CLIPBOARD_WRITE_CHANNEL =
	"pupa:diag-clipboard-write" as const;
export const DIAG_DESKTOP_SNAPSHOT_CHANNEL =
	"pupa:diag-desktop-snapshot" as const;
export const MAX_CLIPBOARD_PAYLOAD_BYTES = 65_536;
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_TAIL_LINES = 25;
export const DEFAULT_LOG_TAIL_READ_BYTES = 32 * 1024;
export const SEVERE_ALERT_WINDOW_MS = 300_000;

export type DesktopMode = "this-computer" | "server" | "unknown";
export type DesktopShellEnvMode = "inherited" | "probed" | "failed" | "unknown";

export type BootFailureCode = Extract<
	DiagnosticFault,
	{ kind: "desktop_boot_sandbox" }
>["code"];

export type ClipboardWriteValidation =
	| { readonly ok: true; readonly text: string; readonly bytes: number }
	| {
			readonly ok: false;
			readonly reason: "not_string" | "payload_too_large";
	  };

export type DesktopClipboardIpcResult =
	| { readonly ok: true; readonly bytes: number }
	| {
			readonly ok: false;
			readonly reason:
				| "origin_mismatch"
				| "not_string"
				| "payload_too_large"
				| "clipboard_write_failed";
	  };

export type DiagIpcEventLike = {
	readonly senderFrame?: { readonly url?: string } | null;
	readonly sender?: { readonly getURL?: () => string };
};

export type DiagIpcMainLike = {
	handle: (
		channel: string,
		listener: (event: DiagIpcEventLike, ...args: unknown[]) => unknown,
	) => void;
	removeHandler?: (channel: string) => void;
};

export type DiagClipboardLike = {
	writeText: (text: string) => void;
};

export type DiagDialogLike = {
	showErrorBox: (title: string, content: string) => void;
	showMessageBox: (options: {
		type?: "none" | "info" | "error" | "question" | "warning";
		message: string;
		detail?: string;
		buttons?: string[];
		defaultId?: number;
		cancelId?: number;
	}) => Promise<{ response: number }>;
};

export type ReportBootFailureInput = Readonly<{
	title: string;
	detail: string;
	error?: unknown;
	code?: BootFailureCode;
	appReady: boolean;
	dialog: DiagDialogLike;
	clipboard?: DiagClipboardLike;
	writeLastCrash?: boolean;
}>;

export type ReportBootFailureResult = Readonly<{
	report: string;
	copied: boolean;
	crashFilePath?: string;
}>;

export type DesktopDiagnosticsOptions = Readonly<{
	appVersion?: string;
	isPackaged?: boolean;
	electronVersion?: string;
	userData?: string;
	logPath?: string;
	mode?: DesktopMode;
	shellEnvMode?: DesktopShellEnvMode;
	pathEntries?: number;
	startupPerf?: StartupPerf;
	identityMode?: DiagnosticIdentityMode;
	env?: NodeJS.ProcessEnv;
	logTailLines?: number;
	severeAlertWindowMs?: number;
	now?: () => number;
	clock?: () => string;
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

const defaultNow = (): number =>
	typeof performance !== "undefined" ? performance.now() : Date.now();

export const createRotatingFileLogger = (
	logPath: string,
	maxBytes = DEFAULT_LOG_MAX_BYTES,
): Logger => {
	const limit = Math.max(1, Math.floor(maxBytes));
	return createLogger((line) => {
		const entry = `${line}\n`;
		try {
			process.stderr.write(entry);
		} catch {}
		try {
			const entryBytes = Buffer.byteLength(entry, "utf8");
			let currentBytes = 0;
			let exists = true;
			try {
				currentBytes = statSync(logPath).size;
			} catch {
				exists = false;
			}
			if (!exists) {
				mkdirSync(dirname(logPath), { recursive: true });
			} else if (currentBytes > 0 && currentBytes + entryBytes > limit) {
				renameSync(logPath, `${logPath}.1`);
			}
			appendFileSync(logPath, entry);
		} catch {}
	});
};

export const readRedactedLogTail = (
	logPath: string | undefined,
	maxLines = DEFAULT_LOG_TAIL_LINES,
	policy?: RedactionPolicy,
): string[] => {
	if (logPath === undefined || logPath === "") return [];
	const lineCap = Math.max(0, Math.floor(maxLines));
	if (lineCap === 0) return [];
	let fd: number | undefined;
	try {
		fd = openSync(logPath, "r");
		const size = fstatSync(fd).size;
		if (size <= 0) return [];
		const toRead = Math.min(size, DEFAULT_LOG_TAIL_READ_BYTES);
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
		if (offset === 0) return [];
		let text = buffer.subarray(0, offset).toString("utf8");
		if (start > 0) {
			const firstNewline = text.indexOf("\n");
			if (firstNewline < 0) return [];
			text = text.slice(firstNewline + 1);
		}
		const lines = text
			.split(/\r?\n/)
			.filter((line) => line.trim().length > 0)
			.slice(-lineCap);
		return lines.map((line) => scrubText(line, policy));
	} catch {
		return [];
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
};

export const isAllowedDiagSenderUrl = (
	url: string | undefined | null,
	expectedOrigin: string | undefined | null,
): boolean => {
	if (
		typeof url !== "string" ||
		url === "" ||
		typeof expectedOrigin !== "string" ||
		expectedOrigin === ""
	) {
		return false;
	}
	try {
		const sender = new URL(url);
		const expected = new URL(expectedOrigin);
		if (
			(sender.protocol !== "http:" && sender.protocol !== "https:") ||
			(expected.protocol !== "http:" && expected.protocol !== "https:")
		) {
			return false;
		}
		return sender.origin !== "null" && sender.origin === expected.origin;
	} catch {
		return false;
	}
};

export const validateClipboardWritePayload = (
	payload: unknown,
): ClipboardWriteValidation => {
	if (typeof payload !== "string") {
		return { ok: false, reason: "not_string" };
	}
	const bytes = Buffer.byteLength(payload, "utf8");
	if (bytes > MAX_CLIPBOARD_PAYLOAD_BYTES) {
		return { ok: false, reason: "payload_too_large" };
	}
	return { ok: true, text: payload, bytes };
};

export const parseDesktopSnapshotRequest = (
	raw: unknown,
): { readonly includeLogTail: boolean } => {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { includeLogTail: false };
	}
	const rec = raw as Record<string, unknown>;
	const faultKind = rec.faultKind;
	const httpStatus = rec.httpStatus;
	return {
		includeLogTail:
			faultKind === "desktop_boot_sandbox" ||
			faultKind === "machine_lease" ||
			(typeof httpStatus === "number" &&
				Number.isFinite(httpStatus) &&
				httpStatus >= 500 &&
				httpStatus < 600),
	};
};

export const shouldIncludeLogTail = (
	fault?: DiagnosticFault,
	hasRecentSevereAlert = false,
): boolean => {
	if (hasRecentSevereAlert) return true;
	if (fault === undefined) return false;
	if (fault.kind === "desktop_boot_sandbox" || fault.kind === "machine_lease") {
		return true;
	}
	if (
		"httpStatus" in fault &&
		typeof fault.httpStatus === "number" &&
		fault.httpStatus >= 500
	) {
		return true;
	}
	return false;
};

const isSevereAlertEvent = (input: DiagnosticEventInput): boolean => {
	if (input.level === "info") return false;
	if (
		input.domain === "desktop" ||
		input.domain === "desktop_boot_sandbox" ||
		input.domain === "machine_runs" ||
		input.domain === "machine_lease"
	) {
		return true;
	}
	const fields = input.fields;
	if (fields === undefined) return false;
	if (
		fields.faultKind === "desktop_boot_sandbox" ||
		fields.faultKind === "machine_lease"
	) {
		return true;
	}
	const httpStatus = fields.httpStatus ?? fields.status;
	return typeof httpStatus === "number" && httpStatus >= 500;
};

const BOOT_FAILURE_CODES: ReadonlySet<BootFailureCode> = new Set([
	"shell_env_failed",
	"database_in_use",
	"render_process_gone",
	"did_fail_load",
	"clipboard_denied",
	"boot_failed",
]);

const toBootFailureCode = (raw: unknown): BootFailureCode =>
	typeof raw === "string" && BOOT_FAILURE_CODES.has(raw as BootFailureCode)
		? (raw as BootFailureCode)
		: "boot_failed";

const MACHINE_LEASE_CODES = new Set([
	"steps_fenced",
	"heartbeat_expired",
	"grace_elapsed",
	"machine_replaced",
	"program_not_ready",
] as const);

type MachineLeaseCode =
	| "steps_fenced"
	| "heartbeat_expired"
	| "grace_elapsed"
	| "machine_replaced"
	| "program_not_ready";

const toMachineLeaseCode = (raw: unknown): MachineLeaseCode =>
	typeof raw === "string" && MACHINE_LEASE_CODES.has(raw as MachineLeaseCode)
		? (raw as MachineLeaseCode)
		: "heartbeat_expired";

const faultFromAlert = (
	alert: DiagnosticEventRecord,
): { fault: DiagnosticFault; causal?: Partial<CausalContext> } => {
	const causal =
		alert.traceId !== undefined ? { traceId: alert.traceId } : undefined;
	if (
		alert.domain === "desktop" ||
		alert.domain === "desktop_boot_sandbox" ||
		alert.fields.faultKind === "desktop_boot_sandbox"
	) {
		const rawCode = alert.fields.code ?? alert.event.replace(/^desktop\./, "");
		return {
			fault: {
				kind: "desktop_boot_sandbox",
				visibility: "silent",
				faultClass: "system",
				code: toBootFailureCode(rawCode),
				surfaceMessage: `${alert.domain}:${alert.event}`,
				primarySlice: "desktop",
			},
			causal,
		};
	}
	if (
		alert.domain === "machine_runs" ||
		alert.domain === "machine_lease" ||
		alert.fields.faultKind === "machine_lease"
	) {
		const rawCode = alert.fields.code ?? alert.event.replace(/^machine\./, "");
		return {
			fault: {
				kind: "machine_lease",
				visibility: "silent",
				faultClass: "system",
				code: toMachineLeaseCode(rawCode),
				surfaceMessage: `${alert.domain}:${alert.event}`,
				primarySlice: "machine_runs",
			},
			causal,
		};
	}
	return {
		fault: {
			kind: "domain",
			domain: alert.domain,
			visibility: "silent",
			faultClass: "system",
			code: alert.event,
			surfaceMessage: `${alert.domain}:${alert.event}`,
			primarySlice: "desktop",
		},
		causal,
	};
};

const senderUrlOf = (event: DiagIpcEventLike): string => {
	const frameUrl = event.senderFrame?.url;
	if (typeof frameUrl === "string" && frameUrl !== "") return frameUrl;
	try {
		return event.sender?.getURL?.() ?? "";
	} catch {
		return "";
	}
};

export const createDesktopDiagnostics = (
	options: DesktopDiagnosticsOptions = {},
) => {
	const appVersion = options.appVersion ?? defaultAppVersion;
	const electronVersion =
		options.electronVersion ?? process.versions.electron ?? "unknown";
	const identityMode =
		options.identityMode ?? diagnosticIdentityModeFromEnv(options.env);
	const defaultPolicy: RedactionPolicy = { identityMode };
	const logTailLines = options.logTailLines ?? DEFAULT_LOG_TAIL_LINES;
	const severeAlertWindowMs =
		options.severeAlertWindowMs ?? SEVERE_ALERT_WINDOW_MS;
	const now = options.now ?? defaultNow;

	let userData = options.userData;
	let logPath =
		options.logPath ??
		(userData !== undefined && userData !== ""
			? join(userData, "logs", "pupa.log")
			: undefined);
	let mode: DesktopMode = options.mode ?? "unknown";
	let shellEnvMode: DesktopShellEnvMode = options.shellEnvMode ?? "unknown";
	let pathEntriesCount: number | null = options.pathEntries ?? null;
	let startupPerf = options.startupPerf;
	let isPackaged = options.isPackaged ?? false;

	let lastSevereAlertMonoMs: number | null = null;

	const hasRecentSevereAlert = (): boolean =>
		lastSevereAlertMonoMs !== null &&
		now() - lastSevereAlertMonoMs <= severeAlertWindowMs;

	const buildDesktopSlice = (
		fault?: DiagnosticFault,
		forceIncludeLogTail = false,
	): Record<string, unknown> => {
		const includeTail = shouldIncludeLogTail(
			fault,
			forceIncludeLogTail || hasRecentSevereAlert(),
		);
		const tail = includeTail
			? readRedactedLogTail(logPath, logTailLines, defaultPolicy)
			: [];
		const logTailIncluded = includeTail && tail.length > 0;
		const perf = startupPerf?.summary();
		const startupPerfSummary =
			perf === undefined
				? null
				: {
						phasesMs: perf.phasesMs,
						milestonesMs: perf.milestonesMs,
					};
		return {
			mode,
			shellEnvMode,
			pathEntries: pathEntriesCount,
			isPackaged,
			electronVersion,
			logTailIncluded,
			startupPerfSummary,
			...(logTailIncluded ? { logTail: tail } : {}),
		};
	};

	const baseHub = createDiagnosticHub({
		surface: () => (mode === "server" ? "desktop-remote" : "desktop-local"),
		runtime: () => ({
			appVersion,
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			os: `${process.platform}-${process.arch}`,
			engine: `electron ${electronVersion} / node ${process.version}`,
			mode: mode === "server" ? "shared" : "local",
		}),
		defaultPolicy,
		ringBuffer: { now, ...(options.clock ? { clock: options.clock } : {}) },
		...(options.clock ? { clock: options.clock } : {}),
	});

	const withDesktopSlice = <
		T extends {
			fault: DiagnosticFault;
			extraSlices?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
		},
	>(
		input: T,
	): T => ({
		...input,
		extraSlices: {
			desktop: buildDesktopSlice(input.fault),
			...input.extraSlices,
		},
	});

	const trackSevereEvent = (input: DiagnosticEventInput): void => {
		if (isSevereAlertEvent(input)) {
			lastSevereAlertMonoMs = input.monoMs ?? now();
		}
	};

	const hub: DiagnosticHub = {
		...baseHub,
		recordEvent(input) {
			trackSevereEvent(input);
			baseHub.recordEvent(input);
		},
		clearEvents() {
			lastSevereAlertMonoMs = null;
			baseHub.clearEvents();
		},
		captureSync(input) {
			return baseHub.captureSync(withDesktopSlice(input));
		},
		capture(input) {
			return baseHub.capture(withDesktopSlice(input));
		},
		async emit(sink, input, context) {
			const { redacted } = await hub.capture(input);
			return sink.emit(redacted, context);
		},
	};

	const getDesktopSnapshot = (
		fault?: DiagnosticFault,
		forceIncludeLogTail = false,
	): Record<string, unknown> => {
		const redacted = redactValue(
			buildDesktopSlice(fault, forceIncludeLogTail),
			defaultPolicy,
		);
		return redacted !== null &&
			typeof redacted === "object" &&
			!Array.isArray(redacted)
			? (redacted as Record<string, unknown>)
			: {};
	};

	const captureDesktopReportText = (
		fault: DiagnosticFault,
		causal?: Partial<CausalContext>,
	): string => {
		const { redacted } = hub.captureSync({ fault, causal });
		return encodeClipboardMarkdownKv16KB(redacted);
	};

	const copyDiagnosticsNow = (
		clipboard: DiagClipboardLike,
	): { ok: boolean; bytes: number; report: string } => {
		const recentAlert = hub.latestSilentAlert(severeAlertWindowMs);
		const target =
			recentAlert !== undefined
				? faultFromAlert(recentAlert)
				: {
						fault: {
							kind: "domain" as const,
							domain: "desktop",
							visibility: "manual-capture" as const,
							faultClass: "system" as const,
							code: "manual_snapshot",
							surfaceMessage: "Desktop manual diagnostic snapshot",
							primarySlice: "desktop",
						},
					};
		const report = captureDesktopReportText(target.fault, target.causal);
		const bytes = Buffer.byteLength(report, "utf8");
		try {
			clipboard.writeText(report);
			return { ok: true, bytes, report };
		} catch {
			return { ok: false, bytes, report };
		}
	};

	const registerDesktopDiagIpc = (
		ipcMain: DiagIpcMainLike,
		clipboard: DiagClipboardLike,
		getCurrentOrigin: () => string | undefined,
	): (() => void) => {
		ipcMain.removeHandler?.(DIAG_CLIPBOARD_WRITE_CHANNEL);
		ipcMain.removeHandler?.(DIAG_DESKTOP_SNAPSHOT_CHANNEL);

		ipcMain.handle(
			DIAG_CLIPBOARD_WRITE_CHANNEL,
			(event, payload: unknown): DesktopClipboardIpcResult => {
				if (!isAllowedDiagSenderUrl(senderUrlOf(event), getCurrentOrigin())) {
					return { ok: false, reason: "origin_mismatch" };
				}
				const validated = validateClipboardWritePayload(payload);
				if (!validated.ok) {
					return { ok: false, reason: validated.reason };
				}
				try {
					clipboard.writeText(validated.text);
					return { ok: true, bytes: validated.bytes };
				} catch {
					return { ok: false, reason: "clipboard_write_failed" };
				}
			},
		);

		ipcMain.handle(
			DIAG_DESKTOP_SNAPSHOT_CHANNEL,
			(event, rawRequest: unknown): Record<string, unknown> | undefined => {
				if (!isAllowedDiagSenderUrl(senderUrlOf(event), getCurrentOrigin())) {
					return undefined;
				}
				const { includeLogTail } = parseDesktopSnapshotRequest(rawRequest);
				return getDesktopSnapshot(undefined, includeLogTail);
			},
		);

		return () => {
			ipcMain.removeHandler?.(DIAG_CLIPBOARD_WRITE_CHANNEL);
			ipcMain.removeHandler?.(DIAG_DESKTOP_SNAPSHOT_CHANNEL);
		};
	};

	const writeLastCrashFile = (report: string): string | undefined => {
		if (userData === undefined || userData === "") return undefined;
		const logsDir = join(userData, "logs");
		const crashPath = join(logsDir, "last-boot-crash.txt");
		const tmpPath = `${crashPath}.tmp`;
		try {
			mkdirSync(logsDir, { recursive: true });
			writeFileSync(tmpPath, `${report}\n`, "utf8");
			renameSync(tmpPath, crashPath);
			return crashPath;
		} catch {
			return undefined;
		}
	};

	const reportBootFailure = async ({
		title,
		detail,
		error,
		code = "boot_failed",
		appReady,
		dialog,
		clipboard,
		writeLastCrash = true,
	}: ReportBootFailureInput): Promise<ReportBootFailureResult> => {
		hub.recordEvent({
			level: "error",
			domain: "desktop",
			event: `desktop.${code}`,
			fields: {
				visibility: "ui-visible",
				faultKind: "desktop_boot_sandbox",
				code,
				title,
				...(error !== undefined ? { error } : {}),
			},
		});

		const fault: DiagnosticFault = {
			kind: "desktop_boot_sandbox",
			visibility: "ui-visible",
			faultClass: "system",
			code,
			uiMessageShown: `${title}: ${detail}`,
			surfaceMessage: detail,
			primarySlice: "desktop",
			...(error !== undefined ? { error } : {}),
		};
		const report = captureDesktopReportText(fault);
		const crashFilePath = writeLastCrash
			? writeLastCrashFile(report)
			: undefined;

		if (appReady) {
			let copied = false;
			try {
				const { response } = await dialog.showMessageBox({
					type: "error",
					message: title,
					detail,
					buttons: ["复制诊断信息", "关闭"],
					defaultId: 0,
					cancelId: 1,
				});
				if (response === 0 && clipboard !== undefined) {
					try {
						clipboard.writeText(report);
						copied = true;
					} catch {}
				}
			} catch {}
			return {
				report,
				copied,
				...(crashFilePath !== undefined ? { crashFilePath } : {}),
			};
		}

		let copied = false;
		if (clipboard !== undefined) {
			try {
				clipboard.writeText(report);
				copied = true;
			} catch {}
		}
		const suffix =
			copied && crashFilePath !== undefined
				? "\n\n脱敏诊断报告已写入剪贴板与 logs/last-boot-crash.txt。"
				: copied
					? "\n\n脱敏诊断报告已写入剪贴板。"
					: crashFilePath !== undefined
						? "\n\n脱敏诊断报告已写入 logs/last-boot-crash.txt。"
						: "";
		try {
			dialog.showErrorBox(title, `${detail}${suffix}`);
		} catch {}
		return {
			report,
			copied,
			...(crashFilePath !== undefined ? { crashFilePath } : {}),
		};
	};

	const recordUncaughtException = (
		error: unknown,
		clipboard?: DiagClipboardLike,
	): Readonly<{ report: string; crashFilePath?: string }> => {
		hub.recordEvent({
			level: "error",
			domain: "desktop",
			event: "desktop.uncaught_exception",
			fields: {
				faultKind: "desktop_boot_sandbox",
				code: "boot_failed",
				error,
			},
		});
		const surfaceMessage =
			error instanceof Error
				? error.message
					? `${error.name}: ${error.message}`
					: error.name
				: String(error);
		const report = captureDesktopReportText({
			kind: "desktop_boot_sandbox",
			visibility: "silent",
			faultClass: "system",
			code: "boot_failed",
			surfaceMessage,
			primarySlice: "desktop",
			error,
		});
		if (clipboard !== undefined) {
			try {
				clipboard.writeText(report);
			} catch {}
		}
		const crashFilePath = writeLastCrashFile(report);
		return {
			report,
			...(crashFilePath !== undefined ? { crashFilePath } : {}),
		};
	};

	return {
		hub,
		setUserData(dir: string) {
			userData = dir;
			if (logPath === undefined && dir !== "") {
				logPath = join(dir, "logs", "pupa.log");
			}
		},
		setLogPath(path: string) {
			logPath = path;
		},
		setMode(next: DesktopMode) {
			mode = next;
		},
		setShellEnvMode(next: DesktopShellEnvMode) {
			shellEnvMode = next;
		},
		setPathEntries(count: number) {
			pathEntriesCount = Math.max(0, Math.floor(count));
		},
		setStartupPerf(perf: StartupPerf) {
			startupPerf = perf;
		},
		setIsPackaged(packaged: boolean) {
			isPackaged = packaged;
		},
		recordEvent: (input: DiagnosticEventInput) => hub.recordEvent(input),
		recordAlert(
			event: string,
			code: BootFailureCode,
			fields?: Readonly<Record<string, unknown>>,
		) {
			hub.recordEvent({
				level: "error",
				domain: "desktop",
				event,
				fields: { faultKind: "desktop_boot_sandbox", code, ...fields },
			});
		},
		getDesktopSnapshot,
		captureDesktopReportText,
		copyDiagnosticsNow,
		registerDesktopDiagIpc,
		reportBootFailure,
		recordUncaughtException,
	};
};

export type DesktopDiagnostics = ReturnType<typeof createDesktopDiagnostics>;
