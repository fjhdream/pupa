import type { ReactNode } from "react";

const Icon = ({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}) => (
	<svg
		className={className === undefined ? "icon" : `icon ${className}`}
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

export const ChevronIcon = ({ className }: { className?: string }) => (
	<Icon className={className}>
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

export const GaugeIcon = () => (
	<Icon>
		<path d="M3.2 11a4.8 4.8 0 1 1 9.6 0" />
		<path d="M8 11 10.6 7.2" />
	</Icon>
);

export const BoltIcon = () => (
	<Icon>
		<path d="M9.2 2.5 4.5 9h3.2L6.8 13.5 11.5 7H8.3z" />
	</Icon>
);

export const BracketsIcon = () => (
	<Icon>
		<path d="M6 4.5 3.5 8 6 11.5M10 4.5 12.5 8 10 11.5" />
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

export const MonitorIcon = () => (
	<Icon>
		<rect x="2" y="2.75" width="12" height="8.5" rx="1.5" />
		<path d="M6 13.5h4M8 11.25v2.25" />
	</Icon>
);

export const SunIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="2.75" />
		<path d="M8 1.5v1.25M8 13.25v1.25M1.5 8h1.25M13.25 8h1.25M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9" />
	</Icon>
);

export const MoonIcon = () => (
	<Icon>
		<path d="M13.25 9.6A5.5 5.5 0 1 1 6.4 2.75a4.5 4.5 0 0 0 6.85 6.85Z" />
	</Icon>
);

export const PaletteIcon = () => (
	<Icon>
		<path d="M8 1.75a6.25 6.25 0 0 0 0 12.5c.85 0 1.4-.55 1.4-1.3 0-.4-.15-.7-.4-1-.25-.3-.4-.6-.4-1 0-.75.6-1.3 1.35-1.3h1.5a2.8 2.8 0 0 0 2.8-2.8c0-2.85-2.8-5.1-6.25-5.1Z" />
		<g fill="currentColor" stroke="none">
			<circle cx="4.9" cy="7.6" r=".95" />
			<circle cx="6.6" cy="4.6" r=".95" />
			<circle cx="10" cy="4.7" r=".95" />
		</g>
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

export const PencilIcon = () => (
	<Icon>
		<path d="M10.2 2.6 13.4 5.8 5.6 13.6H2.4v-3.2z" />
		<path d="m8.6 4.2 3.2 3.2" />
	</Icon>
);

export const DocumentIcon = () => (
	<Icon>
		<path d="M4.5 2.25h4.75L12.5 5.5v7.75a.75.75 0 0 1-.75.75h-7a.75.75 0 0 1-.75-.75v-10A.75.75 0 0 1 4.75 2.25z" />
		<path d="M9.25 2.4v3.1h3.1" />
	</Icon>
);

export const FlagIcon = () => (
	<Icon>
		<path d="M4 13.5V2.75" />
		<path d="M4 3.25h7.75L10.2 5.6l1.55 2.35H4" />
	</Icon>
);

export const TargetIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="5.25" />
		<circle cx="8" cy="8" r="1.6" />
	</Icon>
);

export const BanIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="5.25" />
		<path d="m4.6 4.6 6.8 6.8" />
	</Icon>
);

export const LockIcon = () => (
	<Icon>
		<rect x="3.5" y="7" width="9" height="6.25" rx="1.25" />
		<path d="M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" />
	</Icon>
);

export const HelpIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="5.25" />
		<path d="M6.3 6.4a1.7 1.7 0 1 1 2.4 1.55c-.45.25-.7.65-.7 1.1" />
		<path d="M8 11.4h.01" />
	</Icon>
);

export const ChatIcon = () => (
	<Icon>
		<path d="M3.25 3.75h9.5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H7.2L4.25 13v-2.25h-1a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z" />
	</Icon>
);

export const InfoIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="5.25" />
		<path d="M8 7.2v3.8" />
		<path d="M8 5.15h.01" />
	</Icon>
);

