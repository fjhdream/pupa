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
			<p data-copy="permission">
				{t(
					`所有成员（含以后加入者）都能在此机执行命令，消耗你的 ${quota} 额度。`,
					`All current and future members can run commands on this machine and use your ${quota} quota.`,
				)}
			</p>
			<label className="consent-check">
				<input
					type="checkbox"
					checked={consented}
					onChange={(event) => onConsent(event.target.checked)}
				/>
				<span>
					{t(
						`我同意交付里的所有人让它在「${label}」上运行命令`,
						`I allow everyone in this delivery to have the agent run commands on “${label}”.`,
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
			return (
				<p className="field-hint">
					{t("正在载入你的机器…", "Loading your machines…")}
				</p>
			);
		case "failed":
			return (
				<p className="field-error" role="alert">
					{t("没能载入你的机器：", "Couldn’t load your machines. ")}
					{errorText(machines.error)}
				</p>
			);
		case "ready":
			return (
				<div className="choice-empty">
					<p data-copy="permission">
						{canUseServer
							? t(
									"仅 Claude Code 可用服务器，此程序需使用自己的机器。",
									"Only Claude Code runs on the server. Use your machine for this program.",
								)
							: t(
									"你没有在服务器上运行 Agent 的权限，请添加自己的机器。",
									"You can’t run agents on the server. Add your own machine.",
								)}
					</p>
					<button
						type="button"
						className="button button-small"
						onClick={onOpenMachines}
					>
						<LaptopIcon />
						{t("打开我的机器", "Open My machines")}
					</button>
				</div>
			);
		default: {
			const _exhaustive: never = machines;
			return _exhaustive;
		}
	}
}
