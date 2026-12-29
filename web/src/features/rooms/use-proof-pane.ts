import type { ArtifactId, DeliveryId, EditionId } from "@pupa/contract/ids.ts";
import {
	latestEdition,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import {
	type SetStateAction,
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { reviewOf } from "../../review.ts";
import {
	emptyColophonDraft,
	failureOf,
	useEditionSubmission,
} from "../deliverables/index.ts";
import type { Connection } from "./connection.ts";
import type { useMemberRail } from "./MemberPanel.tsx";

type ProofPane =
	| { kind: "colophon"; editionId?: EditionId; justFinalized?: boolean }
	| {
			kind: "artifact";
			artifactId: ArtifactId;
			returnToColophon?: { editionId?: EditionId };
	  };

function focusOutsideSheet() {
	const active = document.activeElement;
	return active instanceof HTMLElement &&
		active !== document.body &&
		!active.closest(".artifact-proof")
		? active
		: null;
}

/** The sheet beside the room: one file, or the edition being signed off. */
export function useProofPane({
	deliveryId,
	state,
	connection,
	rail,
}: {
	deliveryId: DeliveryId;
	state: RoomState;
	connection: Connection;
	rail: ReturnType<typeof useMemberRail>;
}) {
	const submission = useEditionSubmission(deliveryId);
	const [pane, setPane] = useState<ProofPane | null>(null);

	function show(next: SetStateAction<ProofPane | null>) {
		if (pane !== null) {
			const sheet = pane.kind === "artifact" ? pane.artifactId : "edition";
			// The person has read the failure on the sheet they leave.
			if (failureOf(submission.state, sheet) !== null) submission.clear();
		}
		setPane(next);
	}

	const opener = useRef<HTMLElement | null>(null);
	/** Closes the member list, and tells whether focus came from outside the sheet. */
	function makeWay() {
		const active = focusOutsideSheet();
		if (active) opener.current = active;
		if (rail.open) rail.toggle();
		return active !== null;
	}
	useLayoutEffect(() => {
		if (pane !== null || !opener.current) return;
		const target = opener.current;
		opener.current = null;
		if (target.isConnected) target.focus({ preventScroll: true });
		if (document.activeElement !== target) {
			document
				.querySelector<HTMLElement>(".artifact-compact-toggle")
				?.focus({ preventScroll: true });
		}
	}, [pane]);

	// The POST may finish before the room stream. Keep its id even if the sheet closes.
	const [confirmedId, setConfirmedId] = useState<EditionId>();
	const pendingId =
		confirmedId !== undefined && !state.editions.has(confirmedId)
			? confirmedId
			: undefined;
	const stream = useRef(0);
	useLayoutEffect(() => {
		if (connection !== "live") {
			stream.current++;
			setPane((current) =>
				current?.kind === "colophon" && current.justFinalized
					? { ...current, justFinalized: false }
					: current,
			);
		}
	}, [connection]);

	const [draft, setDraft] = useState(emptyColophonDraft);
	const [unavailable, setUnavailable] = useState<ReadonlySet<ArtifactId>>(
		() => new Set(),
	);
	const onPreviewResult = useCallback((id: ArtifactId, failed: boolean) => {
		setUnavailable((current) => {
			if (current.has(id) === failed) return current;
			const next = new Set(current);
			if (failed) {
				next.add(id);
			} else {
				next.delete(id);
			}
			return next;
		});
	}, []);

	/** `from` is the edition the file was opened from, to go back to. */
	function openArtifact(
		artifact: RoomArtifactRecord,
		from?: { editionId?: EditionId },
	) {
		const external = makeWay();
		show((current) => ({
			kind: "artifact",
			artifactId: artifact.id,
			returnToColophon:
				from ??
				(!external && current?.kind === "artifact"
					? current.returnToColophon
					: undefined),
		}));
	}

	function selectEdition(editionId = pendingId) {
		if (editionId !== undefined && !state.editions.has(editionId)) {
			setConfirmedId(editionId);
		}
		show({
			kind: "colophon",
			...(editionId === undefined ? {} : { editionId }),
		});
	}

	function openColophon(editionId = pendingId) {
		makeWay();
		selectEdition(
			editionId ??
				(reviewOf(state) === "final" ? latestEdition(state)?.id : undefined),
		);
	}

	const submissionStream = stream.current;
	function onFinalized(editionId: EditionId) {
		setConfirmedId(editionId);
		setDraft((current) => (current === draft ? emptyColophonDraft : current));
		if (focusOutsideSheet()) return;
		const justFinalized =
			connection === "live" && stream.current === submissionStream;
		setPane((current) =>
			current === pane
				? { kind: "colophon", editionId, justFinalized }
				: current,
		);
	}

	return {
		pane,
		submission,
		pendingId,
		draft,
		setDraft,
		unavailable,
		onPreviewResult,
		openArtifact,
		selectEdition,
		openColophon,
		onFinalized,
		close: () => show(null),
	};
}
