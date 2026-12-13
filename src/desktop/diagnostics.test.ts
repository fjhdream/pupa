import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type DiagnosticFault,
	findLeakedSecrets,
} from "../../packages/contract/src/diagnostics/index.ts";
import {
	createDesktopDiagnostics,
	createRotatingFileLogger,
	DIAG_CLIPBOARD_WRITE_CHANNEL,
	DIAG_DESKTOP_SNAPSHOT_CHANNEL,
	type DiagIpcEventLike,
	type DiagIpcMainLike,
	isAllowedDiagSenderUrl,
	readRedactedLogTail,
	SEVERE_ALERT_WINDOW_MS,
	validateClipboardWritePayload,
} from "./diagnostics.ts";
import { createStartupPerf } from "./startup-perf.ts";

const withTempDir = async (fn: (dir: string) => Promise<void> | void) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-desktop-diag-test-"));
	try {
		await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

const makeExactUtf8Payload = (targetBytes: number): string => {
	const head = "=== PUPA DIAGNOSTIC REPORT v1 ===\n中文多行载荷测试\n";
	const row = "event=desktop.check 详情=正常 0123456789\n";
	let out = head;
	while (
		Buffer.byteLength(out, "utf8") + Buffer.byteLength(row, "utf8") <=
		targetBytes
	) {
		out += row;
	}
	const rest = targetBytes - Buffer.byteLength(out, "utf8");
	if (rest > 0) out += "a".repeat(rest);
	return out;
};

test("createRotatingFileLogger rotates pupa.log to pupa.log.1 once maxBytes is exceeded", async () => {
	await withTempDir((dir) => {
		const logPath = join(dir, "logs", "pupa.log");
		const backupPath = `${logPath}.1`;
		const logger = createRotatingFileLogger(logPath, 260);

		for (let i = 0; i < 8; i += 1) {
			logger.info("desktop.rotation_probe", {
				index: i,
				payload: "x".repeat(48),
			});
		}

		assert.equal(existsSync(logPath), true);
		assert.equal(existsSync(backupPath), true);
		assert.ok(statSync(logPath).size <= 260);
		assert.ok(statSync(backupPath).size > 0);
		assert.match(readFileSync(logPath, "utf8"), /"index":7/);

		// Unwritable target must never throw.
		const blocked = createRotatingFileLogger(join(logPath, "child.log"), 128);
		assert.doesNotThrow(() => blocked.error("desktop.no_throw", { ok: true }));
	});
});

test("readRedactedLogTail bounds line count, handles missing/large files, and scrubs secrets", async () => {
	await withTempDir((dir) => {
		assert.deepEqual(readRedactedLogTail(join(dir, "missing.log")), []);
		assert.deepEqual(readRedactedLogTail(undefined), []);

		const logPath = join(dir, "pupa.log");
		const lines: string[] = [];
		for (let i = 0; i < 600; i += 1) {
			lines.push(
				JSON.stringify({
					event: "desktop.noise",
					seq: i,
					pad: "z".repeat(80),
				}),
			);
		}
		lines.push(
			"token leak pmt_1234567890abcdef and pss_abcdef1234567890",
			"Authorization: Bearer super_secret_token_987654321",
			"path /Users/alice/Documents/Pupa/pupa.sqlite failed",
		);
		writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");

		const tail = readRedactedLogTail(logPath, 10);
		assert.equal(tail.length, 10);
		const joined = tail.join("\n");
		assert.deepEqual(findLeakedSecrets(joined), []);
		assert.doesNotMatch(joined, /pmt_1234567890abcdef/);
		assert.doesNotMatch(joined, /pss_abcdef1234567890/);
		assert.doesNotMatch(joined, /super_secret_token_987654321/);
		assert.doesNotMatch(joined, /\/Users\/alice\//);
		assert.match(joined, /\/Users\/<redacted>\//);
	});
});

test("D2 Option C omits logTail on routine captures and attaches redacted logTail on severe captures within 16 KB", async () => {
	await withTempDir((dir) => {
		const logPath = join(dir, "logs", "pupa.log");
		const logger = createRotatingFileLogger(logPath);
		for (let i = 0; i < 30; i += 1) {
			logger.info("desktop.boot_step", {
				step: i,
				secret: "pmt_secretvalue12345678",
				home: "/Users/bob/Library/Application Support/Pupa",
				detail: "d".repeat(180),
			});
		}

		let fakeNow = 10_000;
		const startupPerf = createStartupPerf({ now: () => fakeNow });
		startupPerf.mark("entry");
		startupPerf.setMode("this-computer");
		startupPerf.setShellEnvMode("inherited");

		const diag = createDesktopDiagnostics({
			userData: dir,
			logPath,
			mode: "this-computer",
			shellEnvMode: "inherited",
			pathEntries: 12,
			isPackaged: false,
			electronVersion: "45.4.1",
			startupPerf,
			now: () => fakeNow,
		});

		const routineFault: DiagnosticFault = {
			kind: "domain",
			domain: "desktop",
			visibility: "manual-capture",
			faultClass: "system",
			code: "manual_snapshot",
			surfaceMessage: "Manual check",
			primarySlice: "desktop",
		};

		const routineSnap = diag.getDesktopSnapshot(routineFault);
		assert.equal(routineSnap.logTailIncluded, false);
		assert.equal("logTail" in routineSnap, false);
		const routineReport = diag.captureDesktopReportText(routineFault);
		assert.match(routineReport, /logTailIncluded: false/);
		assert.doesNotMatch(routineReport, /desktop\.boot_step/);

		const severeFaults: DiagnosticFault[] = [
			{
				kind: "desktop_boot_sandbox",
				visibility: "ui-visible",
				faultClass: "system",
				code: "shell_env_failed",
				surfaceMessage: "Login shell probe timed out",
				primarySlice: "desktop",
			},
			{
				kind: "machine_lease",
				visibility: "silent",
				faultClass: "system",
				code: "heartbeat_expired",
				surfaceMessage: "Machine heartbeat expired",
				primarySlice: "machine_runs",
			},
			{
				kind: "http",
				visibility: "ui-visible",
				faultClass: "system",
				route: "/api/deliveries",
				method: "GET",
				httpStatus: 503,
				code: "internal",
				surfaceMessage: "503 Service Unavailable",
				primarySlice: "http",
			},
		];

		for (const fault of severeFaults) {
			const snap = diag.getDesktopSnapshot(fault);
			assert.equal(snap.logTailIncluded, true);
			assert.ok(Array.isArray(snap.logTail));
			assert.equal((snap.logTail as unknown[]).length, 25);

			const report = diag.captureDesktopReportText(fault);
			assert.ok(Buffer.byteLength(report, "utf8") <= 16_384);
			assert.deepEqual(findLeakedSecrets(report), []);
			assert.match(report, /logTailIncluded: true/);
			assert.doesNotMatch(report, /pmt_secretvalue12345678/);
			assert.doesNotMatch(report, /\/Users\/bob\//);
		}

		// Recent severe alert within 5 minutes includes logTail on routine IPC snapshot,
		// then returns to logTailIncluded: false once the 5-minute window expires.
		diag.recordAlert("desktop.shell_env_failed", "shell_env_failed", {
			reason: "timeout",
		});
		const afterAlert = diag.getDesktopSnapshot();
		assert.equal(afterAlert.logTailIncluded, true);
		assert.ok(Array.isArray(afterAlert.logTail));

		fakeNow += SEVERE_ALERT_WINDOW_MS + 1;
		const afterExpiry = diag.getDesktopSnapshot();
		assert.equal(afterExpiry.logTailIncluded, false);
		assert.equal("logTail" in afterExpiry, false);
	});
});

test("isAllowedDiagSenderUrl accepts exact origin match and rejects foreign, file, data, and invalid URLs", () => {
	assert.equal(
		isAllowedDiagSenderUrl(
			"http://127.0.0.1:45123/d/dlv_123",
			"http://127.0.0.1:45123",
		),
		true,
	);
	assert.equal(
		isAllowedDiagSenderUrl(
			"https://pupa.example.com/room?x=1",
			"https://pupa.example.com",
		),
		true,
	);
	assert.equal(
		isAllowedDiagSenderUrl("http://127.0.0.1:45124/", "http://127.0.0.1:45123"),
		false,
	);
	assert.equal(
		isAllowedDiagSenderUrl(
			"https://evil.example.com/",
			"http://127.0.0.1:45123",
		),
		false,
	);
	assert.equal(
		isAllowedDiagSenderUrl("file:///etc/passwd", "http://127.0.0.1:45123"),
		false,
	);
	assert.equal(isAllowedDiagSenderUrl("file:///a", "file:///b"), false);
	assert.equal(
		isAllowedDiagSenderUrl("data:text/html,hi", "http://127.0.0.1:45123"),
		false,
	);
	assert.equal(
		isAllowedDiagSenderUrl("data:text/html,hi", "data:text/html,hi"),
		false,
	);
	assert.equal(isAllowedDiagSenderUrl("", "http://127.0.0.1:45123"), false);
	assert.equal(
		isAllowedDiagSenderUrl("not a url", "http://127.0.0.1:45123"),
		false,
	);
	assert.equal(isAllowedDiagSenderUrl("http://127.0.0.1:45123/", ""), false);
});

test("validateClipboardWritePayload accepts 16,384 B multiline UTF-8 and rejects oversized or non-string payloads", () => {
	const payload16k = makeExactUtf8Payload(16_384);
	assert.equal(Buffer.byteLength(payload16k, "utf8"), 16_384);
	assert.deepEqual(validateClipboardWritePayload(payload16k), {
		ok: true,
		text: payload16k,
		bytes: 16_384,
	});

	const payload64k = "b".repeat(65_536);
	assert.deepEqual(validateClipboardWritePayload(payload64k), {
		ok: true,
		text: payload64k,
		bytes: 65_536,
	});

	assert.deepEqual(validateClipboardWritePayload("b".repeat(65_537)), {
		ok: false,
		reason: "payload_too_large",
	});
	assert.deepEqual(validateClipboardWritePayload(null), {
		ok: false,
		reason: "not_string",
	});
	assert.deepEqual(validateClipboardWritePayload(12345), {
		ok: false,
		reason: "not_string",
	});
	assert.deepEqual(validateClipboardWritePayload({ text: "hi" }), {
		ok: false,
		reason: "not_string",
	});
});

test("registerDesktopDiagIpc enforces origin and payload bounds and re-registers cleanly", () => {
	const handlers = new Map<
		string,
		(event: DiagIpcEventLike, ...args: unknown[]) => unknown
	>();
	const removed: string[] = [];
	const mockIpc: DiagIpcMainLike = {
		handle(channel, listener) {
			if (handlers.has(channel)) {
				throw new Error(`Duplicate handler for ${channel}`);
			}
			handlers.set(channel, listener);
		},
		removeHandler(channel) {
			removed.push(channel);
			handlers.delete(channel);
		},
	};
	let written = "";
	const mockClipboard = {
		writeText(text: string) {
			written = text;
		},
	};
	const diag = createDesktopDiagnostics({
		mode: "this-computer",
		shellEnvMode: "probed",
		pathEntries: 9,
	});

	diag.registerDesktopDiagIpc(
		mockIpc,
		mockClipboard,
		() => "http://127.0.0.1:4123",
	);
	// Second registration must remove prior handlers instead of throwing.
	const dispose = diag.registerDesktopDiagIpc(
		mockIpc,
		mockClipboard,
		() => "http://127.0.0.1:4123",
	);
	assert.ok(removed.includes(DIAG_CLIPBOARD_WRITE_CHANNEL));
	assert.ok(removed.includes(DIAG_DESKTOP_SNAPSHOT_CHANNEL));

	const writeHandler = handlers.get(DIAG_CLIPBOARD_WRITE_CHANNEL);
	const snapHandler = handlers.get(DIAG_DESKTOP_SNAPSHOT_CHANNEL);
	assert.ok(writeHandler !== undefined && snapHandler !== undefined);

	const foreignEvent: DiagIpcEventLike = {
		senderFrame: { url: "https://evil.example.com/" },
	};
	assert.deepEqual(writeHandler(foreignEvent, "hello"), {
		ok: false,
		reason: "origin_mismatch",
	});
	assert.equal(written, "");
	assert.equal(snapHandler(foreignEvent), undefined);

	const validEvent: DiagIpcEventLike = {
		sender: { getURL: () => "http://127.0.0.1:4123/d/dlv_1" },
	};
	assert.deepEqual(writeHandler(validEvent, "x".repeat(65_537)), {
		ok: false,
		reason: "payload_too_large",
	});
	assert.equal(written, "");

	const payload = makeExactUtf8Payload(16_384);
	assert.deepEqual(writeHandler(validEvent, payload), {
		ok: true,
		bytes: 16_384,
	});
	assert.equal(written, payload);

	const snapshot = snapHandler(validEvent) as Record<string, unknown>;
	assert.equal(snapshot.mode, "this-computer");
	assert.equal(snapshot.shellEnvMode, "probed");
	assert.equal(snapshot.pathEntries, 9);
	assert.equal(snapshot.logTailIncluded, false);

	dispose();
	assert.equal(handlers.size, 0);
});

test("reportBootFailure writes redacted last-boot-crash.txt and handles ready vs pre-ready dialogs", async () => {
	await withTempDir(async (dir) => {
		const logPath = join(dir, "logs", "pupa.log");
		const logger = createRotatingFileLogger(logPath);
		logger.error("desktop.start_failed", {
			token: "pmt_1234567890abcdef",
			db: "/Users/carol/pupa.sqlite",
		});

		const diag = createDesktopDiagnostics({
			userData: dir,
			logPath,
			mode: "this-computer",
			shellEnvMode: "failed",
			pathEntries: 4,
		});

		const clipboardWrites: string[] = [];
		const errorBoxes: Array<{ title: string; content: string }> = [];
		const messageBoxes: Array<Record<string, unknown>> = [];
		let messageBoxResponse = 0;

		const mockDialog = {
			showErrorBox(title: string, content: string) {
				errorBoxes.push({ title, content });
			},
			async showMessageBox(options: Record<string, unknown>) {
				messageBoxes.push(options);
				return { response: messageBoxResponse };
			},
		};
		const mockClipboard = {
			writeText(text: string) {
				clipboardWrites.push(text);
			},
		};

		// 1. appReady: true, user clicks button 0 ("复制诊断信息")
		messageBoxResponse = 0;
		const readyCopy = await diag.reportBootFailure({
			title: "Pupa 无法启动",
			detail: "另一个 Pupa 正在使用 /Users/carol/pupa.sqlite",
			error: new Error("lock held with Bearer secret_boot_token_12345"),
			code: "database_in_use",
			appReady: true,
			dialog: mockDialog,
			clipboard: mockClipboard,
		});
		assert.equal(readyCopy.copied, true);
		assert.equal(clipboardWrites.length, 1);
		assert.equal(messageBoxes.length, 1);
		assert.deepEqual(messageBoxes[0]?.buttons, ["复制诊断信息", "关闭"]);
		assert.equal(messageBoxes[0]?.defaultId, 0);
		assert.equal(messageBoxes[0]?.cancelId, 1);
		assert.equal(errorBoxes.length, 0);

		const crashFile = join(dir, "logs", "last-boot-crash.txt");
		assert.equal(existsSync(crashFile), true);
		const crashText = readFileSync(crashFile, "utf8");
		assert.match(crashText, /=== PUPA DIAGNOSTIC REPORT v1 ===/);
		assert.match(crashText, /code=database_in_use/);
		assert.match(crashText, /logTailIncluded: true/);
		assert.ok(Buffer.byteLength(readyCopy.report, "utf8") <= 16_384);
		assert.deepEqual(findLeakedSecrets(crashText), []);
		assert.doesNotMatch(crashText, /\/Users\/carol\//);
		assert.doesNotMatch(crashText, /secret_boot_token_12345/);

		// 2. appReady: true, user clicks button 1 ("关闭") -> no clipboard copy
		messageBoxResponse = 1;
		const readyDismiss = await diag.reportBootFailure({
			title: "Pupa 无法启动",
			detail: "启动失败",
			code: "boot_failed",
			appReady: true,
			dialog: mockDialog,
			clipboard: mockClipboard,
		});
		assert.equal(readyDismiss.copied, false);
		assert.equal(clipboardWrites.length, 1);

		// 3. appReady: false -> copies directly to clipboard and shows error box
		const preReady = await diag.reportBootFailure({
			title: "Pupa 无法启动",
			detail: "早期崩溃",
			code: "boot_failed",
			appReady: false,
			dialog: mockDialog,
			clipboard: mockClipboard,
		});
		assert.equal(preReady.copied, true);
		assert.equal(clipboardWrites.length, 2);
		assert.equal(errorBoxes.length, 1);
		assert.equal(errorBoxes[0]?.title, "Pupa 无法启动");
		assert.match(
			errorBoxes[0]?.content ?? "",
			/脱敏诊断报告已写入剪贴板与 logs\/last-boot-crash\.txt。/,
		);
	});
});
