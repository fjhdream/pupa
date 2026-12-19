import { z } from "zod";
import { MachineId } from "../../../../packages/contract/src/ids.ts";

export const SandboxRef = z.string().min(1).max(200).brand<"SandboxRef">();
export type SandboxRef = z.infer<typeof SandboxRef>;

export const SandboxErrorCode = z.enum([
	"create-failed",
	"gone",
	"quota",
	"bundle-failed",
	"token-failed",
	"launch-failed",
	"never-connected",
	"network",
	"unknown",
]);
export type SandboxErrorCode = z.infer<typeof SandboxErrorCode>;

export const SandboxStep = z.enum([
	"create",
	"open",
	"token",
	"bundle",
	"launch",
	"destroy",
]);
export type SandboxStep = z.infer<typeof SandboxStep>;

export interface SandboxFailure {
	code: SandboxErrorCode;
	step: SandboxStep;
}

export interface SandboxState {
	sandboxId: SandboxRef | null;
	startedAt: string | null;
	attempts: number;
	retryAt: string;
	lastError: SandboxFailure | null;
}

export interface SandboxRecord extends SandboxState {
	machineId: MachineId;
	revoked: boolean;
	lastSeenAt: string | null;
}

export const sandboxColumns =
	"s.machine_id, s.sandbox_id, s.started_at, s.attempts, s.retry_at, s.last_error, s.last_error_step, m.revoked_at, m.last_seen_at";

export const SandboxRow = z
	.object({
		machine_id: MachineId,
		sandbox_id: SandboxRef.nullable(),
		started_at: z.string().nullable(),
		attempts: z.number().int(),
		retry_at: z.string(),
		last_error: SandboxErrorCode.catch("unknown").nullable(),
		last_error_step: SandboxStep.nullable().catch(null),
		revoked_at: z.string().nullable(),
		last_seen_at: z.string().nullable(),
	})
	.transform(
		(row): SandboxRecord => ({
			machineId: row.machine_id,
			sandboxId: row.sandbox_id,
			startedAt: row.started_at,
			attempts: row.attempts,
			retryAt: row.retry_at,
			lastError:
				row.last_error === null || row.last_error_step === null
					? null
					: { code: row.last_error, step: row.last_error_step },
			revoked: row.revoked_at !== null,
			lastSeenAt: row.last_seen_at,
		}),
	);
