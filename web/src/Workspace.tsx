import type { OrgId } from "@pupa/contract/ids.ts";
import { may } from "@pupa/contract/orgs.ts";
import {
	type Delivery,
	type Org,
	orgPagePath,
	type User,
} from "@pupa/contract/web-api.ts";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	api,
	type ClientError,
	causalFromClientError,
	errorText,
	faultFromClientError,
} from "./api.ts";
import { BrandMark } from "./BrandMark.tsx";
import { CopyDiagnosticsAction } from "./diagnostics/index.ts";
import {
	PasswordDialog,
	UsersDialog,
	useDocumentTitle,
} from "./features/accounts/index.ts";
import { MachinesDialog } from "./features/machines/index.ts";
import {
	callerIn,
	currentOrg,
	type DeliveryList,
	type Directory,
	isMember,
	NewOrgDialog,
	OrgMembersDialog,
	type OrgPage,
	orgOf,
	orgPage,
	readLastOrg,
	rememberOrg,
} from "./features/orgs/index.ts";
import { NewDeliveryDialog, RoomView } from "./features/rooms/index.ts";
import { MenuIcon, PlusIcon } from "./icons.tsx";
import { useOffers } from "./mode.ts";
import { mark, measure } from "./perf.ts";
import { deliveryHref, type Navigate, type WorkspaceRoute } from "./route.ts";
import { type AccountDialog, type OrgDialog, Sidebar } from "./Sidebar.tsx";

type MainView =
	| { kind: "loading" }
	| { kind: "failed"; message: string; error?: ClientError }
	| { kind: "welcome" }
	| { kind: "pick" }
	| { kind: "missing" }
	| { kind: "missing-org" }
	| { kind: "room"; delivery: Delivery; org: Org | null };

type DirectoryLoad =
	| { kind: "loading" }
	| { kind: "failed"; message: string; error?: ClientError }
	| { kind: "ready"; directory: Directory };

const homeView = (page: OrgPage): MainView => {
	switch (page.deliveries.kind) {
		case "loading":
			return { kind: "loading" };
		case "failed":
			return {
				kind: "failed",
				message: page.deliveries.message,
				error: page.deliveries.error,
			};
		case "ready":
			return page.deliveries.deliveries.length === 0 &&
				page.elsewhere.length === 0
				? { kind: "welcome" }
				: { kind: "pick" };
		default: {
			const _exhaustive: never = page.deliveries;
			return _exhaustive;
		}
	}
};

const mainView = (route: WorkspaceRoute, page: OrgPage): MainView => {
	switch (route.kind) {
		case "home":
			return homeView(page);
		case "org":
			return isMember(page.orgs, route.id)
				? homeView(page)
				: { kind: "missing-org" };
		case "unknown-org":
			return { kind: "missing-org" };
		case "unknown-delivery":
			return { kind: "missing" };
		case "delivery": {
			const delivery = page.rooms.find(({ id }) => id === route.id);
			return delivery === undefined
				? { kind: "missing" }
				: { kind: "room", delivery, org: orgOf(page.orgs, delivery) };
		}
		default: {
			const _exhaustive: never = route;
			return _exhaustive;
		}
	}
};

