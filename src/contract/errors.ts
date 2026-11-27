import { z } from "zod";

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
	"workspace_not_a_directory",
	"forbidden_origin",
	"stale_context",
	"internal",
	"client_outdated",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const ApiError = z.object({
	error: z.object({ code: ApiErrorCode, message: z.string() }),
});
export type ApiError = z.infer<typeof ApiError>;
