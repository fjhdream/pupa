import type { Member } from "@pupa/contract/events.ts";
import type {
	ArtifactId,
	DeliveryId,
	MachineId,
	MemberId,
} from "@pupa/contract/ids.ts";
import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import {
	ArrowDownIcon,
	BotIcon,
	PlusIcon,
	RefreshIcon,
	RepeatIcon,
} from "../../icons.tsx";
import { modelLabel, runsWhere } from "../../labels.ts";
import { mark, measure, perfNow, recordPhase } from "../../perf.ts";
import type { BlockedAgents } from "../../readiness.ts";
import { FormError } from "../accounts/index.ts";
import { ArtifactTimelineCard } from "./ArtifactPanel.tsx";
import { MessageBody } from "./MessageBody.tsx";
import { MessageRow, Time } from "./MessageRow.tsx";
import { RunGroup } from "./RunCard.tsx";
import {
	type FeedEntry,
	feedEntries,
	followedUp,
	memberHandleKey,
	runClockKey,
	watchLinesByAsker,
} from "./run-group.ts";

const bottomSlackPx = 32;

const RecoveryCard = ({
	deliveryId,
	entry,
	owns,
	blockedHint,
	canRetry,
}: {
	deliveryId: DeliveryId;
	entry: Extract<FeedEntry, { kind: "recovery" }>;
	owns: boolean;
	blockedHint: string | null;
	canRetry: boolean;
}) => {
	const [error, setError] = useState<ClientError | null>(null);
	const revoked = entry.cause === "revoked";
	const sentence = revoked
		? `「${entry.machineName}」的凭证已经撤销。重新连接会换成一台新机器，原来的 Agent 还绑在旧机器上，不能在这里重新发起。`
		: `「${entry.machineName}」断开后没有在两分钟内恢复。重新发起会把上次做过的修改再做一遍。`;
	const retryAll = async () => {
		setError(null);
		for (const runId of entry.runIds) {
			const result = await api.retryRun(deliveryId, runId);
			if (!result.ok) {
				setError(result.error);
				return;
			}
		}
	};
	const reconnect = async () => {
		setError(null);
		const result = await api.reconnectMachine(entry.machineId);
		if (!result.ok) setError(result.error);
	};
	return (
		<section className="recovery-card" aria-label="无法恢复">
			<p>
				「{entry.machineName}」有 {entry.runIds.length} 条任务没能恢复。
			</p>
			<div className="run-recovery">
				{!revoked && (
					<button
						type="button"
						className="button button-small"
						aria-label="立即重试连接"
						title={owns ? "立即重试连接" : "只有这台电脑的主人能重试连接。"}
						disabled={!owns}
						onClick={() => void reconnect()}
					>
						<RefreshIcon />
					</button>
				)}
				<button
					type="button"
					className="button button-small"
					aria-label="重新发起全部"
					title={sentence}
					disabled={revoked || blockedHint !== null || !canRetry}
					onClick={() => void retryAll()}
				>
					<RepeatIcon />
				</button>
			</div>
			<p>{sentence}</p>
			{!revoked && !owns && <p>只有这台电脑的主人能重试连接。</p>}
			{!revoked && blockedHint !== null && <p>{blockedHint}</p>}
			<FormError
				text={error === null ? null : errorText(error)}
				error={error}
			/>
		</section>
	);
};

const joinText = (member: Member) => {
	switch (member.kind) {
		case "human":
			return `${member.displayName} ${member.role === "owner" ? "创建了交付" : "加入了交付"}`;
		case "agent":
			return `${member.displayName} 加入了交付 · ${modelLabel(member.agent.runner, member.agent.model)} · ${runsWhere(member.agent.host)}`;
		default: {
			const _exhaustive: never = member;
			return _exhaustive;
		}
	}
};

const JoinLine = ({ member, at }: { member: Member; at: string }) => (
	<p className="join">
		<span>{joinText(member)}</span>
		<Time at={at} />
	</p>
);

