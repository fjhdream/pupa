import { z } from "zod";
import { RequestId, TraceId } from "./ids.ts";

export const ApiErrorCode = z.enum([
	"invalid_request",
	"unauthenticated",
	"forbidden",
	"not_found",
	"setup_done",
	"invalid_credentials",
	"too_many_attempts",
	"email_taken",
	"handle_taken",
	"invite_not_usable",
	"program_not_ready",
	"mount_unavailable",
	"forbidden_origin",
	"stale_context",
	"internal",
	"client_outdated",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const ApiError = z.object({
	error: z.object({
		code: ApiErrorCode,
		message: z.string(),
		traceId: TraceId.optional(),
		requestId: RequestId.optional(),
	}),
});
export type ApiError = z.infer<typeof ApiError>;

const expectedValidationCodes = new Set<ApiErrorCode>([
	"invalid_credentials",
	"email_taken",
	"handle_taken",
	"invite_not_usable",
	"setup_done",
]);

export const isExpectedValidationError = (
	code: ApiErrorCode,
	httpStatus?: number,
): boolean => {
	if (httpStatus !== undefined && httpStatus >= 500) return false;
	if (code === "invalid_request") {
		return httpStatus === undefined || httpStatus === 400 || httpStatus === 422;
	}
	return expectedValidationCodes.has(code);
};
