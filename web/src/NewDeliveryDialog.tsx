import { openingFocus } from "@pupa/contract/context.ts";
import type { OrgId } from "@pupa/contract/ids.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { type FormEvent, useId, useState } from "react";
import { api, type ClientError, errorText } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { useOffers } from "./mode.ts";

export const NewDeliveryDialog = ({
	orgId,
	canChooseWorkspace,
	onClose,
	onCreated,
}: {
	orgId: OrgId;
	canChooseWorkspace: boolean;
	onClose: () => void;
	onCreated: (delivery: Delivery) => void;
}) => {
	const id = useId();
	const offers = useOffers();
	const [title, setTitle] = useState("");
	const [brief, setBrief] = useState("");
	const [workspaceDir, setWorkspaceDir] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const workspaceRejected =
		error?.kind === "api" && error.code === "workspace_not_a_directory";
	const namedDirectory =
		canChooseWorkspace && workspaceDir.trim() !== "" ? workspaceDir : null;
	const step =
		title.trim() === ""
			? ""
			: openingFocus({ title, brief, workspaceDir: namedDirectory });

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setPending(true);
		setError(null);
		const result = await api.createOrgDelivery(orgId, {
			title,
			brief,
			workspaceDir: namedDirectory,
		});
		setPending(false);
		if (result.ok) onCreated(result.value);
		else setError(result.error);
	};

	return (
		<Dialog title="新建交付" onClose={onClose}>
			<form className="form" onSubmit={submit}>
				<label className="field">
					<span className="field-label">标题</span>
					<input
						className="input"
						value={title}
						maxLength={120}
						required
						placeholder="例如：给官网加上暗色模式"
						onChange={(event) => setTitle(event.target.value)}
					/>
				</label>
				<label className="field">
					<span className="field-label">
						交付说明 <span className="field-optional">可选</span>
					</span>
					<textarea
						className="input"
						rows={4}
						value={brief}
						maxLength={4000}
						placeholder="要交付什么、怎样算完成。Agent 每次工作前都会读到它。"
						onChange={(event) => setBrief(event.target.value)}
					/>
				</label>
				{canChooseWorkspace && (
					<label className="field">
						<span className="field-label">
							工作目录 <span className="field-optional">可选</span>
						</span>
						<input
							className="input input-mono"
							value={workspaceDir}
							placeholder="/Users/you/projects/app"
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
							aria-invalid={workspaceRejected}
							aria-describedby={`${id}-workspace`}
							onChange={(event) => setWorkspaceDir(event.target.value)}
						/>
						<span
							id={`${id}-workspace`}
							className={workspaceRejected ? "field-error" : "field-hint"}
						>
							{workspaceRejected
								? errorText(error)
								: offers.otherComputers
									? "填写已存在目录的绝对路径。你连着的电脑上的目录也可以。留空则在服务器上新建一个空目录。Agent 在这个目录里工作。放在一台机器上时，这个目录要在那台电脑上。"
									: "填写这台电脑上已存在目录的绝对路径。留空则新建一个空目录。Agent 在这个目录里工作。"}
						</span>
					</label>
				)}
				{error !== null && !workspaceRejected && (
					<p className="form-error" role="alert">
						{errorText(error)}
					</p>
				)}
				{step !== "" && (
					<p className="opening-focus" aria-live="polite">
						<span className="context-kicker">眼前这一步</span>
						<span className="opening-focus-text">{step}</span>
					</p>
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						取消
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={title.trim() === "" || pending}
					>
						{pending ? "正在创建…" : "创建交付"}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
