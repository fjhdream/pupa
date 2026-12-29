import type { Member } from "@pupa/contract/events.ts";
import type {
	ArtifactId,
	EditionId,
	MachineId,
	MemberId,
	RunId,
} from "@pupa/contract/ids.ts";
import type { MessageImage } from "@pupa/contract/images.ts";
import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import type { BlockedAgents } from "../../agent-readiness.ts";
import { t } from "../../i18n.ts";
import { memberDisplayName, modelLabel, runsWhere } from "../../labels.ts";
import { Time } from "../../Time.tsx";
import { CheckProposalRow } from "../checks/index.tsx";
import { ArtifactTimelineCard } from "../deliverables/index.ts";
import type { FeedEntry, RunAsks, WatchLine } from "../runs/index.ts";
import { MessageRow } from "./MessageRow.tsx";
import { RecoveryCard } from "./RecoveryCard.tsx";
import { RunGroup } from "./RunCard.tsx";

function joinText(member: Member) {
	switch (member.kind) {
		case "human":
			return `${member.displayName} ${member.role === "owner" ? t("创建了交付", "created the delivery") : t("加入了交付", "joined the delivery")}`;
		case "agent":
			return `${member.displayName} ${t("加入了交付", "joined the delivery")} · ${modelLabel(member.agent.runner, member.agent.model)} · ${runsWhere(member.agent.host)}`;
		default: {
			const exhaustive: never = member;
			return exhaustive;
		}
	}
}

function JoinLine({ member, at }: { member: Member; at: string }) {
	return (
		<p className="join">
			<span>{joinText(member)}</span>
			<Time at={at} />
		</p>
	);
}

export interface RoomTimeline {
	delivery: Delivery;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	selfId: MemberId | undefined;
	previewId: ArtifactId | null;
	selectedEditionId?: EditionId | null;
	onPreview: (artifact: RoomArtifactRecord) => void;
	onOpenEdition?: (editionId: EditionId) => void;
	blocked: BlockedAgents;
	onCiteAttachment?: (image: MessageImage) => void;
}

/** One row of the timeline, whatever happened there. */
export function TimelineEntry({
	entry,
	delivery,
	state,
	memberById,
	selfId,
	previewId,
	selectedEditionId,
	onPreview,
	onOpenEdition,
	blocked,
	onCiteAttachment,
	watchesByAsker,
	asks,
	ownsMachine,
}: RoomTimeline & {
	entry: FeedEntry;
	watchesByAsker: ReadonlyMap<RunId, readonly WatchLine[]>;
	asks: ReadonlyMap<RunId, RunAsks>;
	ownsMachine: (machineId: MachineId) => boolean;
}) {
	switch (entry.kind) {
		case "joined": {
			const member = memberById.get(entry.memberId);
			return member === undefined ? null : (
				<JoinLine member={member} at={entry.at} />
			);
		}
		case "message":
			return (
				<MessageRow
					message={entry.message}
					at={entry.at}
					memberById={memberById}
					continued={entry.continued}
					artifacts={state.artifacts}
					onPreview={onPreview}
					deliveryId={delivery.id}
					onCiteAttachment={onCiteAttachment}
				/>
			);
		case "group":
			return (
				<RunGroup
					deliveryId={delivery.id}
					runs={entry.runs}
					memberById={memberById}
					watchesByAsker={watchesByAsker}
					asks={asks}
					selfId={selfId}
					ownsMachine={ownsMachine}
					blocked={blocked}
				/>
			);
		case "acceptance": {
			const artifact = state.artifacts.get(entry.artifactId);
			if (!artifact) return null;
			const previous =
				entry.previousId && state.artifacts.get(entry.previousId);
			const who = memberDisplayName(memberById, entry.acceptedBy);
			return (
				<p className="join">
					<span>
						<bdi>{who}</bdi>{" "}
						{previous && previous.id !== artifact.id
							? t(
									`将《${artifact.name}》终稿由 v${previous.version} 改为 v${artifact.version}`,
									`changed “${artifact.name}” final from v${previous.version} to v${artifact.version}`,
								)
							: t(
									`采纳了《${artifact.name}》v${artifact.version}`,
									`approved “${artifact.name}” v${artifact.version}`,
								)}
					</span>
					<Time at={entry.at} />
				</p>
			);
		}
		case "check": {
			const proposed = entry.checkIds.flatMap((checkId) => {
				const check = state.checks.get(checkId);
				return check === undefined ? [] : [check];
			});
			return proposed.length === 0 ? null : (
				<CheckProposalRow
					deliveryId={delivery.id}
					at={entry.at}
					checks={proposed}
					memberById={memberById}
					runs={state.runs}
				/>
			);
		}
		case "artifact": {
			const artifact = state.artifacts.get(entry.artifactId);
			return artifact === undefined ? null : (
				<ArtifactTimelineCard
					deliveryId={delivery.id}
					artifact={artifact}
					selected={previewId === artifact.id}
					memberById={memberById}
					accepted={state.acceptedArtifacts.get(artifact.lineageKey)}
					onPreview={onPreview}
				/>
			);
		}
		case "recovery": {
			return (
				<RecoveryCard
					deliveryId={delivery.id}
					entry={entry}
					owns={ownsMachine(entry.machineId)}
					blocked={blocked}
					memberById={memberById}
				/>
			);
		}
		case "edition": {
			const edition = state.editions.get(entry.editionId);
			if (edition === undefined) {
				return null;
			}
			const who = memberDisplayName(memberById, edition.finalizedBy);
			const selected = selectedEditionId === edition.id;
			return (
				<div
					className="edition-milestone"
					data-selected={selected ? "true" : undefined}
				>
					<button
						type="button"
						className="edition-milestone-button"
						aria-current={selected ? "true" : undefined}
						onClick={() => onOpenEdition?.(edition.id)}
					>
						<span className="badge badge-accepted">
							{t(
								`第 ${edition.number} 版定稿`,
								`Edition ${edition.number} signed off`,
							)}
						</span>
						<span className="edition-milestone-meta">
							<bdi>{who}</bdi>{" "}
							{t(
								`落印 · ${edition.artifactIds.length} 项交付物`,
								`signed off · ${edition.artifactIds.length} ${edition.artifactIds.length === 1 ? "deliverable" : "deliverables"}`,
							)}
						</span>
						{edition.summary !== "" && (
							<span className="edition-milestone-summary">
								{edition.summary}
							</span>
						)}
					</button>
					<Time at={entry.at} />
				</div>
			);
		}
		case "reopened": {
			const fromEdition = state.editions.get(entry.fromEditionId);
			const who = memberDisplayName(memberById, entry.reopenedBy);
			return (
				<p className="join">
					<span>
						<bdi>{who}</bdi>{" "}
						{fromEdition === undefined
							? t("发起了修订", "started a revision")
							: t(
									`基于第 ${fromEdition.number} 版发起了修订`,
									`started a revision of Edition ${fromEdition.number}`,
								)}
						{entry.reason ? t(`：${entry.reason}`, ` · ${entry.reason}`) : ""}
					</span>
					<Time at={entry.at} />
				</p>
			);
		}
		default: {
			const exhaustive: never = entry;
			return exhaustive;
		}
	}
}
