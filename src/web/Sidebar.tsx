import { type MouseEvent, useState } from "react";
import type { Delivery, User } from "../shared/api.ts";
import type { DeliveryId } from "../shared/ids.ts";
import { Avatar } from "./Avatar.tsx";
import { type ClientError, errorText } from "./api.ts";
import { BrandMark } from "./BrandMark.tsx";
import { listDate } from "./format.ts";
import {
	KeyIcon,
	LaptopIcon,
	PlusIcon,
	SignOutIcon,
	UsersIcon,
} from "./icons.tsx";
import { deliveryHref } from "./route.ts";

export type AccountDialog = "machines" | "password" | "users";

export type DeliveryList =
	| { kind: "loading" }
	| { kind: "ready"; deliveries: readonly Delivery[] }
	| { kind: "failed"; message: string };

const opensElsewhere = (event: MouseEvent) =>
	event.button !== 0 ||
	event.metaKey ||
	event.ctrlKey ||
	event.shiftKey ||
	event.altKey;

const Account = ({
	me,
	onOpen,
	onSignOut,
}: {
	me: User;
	onOpen: (dialog: AccountDialog) => void;
	onSignOut: () => Promise<ClientError | null>;
}) => {
	const [signingOut, setSigningOut] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const signOut = async () => {
		setSigningOut(true);
		setError(null);
		const failure = await onSignOut();
		setSigningOut(false);
		setError(failure);
	};
	return (
		<section className="account" aria-label="当前账号">
			<div className="account-who">
				<Avatar member={{ kind: "human", displayName: me.displayName }} />
				<div className="account-text">
					<span className="account-name">{me.displayName}</span>
					<span className="account-email" title={me.email}>
						{me.email}
					</span>
				</div>
			</div>
			{error !== null && (
				<p className="account-error" role="alert">
					没能退出：{errorText(error)}
				</p>
			)}
			<div className="account-actions">
				<button
					type="button"
					className="nav-button"
					onClick={() => onOpen("machines")}
				>
					<LaptopIcon />
					我的机器
				</button>
				<button
					type="button"
					className="nav-button"
					onClick={() => onOpen("password")}
				>
					<KeyIcon />
					修改密码
				</button>
				{me.isAdmin && (
					<button
						type="button"
						className="nav-button"
						onClick={() => onOpen("users")}
					>
						<UsersIcon />
						用户
					</button>
				)}
				<button
					type="button"
					className="nav-button"
					disabled={signingOut}
					onClick={signOut}
				>
					<SignOutIcon />
					{signingOut ? "正在退出…" : "退出登录"}
				</button>
			</div>
		</section>
	);
};

export const Sidebar = ({
	me,
	list,
	selectedId,
	onNew,
	onSelect,
	onOpen,
	onSignOut,
}: {
	me: User;
	list: DeliveryList;
	selectedId: DeliveryId | null;
	onNew: () => void;
	onSelect: (id: DeliveryId) => void;
	onOpen: (dialog: AccountDialog) => void;
	onSignOut: () => Promise<ClientError | null>;
}) => {
	const now = new Date();
	return (
		<aside className="sidebar">
			<div className="brand">
				<BrandMark />
				Pupa
			</div>
			<button
				type="button"
				className="button button-primary button-block"
				onClick={onNew}
			>
				<PlusIcon />
				新建交付
			</button>
			<nav className="delivery-nav" aria-label="交付">
				<h2 className="nav-label">交付</h2>
				{list.kind === "loading" && <p className="nav-empty">正在载入…</p>}
				{list.kind === "failed" && <p className="nav-empty">{list.message}</p>}
				{list.kind === "ready" && list.deliveries.length === 0 && (
					<p className="nav-empty">还没有交付</p>
				)}
				{list.kind === "ready" && list.deliveries.length > 0 && (
					<ul className="delivery-list">
						{list.deliveries.map((delivery) => (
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
				)}
			</nav>
			<Account me={me} onOpen={onOpen} onSignOut={onSignOut} />
		</aside>
	);
};
