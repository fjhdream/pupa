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

export const UserPlusIcon = () => (
	<Icon>
		<circle cx="6.5" cy="5.5" r="2.5" />
		<path d="M2 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M13 5v4.5M10.75 7.25h4.5" />
	</Icon>
);

export const LaptopIcon = () => (
	<Icon>
		<rect x="2.75" y="3" width="10.5" height="7.5" rx="1.25" />
		<path d="M1.25 13h13.5" />
	</Icon>
);

export const TerminalIcon = () => (
	<Icon>
		<rect x="2.5" y="3" width="11" height="10" rx="1.5" />
		<path d="m5 7 2 1.5L5 10M8.5 10h2.5" />
	</Icon>
);

export const ServerIcon = () => (
	<Icon>
		<rect x="2.5" y="2.5" width="11" height="4.5" rx="1.25" />
		<rect x="2.5" y="9" width="11" height="4.5" rx="1.25" />
		<path d="M5 4.75h.01M5 11.25h.01" />
	</Icon>
);

export const SignOutIcon = () => (
	<Icon>
		<path d="M6.5 2.5h-3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3M10.5 5l3 3-3 3M13.5 8h-7" />
	</Icon>
);

export const CopyIcon = () => (
	<Icon>
		<rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
		<path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
	</Icon>
);

export const KeyIcon = () => (
	<Icon>
		<circle cx="5.5" cy="10.5" r="3" />
		<path d="M7.6 8.4 13.5 2.5M11.25 4.75l1.75 1.75M9.75 6.25l1.25 1.25" />
	</Icon>
);

export const UsersIcon = () => (
	<Icon>
		<circle cx="6" cy="5.5" r="2.5" />
		<path d="M1.75 13.5c0-2.5 1.9-4 4.25-4s4.25 1.5 4.25 4M10.5 3.25a2.5 2.5 0 0 1 0 4.5M12.25 9.75c1.25.6 2 1.9 2 3.75" />
	</Icon>
);

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
