import type { RunId } from "@pupa/contract/ids.ts";
import type { RoomState } from "@pupa/contract/room.ts";
import {
	type KeyboardEvent,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { mark, measure, perfNow, recordPhase } from "../../perf.ts";
import { feedEntries } from "../runs/index.ts";
import {
	overscan,
	type TimelineView,
	timelineWindow,
} from "./timeline-window.ts";

type Jump =
	| { kind: "message" | "activity"; key: string }
	| { kind: "result"; key: string; runId: RunId };

const bottomSlackPx = 32;

/** Follows the newest row, keeps the reader's place in history, and says what arrived out of view. */
export function useTimelineScroll(state: RoomState) {
	const scroller = useRef<HTMLDivElement>(null);
	const feed = useRef<HTMLDivElement>(null);
	const anchor = useRef<{ key: string; top: number } | null>(null);
	const [idleHeight, setIdleHeight] = useState<number | null>(null);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		function sleep() {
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
			) {
				return;
			}
			setIdleHeight(list.getBoundingClientRect().height);
		}
		function sync() {
			clearTimeout(timer);
			if (document.hidden) {
				timer = setTimeout(sleep, 60_000);
			} else {
				setIdleHeight(null);
			}
		}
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
	const [jump, setJump] = useState<Jump | null>(null);
	const { rows, after } = timelineWindow(
		entries,
		jump ? { ...view, focused: jump.key } : view,
	);

	const stuck = useRef(true);
	const followedTop = useRef(0);
	const previous = useRef(state);
	const settled = useRef(false);
	const lastRenderedSeq = useRef(0);
	const [activity, setActivity] = useState<Jump | null>(null);
	const [results, setResults] = useState<Jump[]>([]);
	// An agent reply can arrive one frame before it is folded into its run.
	const unseen =
		results[0] ??
		(activity &&
		entries.some(
			(entry) => entry.kind !== "group" && String(entry.seq) === activity.key,
		)
			? activity
			: null);
	function resultVisible(id: RunId) {
		const bounds = feed.current
			?.querySelector(`[data-result="${CSS.escape(id)}"]`)
			?.getBoundingClientRect();
		const viewport = scroller.current?.getBoundingClientRect();
		return (
			bounds &&
			viewport &&
			bounds.bottom > viewport.top &&
			bounds.top < viewport.bottom
		);
	}

	function syncWindow(scrolling: boolean) {
		const element = scroller.current;
		const list = feed.current;
		if (element === null || list === null || idleHeight !== null) return;
		const height = element.clientHeight;
		if (scrolling) {
			// Paged rows can grow before the browser dispatches our own scroll event.
			if (stuck.current && element.scrollTop === followedTop.current) return;
			stuck.current =
				element.scrollHeight - element.scrollTop - height < bottomSlackPx;
			if (stuck.current) setActivity(null);
			if (results.length) {
				const remaining = results.filter(
					(target) => target.kind !== "result" || !resultVisible(target.runId),
				);
				if (remaining.length !== results.length) setResults(remaining);
			}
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
		if (
			moved ||
			measured ||
			view.height !== height ||
			view.focused !== focused
		) {
			setView({ top, height, focused, heights: measured ?? view.heights });
		}
	}

	function jumpToBottom() {
		stuck.current = true;
		setActivity(null);
		syncWindow(false);
	}

	useLayoutEffect(() => {
		const l0 = perfNow();
		const element = scroller.current;
		if (element !== null) {
			const prior = previous.current;
			previous.current = state;
			if (jump) {
				const row = feed.current?.querySelector<HTMLElement>(
					`[data-row="${CSS.escape(jump.key)}"]`,
				);
				const result =
					jump.kind === "result"
						? row?.querySelector<HTMLElement>(
								`[data-result="${CSS.escape(jump.runId)}"]`,
							)
						: null;
				const target = result ?? row ?? element;
				target.focus({ preventScroll: true });
				element.scrollTop +=
					target.getBoundingClientRect().top -
					element.getBoundingClientRect().top;
				stuck.current = false;
				setJump(null);
				syncWindow(true);
			} else {
				syncWindow(false);
			}
			if (prior.lastSeq > 0 && state.lastSeq > prior.lastSeq) {
				if (!stuck.current && state.items.length > prior.items.length) {
					const item = entries.findLast(
						(entry) => entry.kind !== "group" && entry.seq > prior.lastSeq,
					);
					if (item) {
						setActivity({
							kind: item.kind === "message" ? "message" : "activity",
							key: String(item.seq),
						});
					}
				}
				if (prior.runs !== state.runs) {
					for (const run of state.runs.values()) {
						if (
							run.status.kind !== "finished" ||
							prior.runs.get(run.id)?.status.kind === "finished" ||
							run.status.outcome.kind === "cancelled"
						) {
							continue;
						}
						const key = run.triggerMessageId;
						if (!resultVisible(run.id)) {
							setResults((pending) => [
								...pending,
								{ kind: "result", key, runId: run.id },
							]);
						}
					}
				}
			}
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

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		// Native animated jumps target stale heights as virtual rows mount.
		if (
			event.target !== event.currentTarget ||
			event.shiftKey ||
			event.altKey ||
			event.metaKey ||
			event.ctrlKey
		) {
			return;
		}
		if (event.key === "End") {
			jumpToBottom();
		} else if (event.key === "Home") {
			event.currentTarget.scrollTop = 0;
			syncWindow(true);
		} else {
			return;
		}
		event.preventDefault();
	}

	function showUnseen() {
		if (unseen === null) return;
		setJump(unseen);
		if (unseen.kind === "result") {
			setResults(results.slice(1));
		} else {
			setActivity(null);
		}
	}

	return {
		scroller,
		feed,
		entries,
		rows,
		heights: view.heights,
		after: idleHeight ?? after,
		unseen: unseen?.kind ?? null,
		showUnseen,
		onScroll: () => syncWindow(true),
		onKeyDown,
	};
}
