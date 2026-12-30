import { z } from "zod";
import { RequestId, TraceId } from "./ids.ts";

export const ApiErrorCode = z.enum([
	"invalid_request",
	"unauthenticated",
	"forbidden",
	"not_found",
	"invalid_credentials",
	"too_many_attempts",
	"email_taken",
	"handle_taken",
	"invite_not_usable",
	"program_not_ready",
	"mount_unavailable",
	"forbidden_origin",
	"stale_context",
	"stale_acceptance",
	"stale_edition",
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

export const staleAcceptanceMessage = "终稿已变更，请重新核对。";

export const staleEditionMessage = "交付物或版次已变更，请重新核对。";

const expectedValidationCodes = new Set<ApiErrorCode>([
	"invalid_credentials",
	"email_taken",
	"handle_taken",
	"invite_not_usable",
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
