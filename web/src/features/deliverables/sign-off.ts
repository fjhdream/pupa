import type { ArtifactId, EditionId } from "@pupa/contract/ids.ts";
import {
	latestArtifactSeq,
	latestEdition,
	type RoomState,
} from "@pupa/contract/room.ts";
import { useState } from "react";
import type {
	ConfirmFinalizeSnapshot,
	EditionSubmission,
} from "./edition-submission.ts";

/** Where a person stands in signing off or reopening. `changed` and `limit` say why it stopped. */
export type SignOffStep =
	| { kind: "idle" }
	| { kind: "confirm"; snapshot: ConfirmFinalizeSnapshot }
	| { kind: "reopen" }
	| { kind: "changed" }
	| { kind: "limit" };

const idle: SignOffStep = { kind: "idle" };

export function signOffSnapshot(
	state: RoomState,
	artifactIds: ArtifactId[],
	summary: string,
): ConfirmFinalizeSnapshot {
	return {
		expectedEditionNumber: latestEdition(state)?.number ?? 0,
		expectedLatestArtifactSeq: latestArtifactSeq(state),
		artifactIds,
		summary,
	};
}

/** Whether the room has moved on from what a person was asked to confirm. */
export function isStaleSignOff(
	snapshot: ConfirmFinalizeSnapshot,
	state: RoomState,
	summary: string,
) {
	return (
		snapshot.expectedEditionNumber !== (latestEdition(state)?.number ?? 0) ||
		snapshot.expectedLatestArtifactSeq !== latestArtifactSeq(state) ||
		snapshot.summary !== summary ||
		snapshot.acceptArtifacts?.some((file) => {
			const lineage = state.artifacts.get(file.artifactId)?.lineageKey ?? "";
			const accepted = state.acceptedArtifacts.get(lineage)?.artifactId ?? null;
			return file.expectedAcceptedArtifactId !== accepted;
		}) === true
	);
}

/** Asks before signing off where needed, and withdraws the question once its answer would be stale. */
export function useSignOff({
	state,
	summary,
	allowed,
	submission,
	onFinalized,
}: {
	state: RoomState;
	summary: string;
	allowed: boolean;
	submission: EditionSubmission;
	onFinalized: (id: EditionId) => void;
}) {
	const [step, setStep] = useState(idle);
	if (
		step.kind === "confirm" &&
		(!allowed || isStaleSignOff(step.snapshot, state, summary))
	) {
		setStep({ kind: "changed" });
	}

	async function submit(snapshot: ConfirmFinalizeSnapshot) {
		setStep(idle);
		const result = await submission.finalize(snapshot);
		if (result?.ok) onFinalized(result.value.edition.id);
	}

	function start(snapshot: ConfirmFinalizeSnapshot, ask: boolean) {
		submission.clear();
		if (ask || snapshot.expectedEditionNumber > 0) {
			setStep({ kind: "confirm", snapshot });
		} else {
			void submit(snapshot);
		}
	}

	return {
		step,
		setStep,
		start,
		submit,
		/** Leaves a step, unless another one has taken its place. */
		leave: (kind: SignOffStep["kind"]) =>
			setStep((current) => (current.kind === kind ? idle : current)),
	};
}
