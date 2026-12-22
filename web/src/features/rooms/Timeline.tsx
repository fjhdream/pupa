import type { Member } from "@pupa/contract/events.ts";
import type {
	ArtifactId,
	DeliveryId,
	EditionId,
	MachineId,
	MemberId,
} from "@pupa/contract/ids.ts";
import { imagesOf, type MessageImage } from "@pupa/contract/images.ts";
import { awaitsOwner } from "@pupa/contract/owner-commands.ts";
import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import {
	type CSSProperties,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { machineHostOf } from "../../agent-hosts.ts";
import type { BlockedAgents } from "../../agent-readiness.ts";
import { api, type ClientError, errorText } from "../../api.ts";
import { t } from "../../i18n.ts";
import { ArrowDownIcon } from "../../icons.tsx";
import {
	failureSentence,
	hostLabel,
	inSandbox,
	modelLabel,
	retryWarning,
	runsWhere,
} from "../../labels.ts";
import { mark, measure, perfNow, recordPhase } from "../../perf.ts";
import { Time } from "../../Time.tsx";
import { FormError } from "../accounts/index.ts";
import { CheckProposalRow } from "../checks/index.tsx";
import { ArtifactTimelineCard } from "../deliverables/index.ts";
import { MessageBody } from "./MessageBody.tsx";
import { MessageRow } from "./MessageRow.tsx";
import { useMessage } from "./message-pages.ts";
import { asksByRun } from "./owner-asks.ts";
import { RunGroup } from "./RunCard.tsx";
import {
	type FeedEntry,
	feedEntries,
	headline,
	type MessageItem,
	memberHandleKey,
	runClockKey,
	runState,
	watchLinesByAsker,
} from "./run-group.ts";
import {
	overscan,
	type TimelineView,
	timelineWindow,
} from "./timeline-window.ts";

const bottomSlackPx = 32;

function RecoveryRequest({
	source,
	agent,
}: {
	source: MessageItem;
	agent: string;
}) {
	const { value, retry } = useMessage(source.message);
	if (value === undefined) {
		return (
			<p role="status">{t("正在加载原请求…", "Loading original request…")}</p>
		);
	}
	if (value === null) {
		return (
			<button type="button" className="link-button" onClick={retry}>
				{t("原请求加载失败，重试", "Retry loading original request")}
			</button>
		);
	}
	const files = imagesOf(value)
		.map((file) => file.name)
		.join(t("、", ", "));
	return (
		<details>
			<summary>
				{value.body.trim().split(/\r?\n/, 1)[0] ||
					files ||
					t("查看原请求", "View original request")}
			</summary>
			<p>{agent}</p>
			{value.body && <p>{value.body}</p>}
			{files && <p>{files}</p>}
		</details>
	);
}

const RecoveryCard = ({
	deliveryId,
	entry,
	owns,
	blocked,
	memberById,
}: {
	deliveryId: DeliveryId;
	entry: Extract<FeedEntry, { kind: "recovery" }>;
	owns: boolean;
	blocked: BlockedAgents;
	memberById: ReadonlyMap<MemberId, Member>;
}) => {
	const [error, setError] = useState<ClientError | null>(null);
	const [retrying, setRetrying] = useState(false);
	const revoked = entry.cause === "revoked";
	const host = machineHostOf(memberById, entry.machineId);
	const sandbox = inSandbox(host);
	const machineName =
		host !== undefined && sandbox ? hostLabel(host) : entry.machineName;
	const pending = entry.requests.filter((request) => !request.followUp);
	const unavailable = pending.find(({ run }) => blocked.has(run.agentId));
	const blockedHint = unavailable && blocked.get(unavailable.run.agentId)?.hint;
	const sentence = revoked
		? failureSentence({ reason: "machine-revoked", machineName }, host)
		: retryWarning();
	const retryAll = async () => {
		if (retrying || revoked || blockedHint) return;
		setRetrying(true);
		setError(null);
		for (const { run } of pending) {
			const result = await api.retryRun(deliveryId, run.id);
			if (!result.ok) {
				setError(result.error);
				break;
			}
		}
		setRetrying(false);
	};
	const reconnect = async () => {
		setError(null);
		const result = await api.reconnectMachine(entry.machineId);
		if (!result.ok) setError(result.error);
	};
	return (
		<section
			className="recovery-card"
			aria-label={t("无法恢复", "Recovery failed")}
		>
			<p>
				{t(
					`「${machineName}」有 ${entry.runIds.length} 条任务没能恢复。`,
					`Could not recover ${entry.runIds.length} ${entry.runIds.length === 1 ? "task" : "tasks"} on “${machineName}”.`,
				)}
			</p>
			{entry.requests.map(({ run, source, followUp }) => (
				<div key={run.id}>
					{source && (
						<RecoveryRequest
							source={source}
							agent={memberById.get(run.agentId)?.displayName ?? "Agent"}
						/>
					)}
					{followUp && (
						<p className="recovery-result">
							{t("已重新发起 ·", "Retried ·")}{" "}
							{headline(runState(followUp.status), host)}
						</p>
					)}
				</div>
			))}
			{pending.length > 0 && (
				<>
					{!revoked && (
						<div className="run-recovery">
							{!sandbox && (
								<button
									type="button"
									className="button button-small"
									title={
										owns
											? undefined
											: t(
													"只有这台电脑的主人能重试连接。",
													"Only the machine owner can reconnect.",
												)
									}
									disabled={!owns}
									onClick={() => void reconnect()}
								>
									{t("重连机器", "Reconnect machine")}
								</button>
							)}
							<button
								type="button"
								className="button button-small"
								title={sentence}
								disabled={retrying || blockedHint !== undefined}
								onClick={() => void retryAll()}
							>
								{t(
									`重新发起本组（${pending.length} 条）`,
									`Retry group (${pending.length} ${pending.length === 1 ? "task" : "tasks"})`,
								)}
							</button>
						</div>
					)}
					<p>{sentence}</p>
					{!revoked && !owns && !sandbox && (
						<p>
							{t(
								"只有这台电脑的主人能重试连接。",
								"Only the machine owner can reconnect.",
							)}
						</p>
					)}
					{!revoked && blockedHint && <p>{blockedHint}</p>}
				</>
			)}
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
			return `${member.displayName} ${member.role === "owner" ? t("创建了交付", "created the delivery") : t("加入了交付", "joined the delivery")}`;
		case "agent":
			return `${member.displayName} ${t("加入了交付", "joined the delivery")} · ${modelLabel(member.agent.runner, member.agent.model)} · ${runsWhere(member.agent.host)}`;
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
	selfId,
	previewId,
	selectedEditionId,
	onPreview,
	onOpenEdition,
	followSignal,
	blocked,
	onCiteAttachment,
}: {
	delivery: Delivery;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	selfId: MemberId | undefined;
	previewId: ArtifactId | null;
	selectedEditionId?: EditionId | null;
	onPreview: (artifact: RoomArtifactRecord) => void;
	onOpenEdition?: (editionId: EditionId) => void;
	followSignal: number;
	blocked: BlockedAgents;
	onCiteAttachment?: (image: MessageImage) => void;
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
	const feed = useRef<HTMLDivElement>(null);
	const anchor = useRef<{ key: string; top: number } | null>(null);
	const [idleHeight, setIdleHeight] = useState<number | null>(null);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const sleep = () => {
			const list = feed.current;
			const selection = document.getSelection();
			// Keep controls with user state and the current text selection mounted.
			if (
				!list ||
				!document.hidden ||
				list.contains(document.activeElement) ||
				(selection &&
					!selection.isCollapsed &&
					selection.containsNode(list, true)) ||
				list.querySelector(
					'[role="dialog"], [role="alert"], [data-override], .run-agent[data-expanded="true"], .run-agent [aria-disabled="true"], .ask [aria-expanded="true"]',
				)
			)
				return;
			setIdleHeight(list.getBoundingClientRect().height);
		};
		const sync = () => {
			clearTimeout(timer);
			if (document.hidden) timer = setTimeout(sleep, 60_000);
			else setIdleHeight(null);
		};
		sync();
		document.addEventListener("visibilitychange", sync);
		return () => {
			document.removeEventListener("visibilitychange", sync);
			clearTimeout(timer);
		};
	}, []);
	const [view, setView] = useState<TimelineView>({
		top: null,
		height: 800,
		heights: new Map(),
		focused: null,
	});
	const entries = useMemo(
		() => (idleHeight === null ? feedEntries(state.items, state.runs) : []),
		[state.items, state.runs, idleHeight],
	);
	const { rows, after } = timelineWindow(entries, view);

	const stuck = useRef(true);
	const followedTop = useRef(0);
	const seenItems = useRef(0);
	const settled = useRef(false);
	const lastRenderedSeq = useRef(0);
	const [unseen, setUnseen] = useState(false);

	const syncWindow = (scrolling: boolean) => {
		const element = scroller.current;
		const list = feed.current;
		if (element === null || list === null || idleHeight !== null) return;
		const height = element.clientHeight;
		if (scrolling) {
			// Paged rows can grow before the browser dispatches our own scroll event.
			if (stuck.current && element.scrollTop === followedTop.current) return;
			stuck.current =
				element.scrollHeight - element.scrollTop - height < bottomSlackPx;
			if (stuck.current) setUnseen(false);
		} else if (stuck.current) {
			element.scrollTop = element.scrollHeight;
			followedTop.current = element.scrollTop;
		} else if (anchor.current !== null) {
			// Keep the first visible row still when estimates above it become real heights.
			const { key, top } = anchor.current;
			const row = list.querySelector(`[data-row="${CSS.escape(key)}"]`);
			if (row) {
				const delta =
					row.getBoundingClientRect().top -
					element.getBoundingClientRect().top -
					top;
				if (Math.abs(delta) >= 0.5) element.scrollTop += delta;
			}
		}

		const start = element.getBoundingClientRect().top;
		const top = stuck.current ? null : start - list.getBoundingClientRect().top;
		anchor.current = null;
		let measured: Map<string, number> | undefined;
		for (const row of list.children) {
			const key = row.getAttribute("data-row");
			if (key === null) continue;
			const rect = row.getBoundingClientRect();
			if (
				top !== null &&
				top >= 0 &&
				anchor.current === null &&
				rect.top < start + height &&
				rect.bottom > start
			) {
				anchor.current = { key, top: rect.top - start };
			}
			if (scrolling) continue;
			if (view.heights.get(key) !== rect.height) {
				measured ??= new Map(view.heights);
				measured.set(key, rect.height);
			}
		}
		const focused =
			document.activeElement?.closest("[data-row]")?.getAttribute("data-row") ??
			null;
		const moved =
			top === null
				? view.top !== null
				: view.top === null || Math.abs(view.top - top) >= overscan / 2;
		if (moved || measured || view.height !== height || view.focused !== focused)
			setView({ top, height, focused, heights: measured ?? view.heights });
	};

	const jumpToBottom = () => {
		stuck.current = true;
		setUnseen(false);
		syncWindow(false);
	};

	useLayoutEffect(() => {
		const l0 = perfNow();
		const element = scroller.current;
		if (element !== null) {
			const grew = state.items.length > seenItems.current;
			seenItems.current = state.items.length;
			if (!stuck.current && grew) setUnseen(true);
			syncWindow(false);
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

	const onResize = useEffectEvent(() => syncWindow(false));
	useEffect(() => {
		const element = scroller.current;
		const list = feed.current;
		if (element === null || list === null) return;
		const observer = new ResizeObserver(onResize);
		observer.observe(element);
		observer.observe(list);
		return () => observer.disconnect();
	}, []);

	const follow = useEffectEvent(jumpToBottom);
	useEffect(() => {
		if (followSignal !== 0) follow();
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

	// biome-ignore lint/correctness/useExhaustiveDependencies: clockKey stands in for state.runs
	const asks = useMemo(
		() =>
			asksByRun(
				state.commands,
				state.runs,
				(agentId) => blocked.get(agentId)?.state === "offline",
			),
		[state.commands, clockKey, blocked],
	);

	const renderEntry = (entry: FeedEntry) => {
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
					memberById.get(entry.acceptedBy)?.displayName ??
					t("未知成员", "Unknown member");
				return (
					<p className="join">
						<span>
							<bdi>{who}</bdi>{" "}
							{previous && previous.id !== artifact.id
								? t(
										`将《${artifact.name}》的终稿从 v${previous.version} 改为 v${artifact.version}`,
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
						owns={owned.has(entry.machineId)}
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
				const who =
					memberById.get(edition.finalizedBy)?.displayName ??
					t("未知成员", "Unknown member");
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
				const who =
					memberById.get(entry.reopenedBy)?.displayName ??
					t("未知成员", "Unknown member");
				return (
					<p className="join">
						<span>
							<bdi>{who}</bdi>{" "}
							{fromEdition === undefined
								? t("发起了新一轮修订", "started a revision")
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
				const _exhaustive: never = entry;
				return _exhaustive;
			}
		}
	};

	return (
		<div className="timeline-frame">
			{/* Rows leave the timeline and come back. This announces a request once. */}
			<div className="sr-only" aria-live="polite" aria-relevant="additions">
				{[...state.commands.values()].filter(awaitsOwner).map((command) => {
					const agent = memberById.get(command.agentId)?.displayName ?? "Agent";
					const owner =
						memberById.get(command.ownerId)?.displayName ??
						t("未知成员", "Unknown member");
					return (
						<p key={command.id}>
							{command.ownerId === selfId
								? t(
										`${agent} 请你批准一条命令`,
										`${agent} needs your approval for a command`,
									)
								: t(
										`${agent} 请 ${owner} 批准一条命令`,
										`${agent} needs approval from ${owner} for a command`,
									)}
						</p>
					);
				})}
			</div>
			<div
				ref={scroller}
				className="timeline"
				data-last-seq={state.lastSeq}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Keep keyboard scrolling available even when the visible rows have no controls.
				tabIndex={0}
				onScroll={() => syncWindow(true)}
				onKeyDown={(event) => {
					// Native animated jumps target stale heights as virtual rows mount.
					if (
						event.target !== event.currentTarget ||
						event.shiftKey ||
						event.altKey ||
						event.metaKey ||
						event.ctrlKey
					)
						return;
					if (event.key === "End") jumpToBottom();
					else if (event.key === "Home") {
						event.currentTarget.scrollTop = 0;
						syncWindow(true);
					} else return;
					event.preventDefault();
				}}
				role="log"
				aria-label={t("交付动态", "Delivery activity")}
			>
				<div className="column timeline-column">
					{delivery.brief !== "" && (
						<section
							className="brief"
							aria-label={t("交付说明", "Delivery brief")}
						>
							<h2 className="brief-label">{t("交付说明", "Delivery brief")}</h2>
							<MessageBody body={delivery.brief} mentioned={[]} typed />
						</section>
					)}
					<div
						className="timeline-feed"
						ref={feed}
						style={{ paddingBottom: idleHeight ?? after }}
					>
						{rows.map(({ entry, key, before }) => (
							<div
								key={key}
								className="timeline-row"
								data-row={key}
								data-trigger-id={
									entry.kind === "group" ? entry.messageId : undefined
								}
								style={
									{
										marginTop: before,
										"--row-height": `${view.heights.get(key) ?? 72}px`,
									} as CSSProperties
								}
							>
								{renderEntry(entry)}
							</div>
						))}
					</div>
				</div>
			</div>
			{unseen && (
				<button type="button" className="new-pill" onClick={jumpToBottom}>
					<ArrowDownIcon />
					{t("新消息", "New messages")}
				</button>
			)}
		</div>
	);
};
