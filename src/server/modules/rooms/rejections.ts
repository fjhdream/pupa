import type {
	EventBody,
	Handle,
} from "../../../../packages/contract/src/events.ts";
import type { Email } from "../../../../packages/contract/src/web-api.ts";
import type {
	AcceptancePolicy,
	MountName,
} from "../../../../packages/contract/src/workspaces.ts";

export type InviteState = "open" | "expired" | "accepted";

export type Rejection =
	| { kind: "not_member" }
	| { kind: "owner_only"; action: string }
	| { kind: "admin_only"; action: string }
	| { kind: "machine_unavailable" }
	| { kind: "program_not_ready"; hint: string }
	| { kind: "invalid_model" }
	| { kind: "handle_taken"; handle: Handle }
	| { kind: "risk_unconfirmed" }
	| { kind: "thinking_mismatch" }
	| { kind: "already_member"; email: Email }
	| { kind: "invite_closed"; state: Exclude<InviteState, "open"> }
	| { kind: "wrong_account" }
	| { kind: "email_taken" }
	| { kind: "guest_refused" }
	| { kind: "org_role_only"; action: string }
	| { kind: "no_org" }
	| { kind: "signup_closed" }
	| { kind: "account_exists" }
	| { kind: "already_in_org"; email: Email }
	| { kind: "org_invite_closed"; state: Exclude<InviteState, "open"> }
	| { kind: "mount_unavailable"; mountName: MountName }
	| { kind: "server_mount_forbidden" }
	| { kind: "sandbox_mount_forbidden" }
	| { kind: "sandboxes_unavailable" }
	| { kind: "artifact_not_found" }
	| { kind: "stale_acceptance" }
	| { kind: "stale_edition" }
	| { kind: "already_final" }
	| { kind: "invalid_edition_artifacts"; reason: string }
	| { kind: "workspace_not_found" }
	| { kind: "acceptance_forbidden"; policy: AcceptancePolicy["kind"] };

export interface Rejected {
	ok: false;
	rejection: Rejection;
}

export interface Accepted<Id> {
	ok: true;
	id: Id;
	events: EventBody[];
}

export type Decision<Id> = Accepted<Id> | Rejected;

export function reject(rejection: Rejection): Rejected {
	return { ok: false, rejection };
}
