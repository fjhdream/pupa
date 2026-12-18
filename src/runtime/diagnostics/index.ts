export {
	type ReadLogTailFileOptions,
	readRedactedLogTailFile,
	type ScrubLogTailOptions,
	scrubLogTailText,
} from "./log-tail.ts";
export {
	type ActiveOtelContext,
	bindTraceSnapshot,
	currentOtelContext,
	currentTraceContext,
	type DiagnosticIdentityMode,
	diagnosticIdentityModeFromEnv,
	parseIncomingTraceId,
	type RequestTraceMeta,
	registerOtelContextReader,
	runWithExplicitTrace,
	runWithRequestTrace,
	type ServerTraceContext,
} from "./trace-context.ts";
