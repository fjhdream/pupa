import type { DeliveryId, OrgId } from "@pupa/contract/ids.ts";
import {
	type Delivery,
	type Org,
	orgPagePath,
	type User,
} from "@pupa/contract/web-api.ts";
import {
	type MouseEvent,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Avatar } from "./Avatar.tsx";
import { type ClientError, errorText } from "./api.ts";
import { BrandMark } from "./BrandMark.tsx";
import { usePanelEscape } from "./Dialog.tsx";
import {
	CopyDiagnosticsAction,
	useHasSilentAlert,
} from "./diagnostics/index.ts";
import type { DeliveryList } from "./features/orgs/index.ts";
import { t } from "./i18n.ts";
import {
	CheckIcon,
	ChevronIcon,
	CrossIcon,
	KeyIcon,
	LaptopIcon,
	MonitorIcon,
	MoonIcon,
	NewDeliveryIcon,
	PaletteIcon,
	PlusIcon,
	SignOutIcon,
	SunIcon,
	UsersIcon,
} from "./icons.tsx";
import { LanguagePicker } from "./LanguagePicker.tsx";
import { type Review, reviewLabels } from "./review.ts";
import { deliveryHref } from "./route.ts";
import { chooseTheme, useThemeChoice } from "./theme.ts";
import { type ThemeChoice, themeChoices } from "./theme-choice.ts";

export type AccountDialog = "machines" | "password";

export type OrgDialog = "members" | "new-org";

export type OrgMenuState = {
	orgs: readonly Org[];
	current: Org | null;
	canListMembers: boolean;
	canCreateOrg: boolean;
} | null;

const opensElsewhere = (event: MouseEvent) =>
	event.button !== 0 ||
	event.metaKey ||
	event.ctrlKey ||
	event.shiftKey ||
	event.altKey;

const hideMenu = (menu: HTMLElement | null) => {
	if (menu?.matches(":popover-open")) menu.hidePopover();
};

export const useNavDrawer = () => {
	const [open, setOpen] = useState(false);
	const wasOpen = useRef(false);
	usePanelEscape(open, "nav", () => setOpen(false));

	useLayoutEffect(() => {
		const narrow = window.matchMedia("(max-width: 760px)");
		const resize = () => {
			hideMenu(document.querySelector(".sidebar :popover-open"));
			setOpen(false);
		};
		narrow.addEventListener("change", resize);
		return () => narrow.removeEventListener("change", resize);
	}, []);

	useLayoutEffect(() => {
		const restore = wasOpen.current;
		wasOpen.current = open;
		if (!open) {
			if (restore) {
				hideMenu(document.querySelector(".sidebar :popover-open"));
				document.querySelector<HTMLElement>(".nav-toggle")?.focus();
			}
			return;
		}
		const first = document.querySelector<HTMLElement>(".nav-close");
		const account = document.querySelector<HTMLElement>(".account-trigger");
		if (!first || !account) return;
		first.focus();
		const wrap = (event: KeyboardEvent) => {
			if (
				event.key !== "Tab" ||
				event.defaultPrevented ||
				document.querySelector("dialog[open]")
			)
				return;
			const actions = document.querySelectorAll<HTMLElement>(
				".account-menu:popover-open button:enabled",
			);
			const last = actions[actions.length - 1] ?? account;
			if (
				document.activeElement === (event.shiftKey ? first : last) ||
				document.activeElement === document.body
			) {
				event.preventDefault();
				(event.shiftKey ? last : first).focus();
			}
		};
		document.addEventListener("keydown", wrap);
		return () => document.removeEventListener("keydown", wrap);
	}, [open]);

	return [open, setOpen] as const;
};

const themeLabels: Record<ThemeChoice, string> = {
	get system() {
		return t("跟随系统", "System");
	},
	get light() {
		return t("日间", "Light");
	},
	get dark() {
		return t("夜间", "Dark");
	},
};

const themeIcons: Record<ThemeChoice, ReactNode> = {
	system: <MonitorIcon />,
	light: <SunIcon />,
	dark: <MoonIcon />,
};

