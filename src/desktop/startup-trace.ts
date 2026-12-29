import { setTimeout as sleep } from "node:timers/promises";
import { app, type BrowserWindow } from "electron";
import type { Logger } from "../runtime/log.ts";
import type { ProcessMetricSnapshot, StartupPerf } from "./startup-perf.ts";

function snapshotAppMetrics(): ProcessMetricSnapshot[] {
	return app.getAppMetrics().map((metric) => {
		const name = metric.name ?? metric.serviceName;
		return {
			pid: metric.pid,
			type: metric.type,
			...(name === undefined ? {} : { name }),
			workingSetKB: metric.memory.workingSetSize,
			peakWorkingSetKB: metric.memory.peakWorkingSetSize,
			cumulativeCpuSec: metric.cpu.cumulativeCPUUsage ?? 0,
		};
	});
}

const interactiveProbeScript = `(() => new Promise((resolve) => {
	const deadline = performance.now() + 10000;
	const selector = ".brand-mark, .sidebar, .composer, .auth-card";
	let done = false;
	let timer = 0;
	const finish = (matched) => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		let webPerf;
		try {
			const perf = window.__pupaPerf;
			const raw = perf && typeof perf.snapshot === "function" ? perf.snapshot() : undefined;
			if (raw && typeof raw === "object" && !Array.isArray(raw)) webPerf = raw;
		} catch {}
		resolve({ matched, webPerf });
	};
	const check = () => {
		if (done) return;
		if (document.querySelector(selector)) {
			finish(true);
			return;
		}
		if (performance.now() >= deadline) {
			finish(false);
			return;
		}
		clearTimeout(timer);
		timer = setTimeout(check, 100);
		requestAnimationFrame(check);
	};
	timer = setTimeout(check, 100);
	requestAnimationFrame(check);
}))()`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Notes when the first window is shown, loaded and usable. */
export function traceStartup(
	win: BrowserWindow,
	startupPerf: StartupPerf,
	log: Logger,
) {
	const perfOut = process.env.PUPA_PERF_OUT?.trim() ?? "";
	const quitsAfter = process.env.PUPA_PERF_EXIT_AFTER_INTERACTIVE === "1";

	const readyToShow = new Promise<void>((resolve) => {
		win.once("ready-to-show", () => {
			startupPerf.mark("ready_to_show");
			resolve();
		});
	});

	function save() {
		try {
			startupPerf.writeSummaryFile(perfOut);
		} catch (error) {
			log.error("desktop.startup_perf_write_failed", { error });
		}
	}

	async function traceInteractive() {
		try {
			const probe: unknown = await win.webContents.executeJavaScript(
				interactiveProbeScript,
			);
			if (isRecord(probe)) {
				if (probe.matched === true) startupPerf.mark("renderer_interactive");
				if (isRecord(probe.webPerf)) startupPerf.setWebPerf(probe.webPerf);
			}
			startupPerf.setAppMetrics(snapshotAppMetrics());
			log.info("desktop.startup_interactive", startupPerf.summary());
			save();
		} catch (error) {
			if (win.isDestroyed()) return;
			log.error("desktop.startup_interactive_failed", { error });
			if (quitsAfter) app.quit();
			return;
		}
		// A window that stays hidden may never be ready to show.
		await (quitsAfter ? Promise.race([readyToShow, sleep(2000)]) : readyToShow);
		save();
		if (quitsAfter) app.quit();
	}

	win.webContents.once("did-finish-load", () => {
		startupPerf.mark("did_finish_load");
		log.info("desktop.startup_perf", startupPerf.summary());
		if (perfOut === "") return;
		save();
		if (!win.isDestroyed()) void traceInteractive();
	});
}
