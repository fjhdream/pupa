import { errorText } from "../../api.ts";
import { t } from "../../i18n.ts";
import { LaptopIcon } from "../../icons.tsx";
import type { MachinesState } from "./machines.ts";

export function MachineConsent({
	label,
	quota,
	consented,
	onConsent,
}: {
	label: string;
	quota: string;
	consented: boolean;
	onConsent: (consented: boolean) => void;
}) {
	return (
		<div className="consent">
			<label className="consent-check">
				<input
					type="checkbox"
					checked={consented}
					onChange={(event) => onConsent(event.target.checked)}
				/>
				<span>
					{t(
						`同意现有及后续成员在「${label}」上运行命令，消耗我的 ${quota} 额度`,
						`Let all current and future members run commands on “${label}” with my ${quota} quota.`,
					)}
				</span>
			</label>
		</div>
	);
}

export function NoPlacement({
	canUseServer,
	machines,
	onOpenMachines,
}: {
	canUseServer: boolean;
	machines: MachinesState;
	onOpenMachines: () => void;
}) {
	switch (machines.kind) {
		case "loading":
			return <p className="field-hint">{t("载入中…", "Loading…")}</p>;
		case "failed":
			return (
				<p className="field-error" role="alert">
					{t("机器载入失败：", "Couldn’t load machines. ")}
					{errorText(machines.error)}
				</p>
			);
		case "ready":
			return (
				<div className="choice-empty">
					<p data-copy="permission">
						{canUseServer
							? t(
									"服务器仅支持 Claude Code，请用自己的机器。",
									"The server runs only Claude Code. Use your own machine.",
								)
							: t(
									"无权使用服务器，请添加自己的机器。",
									"No server access. Add your own machine.",
								)}
					</p>
					<button
						type="button"
						className="button button-small"
						onClick={onOpenMachines}
					>
						<LaptopIcon />
						{t("我的机器", "My machines")}
					</button>
				</div>
			);
		default: {
			const _exhaustive: never = machines;
			return _exhaustive;
		}
	}
}