const ThemePicker = () => {
	const current = useThemeChoice();
	const name = useId();
	const track = useRef<HTMLDivElement>(null);
	const thumb = useRef<HTMLSpanElement>(null);

	// The chosen option sets the thumb's place and width, so the thumb can
	// slide between options of different widths. The menu starts hidden, so
	// the observer places it once the options have a size, without sliding.
	useLayoutEffect(() => {
		const options = track.current;
		const marker = thumb.current;
		if (options === null || marker === null) return;
		const place = () => {
			const chosen = options.querySelector<HTMLElement>(
				`[data-theme-choice="${current}"]`,
			);
			// A hidden menu has no size; keep the last place until it shows.
			if (chosen === null || chosen.offsetWidth === 0) return;
			const first = marker.offsetWidth === 0;
			if (first) marker.style.transition = "none";
			marker.style.translate = `${chosen.offsetLeft}px 0`;
			marker.style.width = `${chosen.offsetWidth}px`;
			if (first) {
				marker.getBoundingClientRect();
				marker.style.transition = "";
			}
		};
		place();
		const observer = new ResizeObserver(place);
		for (const option of options.children) observer.observe(option);
		return () => observer.disconnect();
	}, [current]);

	return (
		<fieldset className="theme-picker">
			<legend className="theme-picker-label">
				<PaletteIcon />
				{t("外观", "Appearance")}
			</legend>
			<div className="segmented" ref={track}>
				<span className="segmented-thumb" ref={thumb} aria-hidden="true" />
				{themeChoices.map((choice) => (
					<label
						key={choice}
						className="segmented-option"
						data-theme-choice={choice}
						title={themeLabels[choice]}
					>
						<input
							type="radio"
							name={name}
							value={choice}
							checked={choice === current}
							onChange={() => chooseTheme(choice)}
						/>
						{themeIcons[choice]}
						<span className="sr-only">{themeLabels[choice]}</span>
					</label>
				))}
			</div>
		</fieldset>
	);
};

const Account = ({
	me,
	onOpen,
	onSignOut,
}: {
	me: User;
	onOpen: (dialog: AccountDialog) => void;
	onSignOut: () => Promise<ClientError | null>;
}) => {
	const hasSilentAlert = useHasSilentAlert();
	const menuId = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const [signingOut, setSigningOut] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const choose = (dialog: AccountDialog) => {
		hideMenu(menuRef.current);
		trigger.current?.focus({ preventScroll: true });
		onOpen(dialog);
	};
	const signOut = async () => {
		setSigningOut(true);
		setError(null);
		const failure = await onSignOut();
		setSigningOut(false);
		setError(failure);
		const menu = menuRef.current;
		if (failure !== null && menu !== null && !menu.matches(":popover-open")) {
			menu.showPopover();
		}
	};
	const person = {
		kind: "human" as const,
		userId: me.id,
		displayName: me.displayName,
	};
	return (
		<section className="account" aria-label={t("当前账号", "Current account")}>
			<button
				type="button"
				className="account-trigger"
				ref={trigger}
				popoverTarget={menuId}
				aria-haspopup="dialog"
			>
				<Avatar member={person} />
				<span className="account-name">{me.displayName}</span>
				<span className="account-chevron">
					<ChevronIcon />
				</span>
			</button>
			<div
				ref={menuRef}
				id={menuId}
				popover="auto"
				className="popover account-menu"
				role="dialog"
				aria-label={t("账号菜单", "Account menu")}
			>
				<div className="account-menu-who">
					<Avatar member={person} />
					<div className="account-text">
						<span className="account-name">{me.displayName}</span>
						<span className="account-email" title={me.email}>
							{me.email}
						</span>
					</div>
				</div>
				<button
					type="button"
					className="nav-button"
					onClick={() => choose("machines")}
				>
					<LaptopIcon />
					{t("我的机器", "My machines")}
				</button>
				<hr className="account-menu-rule" />
				<ThemePicker />
				<LanguagePicker />
				<CopyDiagnosticsAction variant="menu" showDot={hasSilentAlert} />
				<button
					type="button"
					className="nav-button"
					onClick={() => choose("password")}
				>
					<KeyIcon />
					{t("修改密码", "Change password")}
				</button>
				<hr className="account-menu-rule" />
				<button
					type="button"
					className="nav-button nav-button-danger"
					disabled={signingOut}
					onClick={signOut}
				>
					<SignOutIcon />
					{signingOut
						? t("正在退出…", "Signing out…")
						: t("退出登录", "Sign out")}
				</button>
				{error !== null && (
					<p className="account-error" role="alert">
						{t("没能退出：", "Couldn’t sign out. ")}
						{errorText(error)}
					</p>
				)}
			</div>
		</section>
	);
};

