import { OrgName } from "@pupa/contract/orgs.ts";
import type { Org } from "@pupa/contract/web-api.ts";
import { type FormEvent, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";

export const NewOrgDialog = ({
	onClose,
	onCreated,
}: {
	onClose: () => void;
	onCreated: (org: Org) => Promise<void>;
}) => {
	const [name, setName] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!OrgName.safeParse(name).success) return;
		setPending(true);
		setError(null);
		const result = await api.createOrg({ name });
		if (result.ok) {
			await onCreated(result.value);
			return;
		}
		setPending(false);
		setError(result.error);
	};

	return (
		<Dialog title="创建团队" onClose={onClose}>
			<form className="form" onSubmit={submit}>
				<p className="dialog-lead">
					团队有自己的交付和成员。创建后你是它的所有者，可以邀请别人加入。
				</p>
				<label className="field">
					<span className="field-label">团队名称</span>
					<input
						className="input"
						value={name}
						maxLength={60}
						required
						placeholder="例如：设计组"
						onChange={(event) => setName(event.target.value)}
					/>
				</label>
				{error !== null && (
					<p className="form-error" role="alert">
						{errorText(error)}
					</p>
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						取消
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={name.trim() === "" || pending}
					>
						{pending ? "正在创建…" : "创建团队"}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
