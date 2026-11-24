import type { MouseEvent } from "react";
import type { Delivery } from "../shared/api.ts";
import type { DeliveryId } from "../shared/ids.ts";
import { BrandMark } from "./BrandMark.tsx";
import { listDate } from "./format.ts";
import { PlusIcon } from "./icons.tsx";
import { deliveryHref } from "./route.ts";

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

export const Sidebar = ({
	list,
	selectedId,
	onNew,
	onSelect,
}: {
	list: DeliveryList;
	selectedId: DeliveryId | null;
	onNew: () => void;
	onSelect: (id: DeliveryId) => void;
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
		</aside>
	);
};
