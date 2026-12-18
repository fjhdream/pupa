import { t } from "./i18n.ts";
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
				t("下载", "Download") +
				" " +
				name +
				(version === undefined ? "" : ` v${version}`)
			}
		>
			<DownloadIcon />
			{t("下载", "Download")}
		</a>
	);
}
