import { register } from "node:module";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { registerOtelContextReader } from "../runtime/diagnostics/index.ts";
import {
	readActiveOtelContext,
	sanitizedIncomingHttpSpanAttributes,
	sanitizedOutgoingHttpSpanAttributes,
	sanitizedUndiciSpanAttributes,
} from "./telemetry.ts";

export function isTelemetryEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return false;
	const tracesExporter = env.OTEL_TRACES_EXPORTER?.trim().toLowerCase();
	if (tracesExporter === "none") return false;
	if (tracesExporter !== undefined && tracesExporter !== "") return true;
	return Boolean(
		env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ||
			env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim(),
	);
}

let sdk: NodeSDK | undefined;
let shuttingDown: Promise<void> | undefined;

function startTelemetry(): void {
	if (!isTelemetryEnabled(process.env)) return;
	// Register ESM loader hooks before app/database modules load so pg and undici are patched.
	register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
	registerOtelContextReader(readActiveOtelContext);
	sdk = new NodeSDK({
		instrumentations: [
			getNodeAutoInstrumentations({
				"@opentelemetry/instrumentation-dns": { enabled: false },
				"@opentelemetry/instrumentation-fs": { enabled: false },
				"@opentelemetry/instrumentation-net": { enabled: false },
				"@opentelemetry/instrumentation-http": {
					ignoreIncomingRequestHook: (req) =>
						req.url === "/healthz" || req.url?.startsWith("/healthz?") === true,
					startIncomingSpanHook: (req) =>
						sanitizedIncomingHttpSpanAttributes(req),
					startOutgoingSpanHook: (req) =>
						sanitizedOutgoingHttpSpanAttributes(req),
				},
				"@opentelemetry/instrumentation-undici": {
					startSpanHook: (req) => sanitizedUndiciSpanAttributes(req),
				},
			}),
		],
	});
	sdk.start();
}

startTelemetry();

export function shutdownTelemetry(): Promise<void> {
	if (sdk === undefined) return Promise.resolve();
	const active = sdk;
	shuttingDown ??= active
		.shutdown()
		.catch(() => undefined)
		.finally(() => {
			registerOtelContextReader(undefined);
			sdk = undefined;
		});
	return shuttingDown;
}
