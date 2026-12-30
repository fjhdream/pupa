import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { UpdateVerificationError } from "./install-update.ts";
import { t } from "./language.ts";

const maxTriesWithoutProgress = 3;

/** Aborts when nothing refreshes it for `ms`, or when `signal` aborts. */
export function stallSignal(signal: AbortSignal, ms: number) {
	const stalled = new AbortController();
	const timer = setTimeout(
		() =>
			stalled.abort(
				new Error(
					t(
						"更新服务器无响应，请稍后再试。",
						"Update server not responding. Try again later.",
					),
				),
			),
		ms,
	);
	return {
		signal: AbortSignal.any([signal, stalled.signal]),
		refresh: () => void timer.refresh(),
		clear: () => clearTimeout(timer),
	};
}

export function sizeOf(path: string) {
	return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

/**
 * Requests the archive until the file at `path` holds `size` bytes. Each request
 * asks only for what the file still lacks, so an earlier download is continued.
 */
export async function downloadArchive({
	request,
	path,
	size,
	signal,
	stallMs,
	retryMs,
	onBytes,
	onInterrupted,
}: {
	request: (
		range: string | undefined,
		signal: AbortSignal,
	) => Promise<Response>;
	path: string;
	size: number;
	signal: AbortSignal;
	stallMs: number;
	retryMs: number;
	onBytes: (received: number) => void;
	onInterrupted: (error: unknown, received: number) => void;
}): Promise<void> {
	async function append(start: number) {
		const stall = stallSignal(signal, stallMs);
		try {
			const response = await request(
				start === 0 ? undefined : `bytes=${start}-`,
				stall.signal,
			);
			if (!response.ok || response.body === null) {
				await response.body?.cancel().catch(() => undefined);
				throw new Error(
					t(
						`更新包下载失败（HTTP ${response.status}）。`,
						`Download failed (HTTP ${response.status}).`,
					),
				);
			}
			const continued = response.status === 206;
			let received = continued ? start : 0;
			const file = await open(path, continued ? "a" : "w");
			try {
				for await (const chunk of response.body) {
					received += chunk.byteLength;
					if (received > size) {
						throw new UpdateVerificationError(
							"size-mismatch",
							`Received more than the expected ${size} bytes`,
						);
					}
					await file.appendFile(chunk);
					stall.refresh();
					onBytes(received);
				}
			} finally {
				await file.close();
			}
		} finally {
			stall.clear();
		}
	}

	let triesWithoutProgress = 0;
	let start = sizeOf(path);
	onBytes(start);
	while (start < size) {
		let failure: unknown;
		try {
			await append(start);
		} catch (error) {
			if (signal.aborted || error instanceof UpdateVerificationError) {
				throw error;
			}
			failure = error;
		}
		const received = sizeOf(path);
		if (received >= size) return;
		failure ??= new Error(
			t("更新包下载不完整。", "Incomplete update download."),
		);
		onInterrupted(failure, received);
		triesWithoutProgress = received > start ? 0 : triesWithoutProgress + 1;
		if (triesWithoutProgress === maxTriesWithoutProgress) throw failure;
		start = received;
		await delay(retryMs, undefined, { signal });
	}
}
