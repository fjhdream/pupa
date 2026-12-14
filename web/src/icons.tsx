import sprite from "./icons.svg?no-inline";

const icon =
	(name: string) =>
	({ className }: { className?: string }) => (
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
			<use href={`${sprite}#${name}`} />
		</svg>
	);

export const PlusIcon = icon("plus");
export const SendIcon = icon("send");
export const CheckIcon = icon("check");
export const CrossIcon = icon("cross");
export const StopIcon = icon("stop");
export const ChevronIcon = icon("chevron");
export const MenuIcon = icon("menu");
export const ArrowDownIcon = icon("arrow-down");
export const GaugeIcon = icon("gauge");
export const BoltIcon = icon("bolt");
export const BracketsIcon = icon("brackets");
export const UserPlusIcon = icon("user-plus");
export const LaptopIcon = icon("laptop");
export const MonitorIcon = icon("monitor");
export const SunIcon = icon("sun");
export const MoonIcon = icon("moon");
export const PaletteIcon = icon("palette");
export const TerminalIcon = icon("terminal");
export const ServerIcon = icon("server");
export const SignOutIcon = icon("sign-out");
export const CopyIcon = icon("copy");
export const KeyIcon = icon("key");
export const UsersIcon = icon("users");
export const PencilIcon = icon("pencil");
export const DocumentIcon = icon("document");
export const FlagIcon = icon("flag");
export const TargetIcon = icon("target");
export const BanIcon = icon("ban");
export const LockIcon = icon("lock");
export const HelpIcon = icon("help");
export const ChatIcon = icon("chat");
export const InfoIcon = icon("info");
export const AlertIcon = icon("alert");
export const DownloadIcon = icon("download");
export const UserCheckIcon = icon("user-check");
export const RefreshIcon = icon("refresh");
export const RepeatIcon = icon("repeat");
export const MailOffIcon = icon("mail-off");
export const EyeIcon = icon("eye");
export const BotIcon = icon("bot");
export const BotPlusIcon = icon("bot-plus");
export const DotIcon = icon("dot");
export const RetryIcon = icon("retry");
export const ImageIcon = icon("image");
export const UploadIcon = icon("upload");
export const FolderIcon = icon("folder");
export const LayersIcon = icon("layers");

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
