import type { Member } from "@pupa/contract/events.ts";
import type { MemberId } from "@pupa/contract/ids.ts";
import type {
	MemberContributionCount,
	RoomArtifactRecord,
} from "@pupa/contract/room.ts";
import type { ReactNode } from "react";
import { Avatar } from "../../Avatar.tsx";
import { t } from "../../i18n.ts";
import { memberDisplayName } from "../../labels.ts";
import {
	ArtifactKindIcon,
	DeliverableKindBadge,
	ExternalOpen,
} from "./ArtifactPanel.tsx";
import {
	artifactMetaLine,
	artifactSecondaryExcerpt,
	externalUrlOf,
} from "./deliverables.ts";

const unknownMember = {
	kind: "human" as const,
	userId: undefined,
	get displayName() {
		return t("未知成员", "Unknown member");
	},
};

function ContribChip({
	member,
	name,
	count,
	unit,
}: {
	readonly member: Member | typeof unknownMember;
	readonly name: string;
	readonly count?: number;
	readonly unit?: (count: number) => string;
}) {
	return (
		<>
			<Avatar member={member} size="sm" />
			<span className="colophon-contrib-name">{name}</span>
			{member.kind === "agent" ? (
				<span className="badge">Agent</span>
			) : (
				member !== unknownMember && (
					<span className="sr-only">{t("真人", "Human")}</span>
				)
			)}
			{count !== undefined && unit !== undefined && (
				<span className="colophon-contrib-count">
					{count} {unit(count)}
				</span>
			)}
		</>
	);
}

export function ContributorRow({
	label,
	memberId,
	items,
	unit,
	memberById,
	renderDiscussion,
}: {
	readonly label: string;
	readonly memberId?: MemberId | null;
	readonly items?: readonly MemberContributionCount[];
	readonly unit?: (count: number) => string;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly renderDiscussion?: (id: MemberId, chip: ReactNode) => ReactNode;
}) {
	if (items !== undefined) {
		if (items.length === 0) return null;
		return (
			<div className="colophon-contrib-row">
				<dt>{label}</dt>
				<dd>
					<ul className="colophon-contrib-list">
						{items.map(({ memberId: id, count }) => {
							const chip = (
								<ContribChip
									key={id}
									member={memberById.get(id) ?? unknownMember}
									name={memberDisplayName(memberById, id)}
									count={count}
									unit={unit}
								/>
							);
							return renderDiscussion ? (
								<li key={id}>{renderDiscussion(id, chip)}</li>
							) : (
								<li key={id} className="colophon-contrib-chip">
									{chip}
								</li>
							);
						})}
					</ul>
				</dd>
			</div>
		);
	}
	const member =
		memberId !== undefined && memberId !== null
			? memberById.get(memberId)
			: undefined;
	if (member === undefined) return null;
	return (
		<div className="colophon-contrib-row">
			<dt>{label}</dt>
			<dd>
				<span className="colophon-contrib-chip">
					<ContribChip
						member={member}
						name={memberDisplayName(memberById, member.id)}
					/>
				</span>
			</dd>
		</div>
	);
}

export function ManifestItem({
	artifact,
	memberById,
	selectable,
	disabled,
	included,
	onToggle,
	onOpen,
}: {
	readonly artifact: RoomArtifactRecord;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly selectable: boolean;
	readonly disabled: boolean;
	readonly included: boolean;
	readonly onToggle: (artifact: RoomArtifactRecord) => void;
	readonly onOpen: (artifact: RoomArtifactRecord) => void;
}) {
	const externalUrl = externalUrlOf(artifact.source);
	const excerpt = artifactSecondaryExcerpt(artifact.source, artifact.summary);
	return (
		<li
			className="colophon-manifest-item"
			data-excluded={selectable && !included ? "true" : undefined}
		>
			{selectable && (
				<label className="colophon-check">
					<input
						type="checkbox"
						checked={included}
						disabled={disabled}
						aria-label={t(`包含 ${artifact.name}`, `Include ${artifact.name}`)}
						onChange={() => onToggle(artifact)}
					/>
				</label>
			)}
			<button
				type="button"
				className="colophon-item-link"
				title={artifact.name}
				aria-label={t(
					`查看 ${artifact.name} v${artifact.version}`,
					`View ${artifact.name} v${artifact.version}`,
				)}
				onClick={() => onOpen(artifact)}
			>
				<ArtifactKindIcon source={artifact.source} />
				<span className="colophon-item-body">
					<span className="colophon-item-head">
						<strong>{artifact.name}</strong>
						<DeliverableKindBadge source={artifact.source} />
						<span className="artifact-version">v{artifact.version}</span>
					</span>
					<span className="colophon-item-meta">
						{selectable && !included && <span>{t("已排除", "Excluded")}</span>}
						<span>{memberDisplayName(memberById, artifact.createdBy)}</span>
						<span>{artifactMetaLine(artifact.source)}</span>
					</span>
					{excerpt !== undefined && (
						<span className="colophon-item-excerpt">{excerpt}</span>
					)}
				</span>
			</button>
			{externalUrl !== undefined && (
				<ExternalOpen url={externalUrl} name={artifact.name} />
			)}
		</li>
	);
}
