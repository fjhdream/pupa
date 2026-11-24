import type { ReactNode } from "react";

const Icon = ({ children }: { children: ReactNode }) => (
	<svg
		className="icon"
		viewBox="0 0 16 16"
		width="16"
		height="16"
		fill="none"
		stroke="currentColor"
		strokeWidth="1.6"
		strokeLinecap="round"
		strokeLinejoin="round"
		aria-hidden="true"
	>
		{children}
	</svg>
);

export const PlusIcon = () => (
	<Icon>
		<path d="M8 3.5v9M3.5 8h9" />
	</Icon>
);

export const SendIcon = () => (
	<Icon>
		<path d="M8 12.5v-9M4 7.5l4-4 4 4" />
	</Icon>
);

export const CheckIcon = () => (
	<Icon>
		<path d="m3.5 8.5 3 3 6-7" />
	</Icon>
);

export const CrossIcon = () => (
	<Icon>
		<path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
	</Icon>
);

export const StopIcon = () => (
	<Icon>
		<rect
			x="4.5"
			y="4.5"
			width="7"
			height="7"
			rx="1.5"
			fill="currentColor"
			stroke="none"
		/>
	</Icon>
);

export const ChevronIcon = () => (
	<Icon>
		<path d="m6 3.5 4.5 4.5L6 12.5" />
	</Icon>
);

export const MenuIcon = () => (
	<Icon>
		<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
	</Icon>
);

export const ArrowDownIcon = () => (
	<Icon>
		<path d="M8 3.5v9M4 8.5l4 4 4-4" />
	</Icon>
);

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
