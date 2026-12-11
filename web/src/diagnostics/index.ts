export {
	CopyDiagnosticsAction,
	type CopyDiagnosticsActionProps,
} from "./CopyDiagnosticsAction.tsx";
export {
	captureCopyParent,
	createWebClipboardSink,
	type DesktopClipboardWriteResult,
	type DomElementLike,
	type DomParentLike,
	getDesktopDiagBridge,
	type PupaDesktopDiagBridge,
	type WebClipboardContext,
} from "./clipboard-sink.ts";
export { RootErrorBoundary } from "./ErrorBoundary.tsx";
export {
	buildHttpFault,
	type ClientError,
	type ClientErrorMeta,
	causalFromClientError,
	domainOfRoute,
	recordClientError,
} from "./http.ts";
export {
	acknowledgeSilentAlerts,
	buildManualDiagnosticFault,
	type CopyDiagnosticsOptions,
	closeManualCopy,
	copyDiagnostics,
	deriveRenderCrashFault,
	hasUnacknowledgedSilentAlert,
	installGlobalErrorHooks,
	openManualCopy,
	recordRenderCrash,
	SILENT_ALERT_WINDOW_MS,
	scrubRoutePath,
	setDiagnosticRuntimeMode,
	shouldShowCopyDiagnostics,
	useHasSilentAlert,
	useManualCopyText,
	webDiagnostics,
} from "./hub.ts";
export { ManualCopyDialog, ManualCopyDialogHost } from "./ManualCopyDialog.tsx";
