import { OrgName } from "@pupa/contract/orgs.ts";
import type { Org } from "@pupa/contract/web-api.ts";
import { type FormEvent, useState } from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";

function createErrorText(error: ClientError) {
	return isApiError(error, "too_many_attempts")
		? t(
				"创建团队的请求太多了，请稍后再试。",
				"Too many requests to create a team. Try again later.",
			)
		: errorText(error);
}

export const NewOrgDialog = ({
	onClose,
	onCreated,
}: {
	onClose: () => void;
	onCreated: (org: Org, active: boolean) => void;
}) => {
	const [name, setName] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (pending || !OrgName.safeParse(name).success) return;
		const form = event.currentTarget;
		setPending(true);
		setError(null);
		const result = await api.createOrg({ name });
		if (result.ok) {
			onCreated(result.value, form.isConnected);
			return;
		}
		setPending(false);
		setError(result.error);
	};

	return (
		<Dialog
			busy={pending}
			title={t("创建团队", "Create team")}
			onClose={onClose}
		>
			<form className="form" onSubmit={submit}>
				<label className="field">
					<span className="field-label">{t("团队名称", "Team name")}</span>
					<input
						className="input"
						readOnly={pending}
						value={name}
						maxLength={60}
						required
						onChange={(event) => setName(event.target.value)}
					/>
				</label>
				{error !== null && (
					<p className="form-error" role="alert">
						{createErrorText(error)}
					</p>
				)}
				<div className="dialog-actions">
					<button
						type="button"
						className="button"
						disabled={pending}
						onClick={onClose}
					>
						{t("取消", "Cancel")}
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={name.trim() === "" || pending}
					>
						{pending
							? t("正在创建…", "Creating…")
							: t("创建团队", "Create team")}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
