import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import { openingFocus } from "@pupa/contract/context.ts";
import type { OrgId } from "@pupa/contract/ids.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { type FormEvent, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";

export const NewDeliveryDialog = ({
	orgId,
	onClose,
	onCreated,
}: {
	orgId: OrgId;
	onClose: () => void;
	onCreated: (delivery: Delivery) => void;
}) => {
	const [title, setTitle] = useState("");
	const [brief, setBrief] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const titleBlank = blankAsEmpty(title) === "";
	const step = titleBlank ? "" : openingFocus({ title, brief });

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (titleBlank || pending) return;
		setPending(true);
		setError(null);
		const result = await api.createOrgDelivery(orgId, {
			title,
			brief,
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
						placeholder="例如：Q3 产品发布方案 / 官网暗色模式改版"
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
				{error !== null && (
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
						disabled={titleBlank || pending}
					>
						{pending ? "正在创建…" : "创建交付"}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
