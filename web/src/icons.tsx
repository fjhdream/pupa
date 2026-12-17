import sprite from "./icons.svg?no-inline";
import "./icon-motion.css";

// Layered drawings use a 24-unit grid and keep the same 1px stroke at 16px.
const icon = (name: string, ...layers: string[]) => {
	const grid = layers.length ? 24 : 16;
	const drawing = layers.length ? (
		layers.map((layer) => (
			<use
				key={layer}
				className={`ink-${layer}`}
				href={`${sprite}#${name}-${layer}`}
			/>
		))
	) : (
		<use href={`${sprite}#${name}`} />
	);
	return ({ className }: { className?: string }) => (
		<svg
			className={className === undefined ? "icon" : `icon ${className}`}
			viewBox={`0 0 ${grid} ${grid}`}
			width="16"
			height="16"
			fill="none"
			stroke="currentColor"
			strokeWidth={grid / 16}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{drawing}
		</svg>
	);
};

export const PlusIcon = icon("plus");
export const SendIcon = icon("send", "plane");
export const CheckIcon = icon("check");
export const CrossIcon = icon("cross");
export const StopIcon = icon("stop");
export const ChevronIcon = icon("chevron");
export const MenuIcon = icon("menu");
export const ArrowDownIcon = icon("arrow-down");
export const GaugeIcon = icon("gauge");
export const BoltIcon = icon("bolt");
export const BracketsIcon = icon("brackets");
export const PersonIcon = icon("person", "base");
export const AgentIcon = icon("agent", "base");
export const ModelIcon = icon("model", "base");
export const UserPlusIcon = icon("invite", "base", "badge");
export const LaptopIcon = icon("computer", "screen", "base");
export const MonitorIcon = icon("monitor");
export const SunIcon = icon("sun");
export const MoonIcon = icon("moon");
export const PaletteIcon = icon("palette");
export const ServerIcon = icon("server");
export const SignOutIcon = icon("sign-out");
export const CopyIcon = icon("copy", "original", "duplicate");
export const KeyIcon = icon("key");
export const UsersIcon = icon("members", "nod", "base", "nod-next");
export const PencilIcon = icon("revise", "pen", "draw");
export const DocumentIcon = icon("document", "base", "draw", "next");
export const FlagIcon = icon("step", "flag");
export const TargetIcon = icon("goal", "base", "arrow");
export const BanIcon = icon("ban");
export const DecisionIcon = icon("decision", "base", "draw");
export const AskIcon = icon("ask", "base", "draw", "point");
export const InfoIcon = icon("info");
export const AlertIcon = icon("alert");
export const DownloadIcon = icon("download", "base", "down");
export const UserCheckIcon = icon("user-check");
export const RepeatIcon = icon("repeat");
export const MailOffIcon = icon("mail-off");
export const EyeIcon = icon("eye");
export const BotPlusIcon = icon("add-agent", "base", "badge");
export const DotIcon = icon("dot");
export const RetryIcon = icon("retry");
export const ImageIcon = icon("image", "base", "draw", "sun");
export const UploadIcon = icon("upload", "base", "up");
export const FolderIcon = icon("project-folder", "folder", "draw");
export const LayersIcon = icon("layers");
export const LinkIcon = icon("link");
export const ExternalLinkIcon = icon("external-link", "base", "arrow");

export const NewDeliveryIcon = icon("new-delivery", "base", "badge");
export const DraftIcon = icon("draft", "base", "draw", "next");
export const VersionsIcon = icon("versions", "older", "previous", "page");
export const ProofreadIcon = icon("proofread", "base", "scan", "scan-next");
export const ApproveIcon = icon("approve", "stamp", "imprint");
export const DiscussionIcon = icon("discussion", "bubble", "reply");
export const AgreementIcon = icon("agreement", "base", "leaf");
export const RunLogIcon = icon("run-log", "base", "draw", "next", "last");

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