export const AlertIcon = () => (
	<Icon>
		<path d="M8 2.6 14.1 13.4H1.9z" />
		<path d="M8 6.4v3.1" />
		<path d="M8 11.35h.01" />
	</Icon>
);

export const DownloadIcon = () => (
	<Icon>
		<path d="M8 2.5v7" />
		<path d="m5 7 3 3 3-3" />
		<path d="M3.5 13.25h9" />
	</Icon>
);

export const UserCheckIcon = () => (
	<Icon>
		<circle cx="6" cy="5.4" r="2.15" />
		<path d="M2.1 13c.35-2.15 1.9-3.4 3.9-3.4 1 0 1.9.28 2.55.75" />
		<path d="m9.4 10.4 1.45 1.45 2.9-3.15" />
	</Icon>
);

export const RefreshIcon = () => (
	<Icon>
		<path d="M13 8.2A5 5 0 1 1 11.6 4" />
		<path d="M13.2 2.4V5h-2.6" />
	</Icon>
);

export const RepeatIcon = () => (
	<Icon>
		<path d="M3 6.2h7.2A2.6 2.6 0 0 1 12.8 8.8" />
		<path d="M13 9.8H5.8A2.6 2.6 0 0 1 3.2 7.2" />
		<path d="M10.6 4.4 13 6.2 10.6 8" />
		<path d="M5.4 11.6 3 9.8l2.4-1.8" />
	</Icon>
);

export const MailOffIcon = () => (
	<Icon>
		<rect x="2.4" y="3.75" width="11.2" height="8.5" rx="1.25" />
		<path d="m3 4.8 5 3.4 5-3.4" />
		<path d="m3.4 12.4 9.2-9" />
	</Icon>
);

export const EyeIcon = () => (
	<Icon>
		<path d="M1.75 8s2.4-3.5 6.25-3.5S14.25 8 14.25 8s-2.4 3.5-6.25 3.5S1.75 8 1.75 8z" />
		<circle cx="8" cy="8" r="1.6" />
	</Icon>
);

export const BotIcon = () => (
	<Icon>
		<rect x="3" y="5.25" width="10" height="7.25" rx="2" />
		<path d="M8 5.25V3.2" />
		<circle cx="8" cy="2.7" r="0.7" fill="currentColor" stroke="none" />
		<path d="M6.1 8.7h.01M9.9 8.7h.01" />
	</Icon>
);

export const DotIcon = () => (
	<Icon>
		<circle cx="8" cy="8" r="2.2" fill="currentColor" stroke="none" />
	</Icon>
);

export const RetryIcon = () => (
	<Icon>
		<path d="M3.5 7.25A4.6 4.6 0 0 1 12.2 6.1L13.5 4.75V8.5H9.75" />
		<path d="M12.5 8.75A4.6 4.6 0 0 1 3.8 9.9L2.5 11.25V7.5H6.25" />
	</Icon>
);

export const ImageIcon = () => (
	<Icon>
		<rect x="2.5" y="3.5" width="11" height="9" rx="1.4" />
		<path d="m3.5 11 3-3 2 2 1.5-1.5 2.5 2.5" />
		<circle cx="6" cy="6.4" r="0.9" fill="currentColor" stroke="none" />
	</Icon>
);

export const UploadIcon = () => (
	<Icon>
		<path d="M8 9.5v-7" />
		<path d="m5 5.5 3-3 3 3" />
		<path d="M3.5 13.25h9" />
	</Icon>
);

export const FolderIcon = () => (
	<Icon>
		<path d="M2.25 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1z" />
	</Icon>
);

export const LayersIcon = () => (
	<Icon>
		<path d="M8 2.5 13.5 5.5 8 8.5 2.5 5.5z" />
		<path d="m2.5 8.5 5.5 3 5.5-3" />
		<path d="m2.5 11.25 5.5 3 5.5-3" />
	</Icon>
);

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
