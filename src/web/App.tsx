import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { Delivery } from "../shared/api.ts";
import type { DeliveryId } from "../shared/ids.ts";
import { api, errorText } from "./api.ts";
import { BrandMark } from "./BrandMark.tsx";
import { MenuIcon, PlusIcon } from "./icons.tsx";
import { NewDeliveryDialog } from "./NewDeliveryDialog.tsx";
import { RoomView } from "./RoomView.tsx";
import { deliveryHref, parseRoute, type Route } from "./route.ts";
import { type DeliveryList, Sidebar } from "./Sidebar.tsx";

type MainView =
	| { kind: "loading" }
	| { kind: "failed"; message: string }
	| { kind: "welcome" }
	| { kind: "pick" }
	| { kind: "missing" }
	| { kind: "room"; delivery: Delivery };

const mainView = (route: Route, list: DeliveryList): MainView => {
	switch (list.kind) {
		case "loading":
			return { kind: "loading" };
		case "failed":
			return { kind: "failed", message: list.message };
		case "ready":
			break;
		default: {
			const _exhaustive: never = list;
			return _exhaustive;
		}
	}
	switch (route.kind) {
		case "home":
			return list.deliveries.length === 0
				? { kind: "welcome" }
				: { kind: "pick" };
		case "unknown-delivery":
			return { kind: "missing" };
		case "delivery": {
			const delivery = list.deliveries.find(({ id }) => id === route.id);
			return delivery === undefined
				? { kind: "missing" }
				: { kind: "room", delivery };
		}
		default: {
			const _exhaustive: never = route;
			return _exhaustive;
		}
	}
};

const newestFirst = (deliveries: readonly Delivery[]) =>
	[...deliveries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

const useDeliveries = () => {
	const [list, setList] = useState<DeliveryList>({ kind: "loading" });
	const reload = useCallback(async () => {
		const result = await api.listDeliveries();
		setList(
			result.ok
				? { kind: "ready", deliveries: newestFirst(result.value.deliveries) }
				: { kind: "failed", message: errorText(result.error) },
		);
	}, []);
	useEffect(() => {
		void reload();
	}, [reload]);
	return { list, reload };
};

const useRoute = () => {
	const [route, setRoute] = useState(() =>
		parseRoute(window.location.pathname),
	);
	useEffect(() => {
		const sync = () => setRoute(parseRoute(window.location.pathname));
		window.addEventListener("popstate", sync);
		return () => window.removeEventListener("popstate", sync);
	}, []);
	const openDelivery = useCallback((id: DeliveryId) => {
		window.history.pushState(null, "", deliveryHref(id));
		setRoute({ kind: "delivery", id });
	}, []);
	const goHome = useCallback(() => {
		window.history.pushState(null, "", "/");
		setRoute({ kind: "home" });
	}, []);
	return { route, openDelivery, goHome };
};

const Notice = ({
	title,
	children,
	onOpenNav,
	mark = false,
}: {
	title: string;
	children: ReactNode;
	onOpenNav: () => void;
	mark?: boolean;
}) => (
	<div className="notice-view">
		<header className="notice-header">
			<button
				type="button"
				className="icon-button nav-toggle"
				aria-label="打开交付列表"
				onClick={onOpenNav}
			>
				<MenuIcon />
			</button>
		</header>
		<section className="notice">
			{mark && <BrandMark className="notice-mark" label="Pupa" />}
			<h1 className="notice-title">{title}</h1>
			{children}
		</section>
	</div>
);

export const App = () => {
	const { route, openDelivery, goHome } = useRoute();
	const { list, reload } = useDeliveries();
	const [creating, setCreating] = useState(false);
	const [navOpen, setNavOpen] = useState(false);
	const view = mainView(route, list);
	const pageTitle =
		view.kind === "room" ? `${view.delivery.title} · Pupa` : "Pupa";

	useEffect(() => {
		document.title = pageTitle;
	}, [pageTitle]);

	const openNav = () => setNavOpen(true);
	const startCreating = () => {
		setNavOpen(false);
		setCreating(true);
	};
	const newButton = (
		<button
			type="button"
			className="button button-primary"
			onClick={startCreating}
		>
			<PlusIcon />
			新建交付
		</button>
	);

	const main = (() => {
		switch (view.kind) {
			case "loading":
				return null;
			case "failed":
				return (
					<Notice title="载入交付失败" onOpenNav={openNav}>
						<p>{view.message}</p>
						<button
							type="button"
							className="button"
							onClick={() => void reload()}
						>
							重试
						</button>
					</Notice>
				);
			case "welcome":
				return (
					<Notice title="还没有交付" onOpenNav={openNav} mark>
						<p>
							交付是你和 Agent 一起推进一件事的地方。写下要交付什么，添加一个
							Agent，再用 @
							把工作交给它。它的进展和结果都会出现在同一条消息流里。
						</p>
						{newButton}
					</Notice>
				);
			case "pick":
				return (
					<Notice title="选择一个交付" onOpenNav={openNav}>
						<p>从交付列表里选一个继续，或者新建一个。</p>
						{newButton}
					</Notice>
				);
			case "missing":
				return (
					<Notice title="找不到这个交付" onOpenNav={openNav}>
						<p>链接里的交付不存在。它可能来自另一份数据目录。</p>
						<button type="button" className="button" onClick={goHome}>
							回到首页
						</button>
					</Notice>
				);
			case "room":
				return (
					<RoomView
						key={view.delivery.id}
						delivery={view.delivery}
						onOpenNav={openNav}
					/>
				);
			default: {
				const _exhaustive: never = view;
				return _exhaustive;
			}
		}
	})();

	return (
		<div className="app" data-nav={navOpen ? "open" : "closed"}>
			<Sidebar
				list={list}
				selectedId={view.kind === "room" ? view.delivery.id : null}
				onNew={startCreating}
				onSelect={(id) => {
					setNavOpen(false);
					openDelivery(id);
				}}
			/>
			<button
				type="button"
				className="scrim"
				aria-label="关闭交付列表"
				tabIndex={-1}
				onClick={() => setNavOpen(false)}
			/>
			<main className="main">{main}</main>
			{creating && (
				<NewDeliveryDialog
					onClose={() => setCreating(false)}
					onCreated={async (delivery) => {
						await reload();
						setCreating(false);
						openDelivery(delivery.id);
					}}
				/>
			)}
		</div>
	);
};
