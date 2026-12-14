import type { Message } from "@pupa/contract/events.ts";
import type { DeliveryId } from "@pupa/contract/ids.ts";
import { messagePageSize } from "@pupa/contract/web-api.ts";
import {
	createContext,
	useCallback,
	useContext,
	useState,
	useSyncExternalStore,
} from "react";
import { api } from "../../api.ts";

type Page<T> = {
	listeners: Set<() => void>;
	controller: AbortController;
	items?: ReadonlyMap<number, T>;
};

const pageStart = (seq: number) =>
	Math.floor((seq - 1) / messagePageSize) * messagePageSize;

// Share each page only while it has rows in the timeline window.
const pagesOf = <T extends { seq: number }>(
	fetchPage: (after: number, signal: AbortSignal) => Promise<T[]>,
) => {
	const pages = new Map<number, Page<T>>();
	const load = async (after: number, page: Page<T>) => {
		page.items = undefined;
		const rows = await fetchPage(after, page.controller.signal);
		if (page.controller.signal.aborted) return;
		page.items = new Map(rows.map((row) => [row.seq, row]));
		for (const listener of page.listeners) listener();
	};
	return {
		subscribe(seq: number, listener: () => void) {
			const after = pageStart(seq);
			let page = pages.get(after);
			if (!page) {
				page = { listeners: new Set(), controller: new AbortController() };
				pages.set(after, page);
				void load(after, page);
			}
			page.listeners.add(listener);
			return () => {
				page.listeners.delete(listener);
				if (page.listeners.size === 0) {
					page.controller.abort();
					pages.delete(after);
				}
			};
		},
		read(seq: number) {
			const items = pages.get(pageStart(seq))?.items;
			return items === undefined ? undefined : (items.get(seq) ?? null);
		},
		retry(seq: number) {
			const after = pageStart(seq);
			const page = pages.get(after);
			if (!page?.items) return;
			void load(after, page);
			for (const listener of page.listeners) listener();
		},
	};
};

export const historyPages = (id: DeliveryId) => ({
	messages: pagesOf(async (after, signal) => {
		const result = await api.messagePage(id, after, signal);
		return result.ok ? result.value.messages : [];
	}),
	steps: pagesOf(async (after, signal) => {
		const result = await api.stepPage(id, after, signal);
		return result.ok ? result.value.steps : [];
	}),
});

export const HistoryPages = createContext<ReturnType<
	typeof historyPages
> | null>(null);

const usePage = <T extends { seq: number }>(
	pages: ReturnType<typeof pagesOf<T>> | undefined,
	seq?: number,
) => {
	const subscribe = useCallback(
		(listener: () => void) =>
			seq === undefined || !pages ? () => {} : pages.subscribe(seq, listener),
		[seq, pages],
	);
	const value = useSyncExternalStore(subscribe, () =>
		seq === undefined ? undefined : pages?.read(seq),
	);
	return {
		value,
		retry: () => {
			if (seq !== undefined) pages?.retry(seq);
		},
	};
};

export const useMessage = (message: Message & { pageSeq?: number }) => {
	// Do not replace an open message with a placeholder as the live tail advances.
	const [initial] = useState(message);
	const { value, retry } = usePage(
		useContext(HistoryPages)?.messages,
		initial.pageSeq,
	);
	if (initial.pageSeq === undefined) return { value: initial };
	if (value === undefined) return { value };
	if (
		value?.message.id !== initial.id ||
		value.message.authorId !== initial.authorId
	)
		return { value: null, retry };
	return { value: value.message };
};

export const useStepPage = (seq: number) =>
	usePage(useContext(HistoryPages)?.steps, seq);
