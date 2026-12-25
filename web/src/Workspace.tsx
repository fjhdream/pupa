import type { DeliveryId, OrgId } from "@pupa/contract/ids.ts";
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
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { api, type ClientError, errorText } from "./api.ts";
import { BrandMark } from "./BrandMark.tsx";
import { CopyDiagnosticsAction } from "./diagnostics/index.ts";
import { PasswordDialog, useDocumentTitle } from "./features/accounts/index.ts";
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
import { t } from "./i18n.ts";
import { MenuIcon, NewDeliveryIcon } from "./icons.tsx";
import { mark, measure } from "./perf.ts";
import type { Review } from "./review.ts";
import { deliveryHref, type Navigate, type WorkspaceRoute } from "./route.ts";
import {
	type AccountDialog,
	type OrgDialog,
	Sidebar,
	useNavDrawer,
} from "./Sidebar.tsx";
import { Welcome } from "./Welcome.tsx";

type MainView =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "welcome" }
	| { kind: "pick" }
	| { kind: "missing" }
	| { kind: "missing-org" }
	| { kind: "room"; delivery: Delivery; org: Org | null };

type DirectoryLoad =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; directory: Directory };

const homeView = (page: OrgPage): MainView => {
	switch (page.deliveries.kind) {
		case "loading":
			return { kind: "loading" };
		case "failed":
			return {
				kind: "failed",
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
		setLoad({ kind: "loading" });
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
				error: orgs.error,
			});
		} else if (!rooms.ok) {
			setLoad({
				kind: "failed",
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
	const add = useCallback((item: Org | Delivery) => {
		setLoad((previous) => {
			if (previous.kind !== "ready") return previous;
			const { orgs, rooms } = previous.directory;
			return {
				kind: "ready",
				directory:
					"role" in item
						? { orgs: [...orgs, item], rooms }
						: {
								orgs,
								rooms: [item, ...rooms.filter(({ id }) => id !== item.id)],
							},
			};
		});
	}, []);
	return { load, reload, add };
};

const useDeliveries = (orgId: OrgId | null, openId: DeliveryId | null) => {
	const [statuses, setStatuses] = useState<ReadonlyMap<DeliveryId, Review>>(
		() => new Map(),
	);
	const updateReview = useCallback((id: DeliveryId, status: Review) => {
		setStatuses((previous) =>
			previous.get(id) === status
				? previous
				: new Map(previous).set(id, status),
		);
	}, []);
	// A late team response must not override a newer background snapshot or the
	// open room's live events. Keep the editor mounted on background failures.
	const request = useRef(0);
	const applyReviews = useEffectEvent((deliveries: readonly Delivery[]) => {
		setStatuses((previous) => {
			const next = new Map(previous);
			for (const { id, reviewStatus } of deliveries) {
				if (id !== openId && reviewStatus) next.set(id, reviewStatus);
			}
			return next;
		});
	});
	const refreshReviews = useCallback(async () => {
		const ticket = ++request.current;
		const result = await api.listDeliveries();
		if (result.ok && ticket === request.current)
			applyReviews(result.value.deliveries);
	}, []);
	useEffect(() => {
		let timer: number | undefined;
		const schedule = () => {
			if (document.hidden) return;
			window.clearTimeout(timer);
			timer = window.setTimeout(refreshReviews, 100);
		};
		window.addEventListener("focus", schedule);
		window.addEventListener("online", schedule);
		document.addEventListener("visibilitychange", schedule);
		return () => {
			request.current++;
			window.clearTimeout(timer);
			window.removeEventListener("focus", schedule);
			window.removeEventListener("online", schedule);
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [refreshReviews]);
	const [lists, setLists] = useState<ReadonlyMap<OrgId, DeliveryList>>(
		() => new Map(),
	);
	const latestList = useRef(new Map<OrgId, number>());
	const fetchList = useCallback(async (id: OrgId) => {
		const generation = (latestList.current.get(id) ?? 0) + 1;
		latestList.current.set(id, generation);
		setLists((previous) =>
			previous.get(id)?.kind === "failed"
				? new Map(previous).set(id, { kind: "loading" })
				: previous,
		);
		const ticket = ++request.current;
		const result = await api.orgDeliveries(id);
		if (generation !== latestList.current.get(id)) return;
		if (result.ok && ticket === request.current)
			applyReviews(result.value.deliveries);
		const list: DeliveryList = result.ok
			? { kind: "ready", deliveries: newestFirst(result.value.deliveries) }
			: {
					kind: "failed",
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
	return { list, reload, statuses, updateReview, refreshReviews };
};

const Notice = ({
	title,
	children,
	onOpenNav,
	loading = false,
	mark = false,
}: {
	title: string;
	children?: ReactNode;
	onOpenNav: () => void;
	loading?: boolean;
	mark?: boolean;
}) => (
	<div className="notice-view">
		<header className="notice-header">
			<button
				type="button"
				className="icon-button nav-toggle"
				aria-label={t("打开交付列表", "Open delivery list")}
				title={t("打开交付列表", "Open delivery list")}
				onClick={onOpenNav}
			>
				<MenuIcon />
			</button>
		</header>
		<section className="notice" aria-live={loading ? "polite" : undefined}>
			{mark && <BrandMark className="notice-mark" />}
			<h1 className={mark ? "sr-only" : "notice-title"}>{title}</h1>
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
	const callerOf = (org: Org | null) => callerIn(me, org, selfServe);
	const directory = useDirectory();
	const ready =
		directory.load.kind === "ready" ? directory.load.directory : null;
	const [homeOrg] = useState(() => readLastOrg(me.id));
	const [lastOrg, setLastOrg] = useState(homeOrg);
	const current =
		ready === null
			? null
			: currentOrg(route, ready, route.kind === "home" ? homeOrg : lastOrg);
	const currentId = current?.id ?? null;
	const orgList = useDeliveries(
		currentId,
		route.kind === "delivery" ? route.id : null,
	);
	const { statuses, updateReview, refreshReviews } = orgList;
	useEffect(() => {
		if (currentId !== null) {
			setLastOrg(currentId);
			rememberOrg(me.id, currentId);
		}
	}, [me.id, currentId]);
	const page = ready === null ? null : orgPage(ready, current, orgList.list);
	const [creatingIn, setCreatingIn] = useState<Org | null>(null);
	const [dialog, setDialog] = useState<AccountDialog | OrgDialog | null>(null);
	const [navOpen, setNavOpen] = useNavDrawer();
	const unloaded: Exclude<DeliveryList, { kind: "ready" }> =
		directory.load.kind === "failed" ? directory.load : { kind: "loading" };
	const view: MainView = page === null ? unloaded : mainView(route, page);
	useDocumentTitle(
		view.kind === "room" ? `${view.delivery.title} · Pupa` : "Pupa",
	);
	const reload = ready === null ? directory.reload : orgList.reload;
	useLayoutEffect(() => {
		const leave = () => {
			setCreatingIn(null);
			setDialog((active) =>
				active === "members" || active === "new-org" ? null : active,
			);
			setNavOpen(false);
		};
		window.addEventListener("popstate", leave);
		return () => window.removeEventListener("popstate", leave);
	}, [setNavOpen]);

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
						onCreated={(org, active) => {
							directory.add(org);
							if (!active) return;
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
			<NewDeliveryIcon />
			{t("新建交付", "New delivery")}
		</button>
	);

	const main = (() => {
		switch (view.kind) {
			case "loading":
				return (
					<Notice
						title={t("正在载入交付…", "Loading deliveries…")}
						onOpenNav={openNav}
						loading
					/>
				);
			case "failed":
				return (
					<Notice
						title={t("载入交付失败", "Couldn’t load deliveries")}
						onOpenNav={openNav}
					>
						<p>{errorText(view.error)}</p>
						<div className="diag-actions">
							<button
								type="button"
								className="button"
								onClick={() => void reload()}
							>
								{t("重试", "Retry")}
							</button>
							<CopyDiagnosticsAction
								clientError={view.error}
								uiMessageShown={errorText(view.error)}
							/>
						</div>
					</Notice>
				);
			case "welcome":
				return (
					<Notice
						title={t("还没有交付", "No deliveries yet")}
						onOpenNav={openNav}
						mark
					>
						<Welcome newButton={newButton} />
					</Notice>
				);
			case "pick":
				return (
					<Notice
						title={t("选择一个交付", "Choose a delivery")}
						onOpenNav={openNav}
					>
						{newButton}
					</Notice>
				);
			case "missing":
				return (
					<Notice
						title={t("找不到这个交付", "Delivery not found")}
						onOpenNav={openNav}
					>
						<p>
							{t(
								"请核对链接，或请交付所有者邀请你。",
								"Check the link or ask the owner.",
							)}
						</p>
						<button type="button" className="button" onClick={() => go("/")}>
							{t("回到首页", "Back to home")}
						</button>
					</Notice>
				);
			case "missing-org":
				return (
					<Notice
						title={t("找不到这个团队", "Team not found")}
						onOpenNav={openNav}
					>
						<p>
							{t(
								"请核对链接，或请团队所有者或管理员邀请你。",
								"Check the link or ask a team admin.",
							)}
						</p>
						<button type="button" className="button" onClick={() => go("/")}>
							{t("回到首页", "Back to home")}
						</button>
					</Notice>
				);
			case "room":
				return (
					<RoomView
						onReview={updateReview}
						onReconnect={refreshReviews}
						key={view.delivery.id}
						me={me}
						orgName={view.org?.name}
						caller={callerOf(view.org)}
						sandboxAgents={view.org?.sandboxAgents === true}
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
				navOpen={navOpen}
				statuses={statuses}
				me={me}
				orgMenu={
					page !== null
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
				onRetry={view.kind === "room" || navOpen ? reload : undefined}
				onSelect={(id) => {
					if (
						page?.deliveries.kind === "ready" &&
						!page.rooms.some((room) => room.id === id)
					) {
						const room = page.deliveries.deliveries.find(
							(room) => room.id === id,
						);
						if (room) directory.add(room);
					}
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
				aria-hidden="true"
				aria-label={t("关闭交付列表", "Close delivery list")}
				tabIndex={-1}
				onClick={() => setNavOpen(false)}
			/>
			<main className="main" inert={navOpen}>
				{main}
			</main>
			{creatingIn !== null && (
				<NewDeliveryDialog
					org={creatingIn}
					onClose={() => setCreatingIn(null)}
					onCreated={(delivery, active) => {
						directory.add(delivery);
						void orgList.reload();
						if (!active) return;
						setCreatingIn(null);
						go(deliveryHref(delivery.id));
					}}
				/>
			)}
			{dialogView}
		</div>
	);
};
