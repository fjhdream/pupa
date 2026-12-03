import type { Delivery, User } from "@pupa/contract/web-api.ts";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useDocumentTitle } from "./AuthScreens.tsx";
import { api, type ClientError, errorText } from "./api.ts";
import { BrandMark } from "./BrandMark.tsx";
import { MenuIcon, PlusIcon } from "./icons.tsx";
import { MachinesDialog } from "./MachinesDialog.tsx";
import { useOffers } from "./mode.ts";
import { NewDeliveryDialog } from "./NewDeliveryDialog.tsx";
import { PasswordDialog } from "./PasswordDialog.tsx";
import { mark, measure } from "./perf.ts";
import { RoomView } from "./RoomView.tsx";
import { deliveryHref, type Navigate, type WorkspaceRoute } from "./route.ts";
import { type AccountDialog, type DeliveryList, Sidebar } from "./Sidebar.tsx";
import { UsersDialog } from "./UsersDialog.tsx";

type MainView =
	| { kind: "loading" }
	| { kind: "failed"; message: string }
	| { kind: "welcome" }
	| { kind: "pick" }
	| { kind: "missing" }
	| { kind: "room"; delivery: Delivery };

const mainView = (route: WorkspaceRoute, list: DeliveryList): MainView => {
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
	const deliveriesMarked = useRef(false);
	const reload = useCallback(async () => {
		const result = await api.listDeliveries();
		if (!deliveriesMarked.current) {
			deliveriesMarked.current = true;
			mark("pupa:deliveries-ready");
			measure(
				"pupa:session-to-deliveries",
				"pupa:session-ready",
				"pupa:deliveries-ready",
			);
		}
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

export const Workspace = ({
	me,
	route,
	go,
	onSignOut,
}: {
	me: User;
	route: WorkspaceRoute;
	go: Navigate;
	onSignOut: () => Promise<ClientError | null>;
}) => {
	const offers = useOffers();
	const { list, reload } = useDeliveries();
	const [creating, setCreating] = useState(false);
	const [accountDialog, setAccountDialog] = useState<AccountDialog | null>(
		null,
	);
	const [navOpen, setNavOpen] = useState(false);
	const view = mainView(route, list);
	useDocumentTitle(
		view.kind === "room" ? `${view.delivery.title} · Pupa` : "Pupa",
	);

	const openNav = () => setNavOpen(true);
	const startCreating = () => {
		setNavOpen(false);
		setCreating(true);
	};
	const openAccountDialog = (dialog: AccountDialog) => {
		setNavOpen(false);
		setAccountDialog(dialog);
	};
	const openMachines = () => openAccountDialog("machines");
	const closeAccountDialog = () => setAccountDialog(null);
	const accountDialogView = (() => {
		switch (accountDialog) {
			case null:
				return null;
			case "machines":
				return <MachinesDialog onClose={closeAccountDialog} />;
			case "password":
				return <PasswordDialog email={me.email} onClose={closeAccountDialog} />;
			case "users":
				return <UsersDialog me={me} onClose={closeAccountDialog} />;
			default: {
				const _exhaustive: never = accountDialog;
				return _exhaustive;
			}
		}
	})();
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
							{offers.otherPeople
								? "和 Agent 一起推进一件事。可以新建，也可以等别人邀请。"
								: "和 Agent 一起推进一件事。"}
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
						<p>
							{offers.otherPeople
								? "链接里的交付不存在，或者你还不是它的成员。请交付的所有者邀请你。"
								: "链接里的交付不存在。"}
						</p>
						<button type="button" className="button" onClick={() => go("/")}>
							回到首页
						</button>
					</Notice>
				);
			case "room":
				return (
					<RoomView
						key={view.delivery.id}
						me={me}
						delivery={view.delivery}
						onOpenNav={openNav}
						onOpenMachines={openMachines}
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
				me={me}
				list={list}
				selectedId={view.kind === "room" ? view.delivery.id : null}
				onNew={startCreating}
				onSelect={(id) => {
					setNavOpen(false);
					go(deliveryHref(id));
				}}
				onOpen={openAccountDialog}
				onSignOut={onSignOut}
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
					canChooseWorkspace={me.isAdmin}
					onClose={() => setCreating(false)}
					onCreated={async (delivery) => {
						await reload();
						setCreating(false);
						go(deliveryHref(delivery.id));
					}}
				/>
			)}
			{accountDialogView}
		</div>
	);
};