export const Timeline = ({
	delivery,
	state,
	memberById,
	previewId,
	onPreview,
	followSignal,
	onAddAgent,
	blocked,
}: {
	delivery: Delivery;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	previewId: ArtifactId | null;
	onPreview: (artifact: RoomArtifactRecord) => void;
	followSignal: number;
	onAddAgent: () => void;
	blocked: BlockedAgents;
}) => {
	const [owned, setOwned] = useState<ReadonlySet<MachineId>>(new Set());
	const recoveries = state.items.filter(
		(item) => item.kind === "recovery",
	).length;
	useEffect(() => {
		let stop = false;
		const generation = recoveries;
		void api.machines().then((result) => {
			if (stop || !result.ok || generation !== recoveries) return;
			setOwned(new Set(result.value.machines.map((machine) => machine.id)));
		});
		return () => {
			stop = true;
		};
	}, [recoveries]);
	const scroller = useRef<HTMLDivElement>(null);
	const stuck = useRef(true);
	const seenItems = useRef(0);
	const settled = useRef(false);
	const lastRenderedSeq = useRef(0);
	const [unseen, setUnseen] = useState(false);

	const jumpToBottom = () => {
		stuck.current = true;
		setUnseen(false);
		scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
	};

	useLayoutEffect(() => {
		const l0 = perfNow();
		const element = scroller.current;
		if (element !== null) {
			const grew = state.items.length > seenItems.current;
			seenItems.current = state.items.length;
			if (stuck.current) element.scrollTop = element.scrollHeight;
			else if (grew) setUnseen(true);
			recordPhase("timelineLayout", l0);
		}
		if (!settled.current && state.lastSeq > lastRenderedSeq.current) {
			lastRenderedSeq.current = state.lastSeq;
			mark("pupa:room-rendered");
			measure(
				"pupa:room-open-to-rendered",
				"pupa:room-open",
				"pupa:room-rendered",
			);
			measure("pupa:boot-to-rendered", "pupa:boot", "pupa:room-rendered");
		}
	});

	useEffect(() => {
		if (settled.current || state.lastSeq === 0) return;
		const timer = setTimeout(() => {
			settled.current = true;
		}, 250);
		return () => clearTimeout(timer);
	}, [state.lastSeq]);

	useEffect(() => {
		const element = scroller.current;
		if (element === null) return;
		const observer = new ResizeObserver(() => {
			if (stuck.current) element.scrollTop = element.scrollHeight;
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (followSignal === 0) return;
		stuck.current = true;
		setUnseen(false);
		scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
	}, [followSignal]);

	const clockKey = runClockKey(state.runs);
	const handleKey = memberHandleKey(state.members);
	// clockKey omits step text, so a progress event reuses this index.
	// biome-ignore lint/correctness/useExhaustiveDependencies: clockKey and handleKey stand in for state.runs and memberById
	const watchesByAsker = useMemo(
		() =>
			watchLinesByAsker(
				state.runs,
				(id) => memberById.get(id)?.handle ?? "unknown",
			),
		[clockKey, handleKey],
	);

	const onScroll = () => {
		const element = scroller.current;
		if (element === null) return;
		stuck.current =
			element.scrollHeight - element.scrollTop - element.clientHeight <
			bottomSlackPx;
		if (stuck.current) setUnseen(false);
	};

	const loaded = state.lastSeq > 0;
	const hasAgent = state.members.some((member) => member.kind === "agent");

	return (
		<div className="timeline-frame">
			<div
				ref={scroller}
				className="timeline"
				onScroll={onScroll}
				role="log"
				aria-label="交付动态"
			>
				<div className="column timeline-column">
					{delivery.brief !== "" && (
						<section className="brief" aria-label="交付说明">
							<h2 className="brief-label">交付说明</h2>
							<MessageBody body={delivery.brief} mentioned={[]} typed />
						</section>
					)}
					{feedEntries(state.items, state.runs).map((entry) => {
						switch (entry.kind) {
							case "joined": {
								const member = memberById.get(entry.memberId);
								return member === undefined ? null : (
									<JoinLine key={entry.seq} member={member} at={entry.at} />
								);
							}
							case "message":
								return (
									<MessageRow
										key={entry.seq}
										item={entry}
										memberById={memberById}
										continued={entry.continued}
										deliveryId={delivery.id}
									/>
								);
							case "group":
								return (
									<RunGroup
										key={entry.messageId}
										deliveryId={delivery.id}
										runs={entry.runs}
										memberById={memberById}
										watchesByAsker={watchesByAsker}
										ownsMachine={(machineId) => owned.has(machineId)}
										blocked={blocked}
									/>
								);
							case "acceptance": {
								const artifact = state.artifacts.get(entry.artifactId);
								if (!artifact) return null;
								const previous =
									entry.previousId && state.artifacts.get(entry.previousId);
								const who =
									memberById.get(entry.acceptedBy)?.displayName ?? "未知成员";
								return (
									<p className="join" key={entry.seq}>
										<span>
											<bdi>{who}</bdi>{" "}
											{previous && previous.id !== artifact.id
												? `将《${artifact.name}》的终稿从 v${previous.version} 改为 v${artifact.version}`
												: `采纳了《${artifact.name}》v${artifact.version}`}
										</span>
										<Time at={entry.at} />
									</p>
								);
							}
							case "artifact": {
								const artifact = state.artifacts.get(entry.artifactId);
								return artifact === undefined ? null : (
									<ArtifactTimelineCard
										key={entry.seq}
										deliveryId={delivery.id}
										artifact={artifact}
										selected={previewId === artifact.id}
										at={entry.at}
										memberById={memberById}
										accepted={state.acceptedArtifacts.get(artifact.lineageKey)}
										onPreview={onPreview}
									/>
								);
							}
							case "recovery": {
								const hint = state.members.flatMap((member) => {
									if (
										member.kind !== "agent" ||
										member.agent.host.kind !== "machine" ||
										member.agent.host.machineId !== entry.machineId
									) {
										return [];
									}
									const block = blocked.get(member.id);
									return block === undefined ? [] : [block.hint];
								})[0];
								return (
									<RecoveryCard
										key={entry.seq}
										deliveryId={delivery.id}
										entry={entry}
										owns={owned.has(entry.machineId)}
										blockedHint={hint ?? null}
										canRetry={entry.runIds.some((runId) => {
											const run = state.runs.get(runId);
											return (
												run !== undefined &&
												!followedUp([...state.runs.values()], run)
											);
										})}
									/>
								);
							}
							default: {
								const _exhaustive: never = entry;
								return _exhaustive;
							}
						}
					})}
					{loaded &&
						!hasAgent &&
						state.artifacts.size === 0 &&
						!state.items.some((item) => item.kind === "message") && (
							<section className="callout">
								<span className="empty-glyph" aria-hidden="true">
									<BotIcon />
								</span>
								<h2 className="callout-title">还没有 Agent</h2>
								<p>添加 Agent 后，输入 @ 选择要交办的成员。</p>
								<button
									type="button"
									className="button button-primary"
									onClick={onAddAgent}
								>
									<PlusIcon />
									添加 Agent
								</button>
							</section>
						)}
				</div>
			</div>
			{unseen && (
				<button type="button" className="new-pill" onClick={jumpToBottom}>
					<ArrowDownIcon />
					新消息
				</button>
			)}
		</div>
	);
};