const OrgMenu = ({
	orgs,
	current,
	canListMembers,
	canCreateOrg,
	onSwitch,
	onOpen,
}: {
	orgs: readonly Org[];
	current: Org;
	canListMembers: boolean;
	canCreateOrg: boolean;
	onSwitch: (id: OrgId) => void;
	onOpen: (dialog: OrgDialog) => void;
}) => {
	const menuId = useId();
	const menuRef = useRef<HTMLDivElement>(null);
	const choose = (dialog: OrgDialog) => {
		hideMenu(menuRef.current);
		menuRef.current?.parentElement
			?.querySelector<HTMLButtonElement>(".org-trigger")
			?.focus({ preventScroll: true });
		onOpen(dialog);
	};
	return (
		<section className="org" aria-label={t("当前团队", "Current team")}>
			<button
				type="button"
				className="org-trigger"
				popoverTarget={menuId}
				aria-haspopup="dialog"
			>
				<UsersIcon />
				<span className="org-name">{current.name}</span>
				<span className="org-chevron">
					<ChevronIcon />
				</span>
			</button>
			<div
				ref={menuRef}
				id={menuId}
				popover="auto"
				className="popover org-menu"
				role="dialog"
				aria-label={t("团队菜单", "Team menu")}
			>
				{orgs.length > 1 && (
					<>
						<h2 className="nav-label">{t("切换团队", "Switch team")}</h2>
						<ul className="org-list">
							{orgs.map((org) => (
								<li key={org.id}>
									<a
										className="nav-button"
										href={orgPagePath(org.id)}
										aria-current={org.id === current.id ? "page" : undefined}
										onClick={(event) => {
											if (opensElsewhere(event)) return;
											event.preventDefault();
											hideMenu(menuRef.current);
											onSwitch(org.id);
										}}
									>
										<span className="org-name">{org.name}</span>
										{org.id === current.id && <CheckIcon />}
									</a>
								</li>
							))}
						</ul>
						<hr className="account-menu-rule" />
					</>
				)}
				{canListMembers && (
					<button
						type="button"
						className="nav-button"
						onClick={() => choose("members")}
					>
						<UsersIcon />
						{t("团队成员", "Team members")}
					</button>
				)}
				{canCreateOrg && (
					<button
						type="button"
						className="nav-button"
						onClick={() => choose("new-org")}
					>
						<PlusIcon />
						{t("创建团队", "Create team")}
					</button>
				)}
			</div>
		</section>
	);
};

const OrgSlot = ({
	menu,
	onSwitch,
	onOpen,
}: {
	menu: OrgMenuState;
	onSwitch: (id: OrgId) => void;
	onOpen: (dialog: OrgDialog) => void;
}) => {
	if (menu === null) return null;
	if (menu.current !== null) {
		if (menu.orgs.length <= 1 && !menu.canListMembers && !menu.canCreateOrg) {
			return (
				<section className="org" aria-label={t("当前团队", "Current team")}>
					{menu.current.name}
				</section>
			);
		}
		return (
			<OrgMenu
				orgs={menu.orgs}
				current={menu.current}
				canListMembers={menu.canListMembers}
				canCreateOrg={menu.canCreateOrg}
				onSwitch={onSwitch}
				onOpen={onOpen}
			/>
		);
	}
	return menu.canCreateOrg ? (
		<button
			type="button"
			className="button button-block"
			onClick={() => onOpen("new-org")}
		>
			<PlusIcon />
			{t("创建团队", "Create team")}
		</button>
	) : null;
};

