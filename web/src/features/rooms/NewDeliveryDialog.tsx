import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import { openingFocus } from "@pupa/contract/context.ts";
import type { OrgId } from "@pupa/contract/ids.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { type FormEvent, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";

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
		<Dialog title={t("新建交付", "New delivery")} onClose={onClose}>
			<form className="form" onSubmit={submit}>
				<label className="field">
					<span className="field-label">{t("标题", "Title")}</span>
					<input
						className="input"
						value={title}
						maxLength={120}
						required
						onChange={(event) => setTitle(event.target.value)}
					/>
				</label>
				<label className="field">
					<span className="field-label">
						{t("交付说明", "Delivery brief")}{" "}
						<span className="field-optional">{t("可选", "Optional")}</span>
					</span>
					<textarea
						className="input"
						rows={3}
						value={brief}
						maxLength={4000}
						placeholder={t("Agent 每次运行前都会读到", "Agents read this")}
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
						<span className="context-kicker">
							{t("眼前这一步", "Current focus")}
						</span>
						<span className="opening-focus-text">{step}</span>
					</p>
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						{t("取消", "Cancel")}
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={titleBlank || pending}
					>
						{pending
							? t("正在创建…", "Creating…")
							: t("创建交付", "Create delivery")}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
