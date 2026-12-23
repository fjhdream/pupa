import type { ArtifactId } from "@pupa/contract/ids.ts";
import type {
	AcceptedArtifact,
	RoomArtifactRecord,
} from "@pupa/contract/room.ts";
import type { ArtifactSource } from "@pupa/contract/workspaces.ts";
import type { ConfirmFinalizeSnapshot } from "../src/features/deliverables/ColophonDialogs.tsx";
import type { ColophonDraft } from "../src/features/deliverables/DeliveryColophon.tsx";
import {
	at,
	ids,
	person,
	type SourceScenario,
	sourceOf,
	writer,
} from "./samples.ts";

/** What a deliverable is: a file, code, a check, a link or a decision. */
export function artifactSource({
	scenario = "file",
}: {
	scenario?: SourceScenario;
} = {}): ArtifactSource {
	return sourceOf(scenario);
}

/** One version of a deliverable. Version 2 is the latest one in the room. */
export function artifact(
	{
		name = "发布计划.md",
		version = 2,
		type = "file",
		summary = "",
	}: {
		name?: string;
		version?: number;
		type?: SourceScenario;
		summary?: string;
	} = {},
	index = 0,
): RoomArtifactRecord {
	const own = index === 0;
	return {
		id: ids.artifact(own ? version : version + index * 100),
		lineageKey: own ? "plan" : `plan-${index}`,
		name,
		version,
		parentArtifactId: null,
		source: sourceOf(type),
		createdBy: writer,
		runId: null,
		workspaceId: null,
		...(summary === "" ? {} : { summary }),
		publishedAt: at("10:20:00"),
		seq: 6 + index,
	};
}

/** Which version of a deliverable people approved as final. */
export function acceptedArtifact({
	version = 1,
}: {
	version?: number;
} = {}): AcceptedArtifact {
	return {
		artifactId: ids.artifact(version),
		lineageKey: "plan",
		acceptedBy: person,
		acceptedAt: at("10:40:00"),
		strategy: "manual",
	};
}

/** The files with no preview. None has that problem in a design. */
export function unavailableArtifacts(): ReadonlySet<ArtifactId> {
	return new Set();
}

export function colophonDraft({
	summary = "两周发布计划，含分工与验收标准",
}: {
	summary?: string;
} = {}): ColophonDraft {
	return { summary, excludedIds: new Set() };
}

/** What signing off would lock. */
export function finalizeSnapshot({
	edition = 2,
	deliverables = 3,
	replacesFile = false,
}: {
	edition?: number;
	deliverables?: number;
	replacesFile?: boolean;
} = {}): ConfirmFinalizeSnapshot {
	return {
		expectedEditionNumber: edition - 1,
		expectedLatestArtifactSeq: 6,
		artifactIds: Array.from({ length: Math.max(0, deliverables) }, (_, index) =>
			ids.artifact(index + 1),
		),
		summary: "两周发布计划",
		...(edition > 1 ? { previousEditionNumber: edition - 1 } : {}),
		...(replacesFile
			? {
					replaceArtifact: {
						name: "发布计划.md",
						previousVersion: 1,
						nextVersion: 2,
					},
				}
			: {}),
	};
}
