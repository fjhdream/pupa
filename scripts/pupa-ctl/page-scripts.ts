export type PageState = {
	route: string;
	heading: string | null;
	dialog: string | null;
	menu: string | null;
	banner: string | null;
	runs: string[];
	messages: number;
	composer: string | null;
	alerts: string[];
	dark: boolean;
	viewport: string;
};

export const readPageState = (): PageState => {
	const text = (element: Element | null) =>
		element?.textContent?.trim() || null;
	const dialog = document.querySelector("dialog[open]");
	const labelId = dialog?.getAttribute("aria-labelledby") ?? null;
	const composer = document.querySelector('textarea[aria-label="消息"]');
	const menu = document.querySelector('[role="listbox"]');
	return {
		route: location.pathname,
		heading: text(document.querySelector("h1")),
		dialog:
			dialog === null
				? null
				: (text(labelId === null ? null : document.getElementById(labelId)) ??
					"(unnamed)"),
		menu:
			menu === null
				? null
				: `${menu.getAttribute("aria-label") ?? "listbox"}, ${menu.querySelectorAll('[role="option"]').length} options`,
		banner: text(document.querySelector(".banner")),
		runs: [...document.querySelectorAll(".run")].map(
			(run) => run.getAttribute("data-state") ?? "?",
		),
		messages: document.querySelectorAll('[role="log"] article').length,
		composer: composer instanceof HTMLTextAreaElement ? composer.value : null,
		alerts: [...document.querySelectorAll('[role="alert"], .field-error')]
			.map((alert) => alert.textContent?.trim() ?? "")
			.filter((alert) => alert !== ""),
		dark: matchMedia("(prefers-color-scheme: dark)").matches,
		viewport: `${innerWidth}×${innerHeight}`,
	};
};

export type ComponentNode = {
	name: string;
	key: string | null;
	props: string;
	host: string | null;
	children: ComponentNode[];
};

export type ReactTree =
	| { ok: true; owners: string[]; tree: ComponentNode[]; truncated: boolean }
	| { ok: false; reason: string };

export const readReactTree = ({
	selector,
	depth,
	dom,
}: {
	selector: string;
	depth: number;
	dom: boolean;
}): ReactTree => {
	type Fiber = {
		tag: number;
		type: unknown;
		elementType: unknown;
		key: string | null;
		child: Fiber | null;
		sibling: Fiber | null;
		return: Fiber | null;
		memoizedProps: unknown;
		stateNode: unknown;
	};
	const componentTags = new Set([0, 1, 11, 14, 15]);
	const hostTags = new Set([5, 26, 27]);
	const limit = 400;

	const isFiber = (value: unknown): value is Fiber =>
		typeof value === "object" &&
		value !== null &&
		"tag" in value &&
		"return" in value &&
		"memoizedProps" in value;

	const fiberOf = (node: Element): Fiber | null => {
		const key = Object.keys(node).find(
			(name) =>
				name.startsWith("__reactFiber$") ||
				name.startsWith("__reactContainer$"),
		);
		const value: unknown = key === undefined ? null : Reflect.get(node, key);
		return isFiber(value) ? value : null;
	};

	const nameOf = (type: unknown): string | null => {
		if (typeof type === "function") {
			const display: unknown = Reflect.get(type, "displayName");
			return typeof display === "string" && display !== ""
				? display
				: type.name || "Anonymous";
		}
		if (typeof type === "object" && type !== null) {
			const display: unknown = Reflect.get(type, "displayName");
			if (typeof display === "string" && display !== "") return display;
			return nameOf(Reflect.get(type, "type") ?? Reflect.get(type, "render"));
		}
		return null;
	};

	const componentName = (fiber: Fiber) =>
		nameOf(fiber.elementType) ?? nameOf(fiber.type);

	const tagOf = (node: unknown): string | null => {
		if (!(node instanceof Element)) return null;
		const parts = [node.tagName.toLowerCase()];
		const className = node.getAttribute("class");
		if (className !== null && className !== "") {
			parts.push(`.${className.trim().split(/\s+/).join(".")}`);
		}
		for (const attribute of ["role", "aria-label", "data-state"]) {
			const value = node.getAttribute(attribute);
			if (value !== null) parts.push(`[${attribute}="${value}"]`);
		}
		return parts.join("");
	};

	const firstHost = (fiber: Fiber): string | null => {
		for (let child = fiber.child; child !== null; child = child.child) {
			if (hostTags.has(child.tag)) return tagOf(child.stateNode);
		}
		return null;
	};

	const propsOf = (props: unknown): string => {
		if (typeof props !== "object" || props === null) return "";
		return Object.entries(props)
			.flatMap(([name, value]) => {
				if (name === "children") return [];
				if (typeof value === "string") {
					return [
						`${name}=${JSON.stringify(value.length > 32 ? `${value.slice(0, 31)}…` : value)}`,
					];
				}
				return typeof value === "number" || typeof value === "boolean"
					? [`${name}=${value}`]
					: [];
			})
			.slice(0, 4)
			.join(" ");
	};

	const element = document.querySelector(selector);
	if (element === null) {
		return { ok: false, reason: `Nothing matches ${selector}.` };
	}
	const start = fiberOf(element);
	if (start === null) {
		return { ok: false, reason: `React does not render ${selector}.` };
	}

	let anchor = start;
	while (anchor.return !== null && !componentTags.has(anchor.tag)) {
		anchor = anchor.return;
	}
	const owners: string[] = [];
	for (let owner = anchor.return; owner !== null; owner = owner.return) {
		const name = componentTags.has(owner.tag) ? componentName(owner) : null;
		if (name !== null) owners.push(name);
	}

	let count = 0;
	let truncated = false;
	const visit = (fiber: Fiber, level: number): ComponentNode[] => {
		const name = componentTags.has(fiber.tag) ? componentName(fiber) : null;
		const host = dom && hostTags.has(fiber.tag) ? tagOf(fiber.stateNode) : null;
		const label = name ?? host;
		if (label === null) return childrenOf(fiber, level);
		if (level >= depth || count >= limit) {
			truncated = true;
			return [];
		}
		count += 1;
		return [
			{
				name: label,
				key: fiber.key,
				props: name === null ? "" : propsOf(fiber.memoizedProps),
				host: name === null ? null : firstHost(fiber),
				children: childrenOf(fiber, level + 1),
			},
		];
	};
	const childrenOf = (fiber: Fiber, level: number): ComponentNode[] => {
		const nodes: ComponentNode[] = [];
		for (let child = fiber.child; child !== null; child = child.sibling) {
			nodes.push(...visit(child, level));
		}
		return nodes;
	};

	return { ok: true, owners, tree: visit(anchor, 0), truncated };
};

