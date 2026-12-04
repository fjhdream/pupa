import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { Delivery, User } from "@pupa/contract/web-api.ts";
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
import { listDate } from "./format.ts";
import {
	ChevronIcon,
	KeyIcon,
	LaptopIcon,
	MonitorIcon,
	MoonIcon,
	PaletteIcon,
	PlusIcon,
	SignOutIcon,
	SunIcon,
	UsersIcon,
} from "./icons.tsx";
import { useOffers } from "./mode.ts";
import type { DeliveryList } from "./org-page.ts";
import { deliveryHref } from "./route.ts";
import { chooseTheme, useThemeChoice } from "./theme.ts";
import { type ThemeChoice, themeChoices } from "./theme-choice.ts";

export type AccountDialog = "machines" | "password" | "users";

const opensElsewhere = (event: MouseEvent) =>
	event.button !== 0 ||
	event.metaKey ||
	event.ctrlKey ||
	event.shiftKey ||
	event.altKey;

const hideMenu = (menu: HTMLElement | null) => {
	if (menu?.matches(":popover-open")) menu.hidePopover();
};

const themeLabels: Record<ThemeChoice, string> = {
	system: "跟随系统",
	light: "日间",
	dark: "夜间",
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
				外观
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
	canListAccounts,
	onOpen,
	onSignOut,
}: {
	me: User;
	canListAccounts: boolean;
	onOpen: (dialog: AccountDialog) => void;
	onSignOut: () => Promise<ClientError | null>;
}) => {
	const offers = useOffers();
	const menuId = useId();
	const menuRef = useRef<HTMLDivElement>(null);
	const [signingOut, setSigningOut] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const choose = (dialog: AccountDialog) => {
		hideMenu(menuRef.current);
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
	const person = { kind: "human" as const, displayName: me.displayName };
	return (
		<section className="account" aria-label="当前账号">
			<button
				type="button"
				className="account-trigger"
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
				aria-label="账号菜单"
			>
				<div className="account-menu-who">
					<Avatar member={person} />
					<div className="account-text">
						<span className="account-name">{me.displayName}</span>
						{offers.accounts && (
							<span className="account-email" title={me.email}>
								{me.email}
							</span>
						)}
					</div>
				</div>
				<button
					type="button"
					className="nav-button"
					onClick={() => choose("machines")}
				>
					<LaptopIcon />
					我的机器
				</button>
				{offers.accounts && canListAccounts && (
					<button
						type="button"
						className="nav-button"
						onClick={() => choose("users")}
					>
						<UsersIcon />
						用户
					</button>
				)}
				<hr className="account-menu-rule" />
				<ThemePicker />
				{offers.accounts && (
					<>
						<hr className="account-menu-rule" />
						<button
							type="button"
							className="nav-button"
							onClick={() => choose("password")}
						>
							<KeyIcon />
							修改密码
						</button>
						<button
							type="button"
							className="nav-button nav-button-danger"
							disabled={signingOut}
							onClick={signOut}
						>
							<SignOutIcon />
							{signingOut ? "正在退出…" : "退出登录"}
						</button>
						{error !== null && (
							<p className="account-error" role="alert">
								没能退出：{errorText(error)}
							</p>
						)}
					</>
				)}
			</div>
		</section>
	);
};

const DeliveryLinks = ({
	deliveries,
	selectedId,
	onSelect,
}: {
	deliveries: readonly Delivery[];
	selectedId: DeliveryId | null;
	onSelect: (id: DeliveryId) => void;
}) => {
	const now = new Date();
	return (
		<ul className="delivery-list">
			{deliveries.map((delivery) => (
				<li key={delivery.id}>
					<a
						className="delivery-link"
						href={deliveryHref(delivery.id)}
						aria-current={delivery.id === selectedId ? "page" : undefined}
						onClick={(event) => {
							if (opensElsewhere(event)) return;
							event.preventDefault();
							onSelect(delivery.id);
						}}
					>
						<span className="delivery-link-title">{delivery.title}</span>
						<span className="delivery-link-date">
							{listDate(delivery.createdAt, now)}
						</span>
					</a>
				</li>
			))}
		</ul>
	);
};

export const Sidebar = ({
	me,
	canListAccounts,
	deliveries,
	elsewhere,
	selectedId,
	onNew,
	onSelect,
	onOpen,
	onSignOut,
}: {
	me: User;
	canListAccounts: boolean;
	deliveries: DeliveryList;
	elsewhere: readonly Delivery[];
	selectedId: DeliveryId | null;
	onNew: (() => void) | null;
	onSelect: (id: DeliveryId) => void;
	onOpen: (dialog: AccountDialog) => void;
	onSignOut: () => Promise<ClientError | null>;
}) => (
	<aside className="sidebar">
		<div className="brand">
			<BrandMark />
			Pupa
		</div>
		{onNew !== null && (
			<button
				type="button"
				className="button button-primary button-block"
				onClick={onNew}
			>
				<PlusIcon />
				新建交付
			</button>
		)}
		<nav className="delivery-nav" aria-label="交付">
			<h2 className="nav-label">交付</h2>
			{deliveries.kind === "loading" && <p className="nav-empty">正在载入…</p>}
			{deliveries.kind === "failed" && (
				<p className="nav-empty">{deliveries.message}</p>
			)}
			{deliveries.kind === "ready" && deliveries.deliveries.length === 0 && (
				<p className="nav-empty">还没有交付</p>
			)}
			{deliveries.kind === "ready" && deliveries.deliveries.length > 0 && (
				<DeliveryLinks
					deliveries={deliveries.deliveries}
					selectedId={selectedId}
					onSelect={onSelect}
				/>
			)}
			{elsewhere.length > 0 && (
				<>
					<h2 className="nav-label">其他团队的交付</h2>
					<DeliveryLinks
						deliveries={elsewhere}
						selectedId={selectedId}
						onSelect={onSelect}
					/>
				</>
			)}
		</nav>
		<Account
			me={me}
			canListAccounts={canListAccounts}
			onOpen={onOpen}
			onSignOut={onSignOut}
		/>
	</aside>
);
