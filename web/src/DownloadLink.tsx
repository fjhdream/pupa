import { DownloadIcon } from "./icons.tsx";

export function DownloadLink({
	href,
	name,
	version,
	compact = true,
}: {
	href: string;
	name: string;
	version?: number;
	compact?: boolean;
}) {
	return (
		<a
			className={compact ? "button button-small" : "button"}
			href={href}
			download={name}
			aria-label={
				version === undefined ? `下载 ${name}` : `下载 ${name} v${version}`
			}
		>
			<DownloadIcon />
			下载
		</a>
	);
}