export const waitForQuietDom = (quietMs: number) =>
	new Promise<void>((resolve) => {
		const done = () => {
			observer.disconnect();
			resolve();
		};
		let timer = setTimeout(done, quietMs);
		const observer = new MutationObserver(() => {
			clearTimeout(timer);
			timer = setTimeout(done, quietMs);
		});
		observer.observe(document.body, {
			subtree: true,
			childList: true,
			attributes: true,
			characterData: true,
		});
	});

export type Vitals = {
	responseStartMs: number | null;
	domContentLoadedMs: number | null;
	loadMs: number | null;
	firstContentfulPaintMs: number | null;
	largestContentfulPaintMs: number | null;
	layoutShift: number;
	longTasks: number;
	longTaskMs: number;
	domNodes: number;
	timelineItems: number;
};

export const readVitals = () =>
	new Promise<Vitals>((resolve) => {
		const [navigation] = performance.getEntriesByType("navigation");
		const paint = performance
			.getEntriesByType("paint")
			.find((entry) => entry.name === "first-contentful-paint");
		let largest: number | null = null;
		let shift = 0;
		let longTasks = 0;
		let longTaskMs = 0;
		const watch = (type: string, read: (entry: PerformanceEntry) => void) => {
			try {
				const observer = new PerformanceObserver((list) => {
					for (const entry of list.getEntries()) read(entry);
				});
				observer.observe({ type, buffered: true });
				return observer;
			} catch {
				return null;
			}
		};
		const observers = [
			watch("largest-contentful-paint", (entry) => {
				largest = entry.startTime;
			}),
			watch("layout-shift", (entry) => {
				const value: unknown = Reflect.get(entry, "value");
				if (
					typeof value === "number" &&
					Reflect.get(entry, "hadRecentInput") !== true
				) {
					shift += value;
				}
			}),
			watch("longtask", (entry) => {
				longTasks += 1;
				longTaskMs += entry.duration;
			}),
		];
		setTimeout(() => {
			for (const observer of observers) observer?.disconnect();
			const timing =
				navigation instanceof PerformanceNavigationTiming ? navigation : null;
			resolve({
				responseStartMs: timing?.responseStart ?? null,
				domContentLoadedMs: timing?.domContentLoadedEventEnd ?? null,
				loadMs: timing?.loadEventEnd ?? null,
				firstContentfulPaintMs: paint?.startTime ?? null,
				largestContentfulPaintMs: largest,
				layoutShift: shift,
				longTasks,
				longTaskMs,
				domNodes: document.getElementsByTagName("*").length,
				timelineItems: document.querySelectorAll(
					'[role="log"] article, [role="log"] .run',
				).length,
			});
		}, 100);
	});

export type ScrollResult =
	| { ok: true; top: number; bottom: number }
	| { ok: false; reason: string };

export const scrollPage = ({
	where,
	by,
}: {
	where: string;
	by: number;
}): ScrollResult => {
	const scroller =
		document.querySelector(".timeline") ?? document.scrollingElement;
	if (scroller === null) return { ok: false, reason: "Nothing scrolls here." };
	const moves: Record<string, () => void> = {
		top: () => scroller.scrollTo({ top: 0 }),
		bottom: () => scroller.scrollTo({ top: scroller.scrollHeight }),
		up: () => scroller.scrollBy({ top: -by }),
		down: () => scroller.scrollBy({ top: by }),
	};
	const move = moves[where];
	if (move !== undefined) {
		move();
	} else {
		const target = document.querySelector(where);
		if (target === null) {
			return { ok: false, reason: `Nothing matches ${where}.` };
		}
		target.scrollIntoView({ block: "center" });
	}
	return {
		ok: true,
		top: Math.round(scroller.scrollTop),
		bottom: Math.round(
			scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
		),
	};
};
