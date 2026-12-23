import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";

/** What Copy diagnostics would copy. The action only shows with a fault. */
export function fault(): DiagnosticFault {
	return {
		kind: "http",
		visibility: "ui-visible",
		faultClass: "system",
		route: "/api/session",
		method: "GET",
		code: "network",
		surfaceMessage: "network",
		primarySlice: "http",
	};
}