const DeliveryLinks = ({
	deliveries,
	statuses,
	selectedId,
	onSelect,
}: {
	deliveries: readonly Delivery[];
	statuses: ReadonlyMap<DeliveryId, Review>;
	selectedId: DeliveryId | null;
	onSelect: (id: DeliveryId) => void;
}) => {
	const groups = Map.groupBy(
		deliveries,
		(delivery) =>
			statuses.get(delivery.id) ?? delivery.reviewStatus ?? "working",
	);
	return (["review", "working", "final"] as const).map((status) => {
		const items = groups.get(status);
		if (!items) return null;
		return (
			<section key={status} data-review={status}>
				<h3 className="nav-label">{reviewLabels[status]}</h3>
				<ul className="delivery-list">
					{items.map((delivery) => (
						<li key={delivery.id}>
							<a
								className="delivery-link"
								title={delivery.title}
								href={deliveryHref(delivery.id)}
								aria-current={delivery.id === selectedId ? "page" : undefined}
								onClick={(event) => {
									if (opensElsewhere(event)) return;
									event.preventDefault();
									onSelect(delivery.id);
								}}
							>
								<span aria-hidden="true" className="review-dot" />
								<span className="delivery-link-title">{delivery.title}</span>
							</a>
						</li>
					))}
				</ul>
			</section>
		);
	});
};

export const Sidebar = ({
	navOpen,
	me,
	statuses,
	orgMenu,
	deliveries,
	elsewhere,
	selectedId,
	onNew,
	onRetry,
	onSelect,
	onSwitchOrg,
	onOpen,
	onCloseNav,
	onSignOut,
}: {
	navOpen: boolean;
	me: User;
	statuses: ReadonlyMap<DeliveryId, Review>;
	orgMenu: OrgMenuState;
	deliveries: DeliveryList;
	elsewhere: readonly Delivery[];
	selectedId: DeliveryId | null;
	onNew: (() => void) | null;
	onRetry: (() => void) | undefined;
	onSelect: (id: DeliveryId) => void;
	onSwitchOrg: (id: OrgId) => void;
	onOpen: (dialog: AccountDialog | OrgDialog) => void;
	onCloseNav: () => void;
	onSignOut: () => Promise<ClientError | null>;
}) => (
	<aside
		className="sidebar"
		{...(navOpen && {
			role: "dialog",
			"aria-modal": true,
			"aria-label": t("交付列表", "Delivery list"),
		})}
	>
		<div className="brand">
			<BrandMark />
			<button
				type="button"
				className="icon-button nav-close"
				aria-label={t("关闭交付列表", "Close delivery list")}
				title={t("关闭交付列表", "Close delivery list")}
				onClick={onCloseNav}
			>
				<CrossIcon />
			</button>
		</div>
		<OrgSlot menu={orgMenu} onSwitch={onSwitchOrg} onOpen={onOpen} />
		{onNew !== null && (
			<button type="button" className="nav-button" onClick={onNew}>
				<NewDeliveryIcon />
				{t("新建交付", "New delivery")}
			</button>
		)}
		<nav className="delivery-nav" aria-label={t("交付", "Deliveries")}>
			<h2 className="sr-only">{t("交付", "Deliveries")}</h2>
			{deliveries.kind === "loading" && (
				<p className="nav-empty">{t("正在载入…", "Loading…")}</p>
			)}
			{deliveries.kind === "failed" && (
				<div className="nav-empty">
					{errorText(deliveries.error)}
					{onRetry && (
						<button type="button" className="button" onClick={onRetry}>
							{t("重试", "Retry")}
						</button>
					)}
				</div>
			)}
			{deliveries.kind === "ready" && deliveries.deliveries.length === 0 && (
				<p className="nav-empty">{t("还没有交付", "No deliveries yet")}</p>
			)}
			{deliveries.kind === "ready" && deliveries.deliveries.length > 0 && (
				<DeliveryLinks
					statuses={statuses}
					deliveries={deliveries.deliveries}
					selectedId={selectedId}
					onSelect={onSelect}
				/>
			)}
			{elsewhere.length > 0 && (
				<>
					<h2 className="nav-label">
						{t("其他团队的交付", "Deliveries in other teams")}
					</h2>
					<DeliveryLinks
						statuses={statuses}
						deliveries={elsewhere}
						selectedId={selectedId}
						onSelect={onSelect}
					/>
				</>
			)}
		</nav>
		<Account me={me} onOpen={onOpen} onSignOut={onSignOut} />
	</aside>
);
