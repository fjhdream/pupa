import type { ArtifactId, DeliveryId, EditionId } from "@pupa/contract/ids.ts";
import type { FinalizeEditionRequest } from "@pupa/contract/web-api.ts";
import { useRef, useState } from "react";
import { api, type ClientError, type Result } from "../../api.ts";

/** What to sign off, and what to tell the person who confirms it. */
export interface ConfirmFinalizeSnapshot extends FinalizeEditionRequest {
	readonly replaceArtifact?: {
		readonly name: string;
		readonly previousVersion?: number;
		readonly nextVersion: number;
	};
}

/** `artifactId` names the file the request was made from. Signing off can also start in the edition. */
export type EditionAction =
	| { kind: "accept"; artifactId: ArtifactId; latestId: ArtifactId }
	| { kind: "finalize"; artifactId?: ArtifactId }
	| { kind: "review" }
	| { kind: "reopen" };

export type Submission =
	| { kind: "idle" }
	| { kind: "pending"; action: EditionAction }
	| { kind: "failed"; action: EditionAction; error: ClientError };

const idle: Submission = { kind: "idle" };

/** The failure a sheet has to show: one file's, or anything about the edition. */
export function failureOf(
	submission: Submission,
	sheet: "edition" | ArtifactId,
) {
	if (submission.kind !== "failed") return null;
	const { action } = submission;
	const shown =
		sheet === "edition"
			? action.kind !== "accept"
			: (action.kind === "accept" || action.kind === "finalize") &&
				action.artifactId === sheet;
	return shown ? submission : null;
}

/** Sends one edition request at a time, and keeps its outcome while sheets open and close. */
export function useEditionSubmission(deliveryId: DeliveryId) {
	const [state, setState] = useState(idle);
	const running = useRef(false);

	async function submit<T>(
		action: EditionAction,
		request: () => Promise<Result<T>>,
	) {
		// The buttons stay enabled until the next render.
		if (running.current) return null;
		running.current = true;
		setState({ kind: "pending", action });
		const result = await request();
		running.current = false;
		setState(
			result.ok ? idle : { kind: "failed", action, error: result.error },
		);
		return result;
	}

	return {
		state,
		pending: state.kind === "pending" ? state.action : null,
		clear: () =>
			setState((current) => (current.kind === "failed" ? idle : current)),
		accept: (
			artifactId: ArtifactId,
			expectedAcceptedArtifactId: ArtifactId | null,
			expectedLatestArtifactId: ArtifactId,
		) =>
			submit(
				{ kind: "accept", artifactId, latestId: expectedLatestArtifactId },
				() =>
					api.acceptArtifact(deliveryId, artifactId, {
						expectedAcceptedArtifactId,
						expectedLatestArtifactId,
					}),
			),
		finalize: ({ replaceArtifact, ...request }: ConfirmFinalizeSnapshot) =>
			submit(
				{
					kind: "finalize",
					artifactId: request.acceptArtifacts?.[0]?.artifactId,
				},
				() => api.finalizeEdition(deliveryId, request),
			),
		requestReview: (summary: string) =>
			submit({ kind: "review" }, () =>
				api.requestReview(deliveryId, { summary }),
			),
		reopen: (fromEditionId: EditionId, reason: string) =>
			submit({ kind: "reopen" }, () =>
				api.reopenDelivery(deliveryId, {
					fromEditionId,
					...(reason === "" ? {} : { reason }),
				}),
			),
	};
}

export type EditionSubmission = ReturnType<typeof useEditionSubmission>;