const newestFirst = (deliveries: readonly Delivery[]) =>
	[...deliveries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

const useDirectory = () => {
	const [load, setLoad] = useState<DirectoryLoad>({ kind: "loading" });
	const deliveriesMarked = useRef(false);
	const reload = useCallback(async () => {
		const [orgs, rooms] = await Promise.all([api.orgs(), api.listDeliveries()]);
		if (!deliveriesMarked.current) {
			deliveriesMarked.current = true;
			mark("pupa:deliveries-ready");
			measure(
				"pupa:session-to-deliveries",
				"pupa:session-ready",
				"pupa:deliveries-ready",
			);
		}
		if (!orgs.ok) {
			setLoad({
				kind: "failed",
				message: errorText(orgs.error),
				error: orgs.error,
			});
		} else if (!rooms.ok) {
			setLoad({
				kind: "failed",
				message: errorText(rooms.error),
				error: rooms.error,
			});
		} else {
			setLoad({
				kind: "ready",
				directory: {
					orgs: orgs.value.orgs,
					rooms: newestFirst(rooms.value.deliveries),
				},
			});
		}
	}, []);
	useEffect(() => {
		void reload();
	}, [reload]);
	return { load, reload };
};

const useOrgDeliveries = (orgId: OrgId | null) => {
	const [lists, setLists] = useState<ReadonlyMap<OrgId, DeliveryList>>(
		() => new Map(),
	);
	const fetchList = useCallback(async (id: OrgId) => {
		const result = await api.orgDeliveries(id);
		const list: DeliveryList = result.ok
			? { kind: "ready", deliveries: newestFirst(result.value.deliveries) }
			: {
					kind: "failed",
					message: errorText(result.error),
					error: result.error,
				};
		setLists((previous) => new Map(previous).set(id, list));
	}, []);
	useEffect(() => {
		if (orgId !== null) void fetchList(orgId);
	}, [orgId, fetchList]);
	const reload = useCallback(async () => {
		if (orgId !== null) await fetchList(orgId);
	}, [orgId, fetchList]);
	const list: DeliveryList = (orgId === null
		? undefined
		: lists.get(orgId)) ?? { kind: "loading" };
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
				title="打开交付列表"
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
	selfServe,
	route,
	go,
	onSignOut,
}: {
	me: User;
	selfServe: boolean;
	route: WorkspaceRoute;
	go: Navigate;
	onSignOut: () => Promise<ClientError | null>;
}) => {
	const offers = useOffers();
	const callerOf = (org: Org | null) => callerIn(me, org, selfServe);
	const directory = useDirectory();
	const ready =
		directory.load.kind === "ready" ? directory.load.directory : null;
	const current =
		ready === null ? null : currentOrg(route, ready, readLastOrg(me.id));
	const currentId = current?.id ?? null;
	const orgList = useOrgDeliveries(currentId);
	useEffect(() => {
		if (currentId !== null) rememberOrg(me.id, currentId);
	}, [me.id, currentId]);
	const page = ready === null ? null : orgPage(ready, current, orgList.list);
	const [creatingIn, setCreatingIn] = useState<Org | null>(null);
	const [dialog, setDialog] = useState<AccountDialog | OrgDialog | null>(null);
	const [navOpen, setNavOpen] = useState(false);
	const unloaded: Exclude<DeliveryList, { kind: "ready" }> =
		directory.load.kind === "failed" ? directory.load : { kind: "loading" };
	const view: MainView = page === null ? unloaded : mainView(route, page);
	useDocumentTitle(
		view.kind === "room" ? `${view.delivery.title} · Pupa` : "Pupa",
	);
	const reload = () => Promise.all([directory.reload(), orgList.reload()]);

	const openNav = () => setNavOpen(true);
	const startCreating =
		current !== null && may("createOrgDelivery", callerOf(current))
			? () => {
					setNavOpen(false);
					setCreatingIn(current);
				}
			: null;
	const openDialog = (next: AccountDialog | OrgDialog) => {
		setNavOpen(false);
		setDialog(next);
	};
	const openMachines = () => openDialog("machines");
	const closeDialog = () => setDialog(null);
	const dialogView = (() => {
		switch (dialog) {
			case null:
				return null;
			case "machines":
				return <MachinesDialog onClose={closeDialog} />;
			case "password":
				return <PasswordDialog email={me.email} onClose={closeDialog} />;
			case "users":
				return <UsersDialog me={me} onClose={closeDialog} />;
			case "members":
				return current === null ? null : (
					<OrgMembersDialog
						key={current.id}
						me={me}
						org={current}
						caller={callerOf(current)}
						onClose={closeDialog}
					/>
				);
			case "new-org":
				return (
					<NewOrgDialog
						onClose={closeDialog}
						onCreated={async (org) => {
							await directory.reload();
							closeDialog();
							go(orgPagePath(org.id));
						}}
					/>
				);
			default: {
				const _exhaustive: never = dialog;
				return _exhaustive;
			}
		}
	})();
	const newButton = startCreating !== null && (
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
						<div className="diag-actions">
							<button
								type="button"
								className="button"
								onClick={() => void reload()}
							>
								重试
							</button>
							{view.error !== undefined && (
								<CopyDiagnosticsAction
									fault={faultFromClientError(view.error, {
										uiMessageShown: view.message,
									})}
									causal={causalFromClientError(view.error)}
								/>
							)}
						</div>
					</Notice>
				);
			case "welcome":
				return (
					<Notice title="还没有交付" onOpenNav={openNav} mark>
						<p>
							{!offers.otherPeople
								? "和 Agent 一起推进一件事。"
								: startCreating === null
									? "和 Agent 一起推进一件事。别人邀请你加入交付后，它会出现在这里。"
									: "和 Agent 一起推进一件事。可以新建，也可以等别人邀请。"}
						</p>
						{newButton}
					</Notice>
				);
			case "pick":
				return (
					<Notice title="选择一个交付" onOpenNav={openNav}>
						<p>
							{startCreating === null
								? "从交付列表里选一个继续。"
								: "从交付列表里选一个继续，或者新建一个。"}
						</p>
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
			case "missing-org":
				return (
					<Notice title="找不到这个团队" onOpenNav={openNav}>
						<p>
							链接里的团队不存在，或者你还不是它的成员。请团队的所有者或管理员邀请你。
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
						caller={callerOf(view.org)}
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
				canListAccounts={may("listAccounts", callerOf(null))}
				orgMenu={
					offers.orgs && page !== null
						? {
								orgs: page.orgs,
								current: page.current,
								canListMembers: may("listOrgMembers", callerOf(page.current)),
								canCreateOrg: may("createOrg", callerOf(null)),
							}
						: null
				}
				deliveries={page?.deliveries ?? unloaded}
				elsewhere={page?.elsewhere ?? []}
				selectedId={view.kind === "room" ? view.delivery.id : null}
				onNew={startCreating}
				onSelect={(id) => {
					setNavOpen(false);
					go(deliveryHref(id));
				}}
				onSwitchOrg={(id) => {
					setNavOpen(false);
					go(orgPagePath(id));
				}}
				onOpen={openDialog}
				onCloseNav={() => setNavOpen(false)}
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
			{creatingIn !== null && (
				<NewDeliveryDialog
					orgId={creatingIn.id}
					onClose={() => setCreatingIn(null)}
					onCreated={async (delivery) => {
						await reload();
						setCreatingIn(null);
						go(deliveryHref(delivery.id));
					}}
				/>
			)}
			{dialogView}
		</div>
	);
};
