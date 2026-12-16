import type { DeliveryId } from "@pupa/contract/ids.ts";
import {
	type CreatedInvite,
	Email,
	invitePagePath,
} from "@pupa/contract/web-api.ts";
import { type FormEvent, useId, useState } from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyField } from "../../CopyField.tsx";
import { Dialog } from "../../Dialog.tsx";
import { fullTimestamp, listDate } from "../../format.ts";
import { MailOffIcon } from "../../icons.tsx";

const inviteErrorText = (error: ClientError, email: string) => {
	if (isApiError(error, "invite_not_usable")) {
		return `${email} 已经是这个交付的成员了。`;
	}
	if (isApiError(error, "forbidden")) {
		return "请联系交付所有者邀请。有服务器 Agent 时，仅管理员可邀请。";
	}
	if (isApiError(error, "invalid_request")) return "请输入有效的邮箱地址。";
	return errorText(error);
};

const InviteForm = ({
	deliveryId,
	onCreated,
	onClose,
}: {
	deliveryId: DeliveryId;
	onCreated: (invite: CreatedInvite) => void;
	onClose: () => void;
}) => {
	const id = useId();
	const [email, setEmail] = useState("");
	const [pending, setPending] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!Email.safeParse(email).success) {
			setProblem("请输入有效的邮箱地址。");
			return;
		}
		setPending(true);
		setProblem(null);
		const result = await api.createInvite(deliveryId, { email });
		setPending(false);
		if (result.ok) onCreated(result.value);
		else setProblem(inviteErrorText(result.error, email.trim()));
	};

	return (
		<form className="form" noValidate onSubmit={submit}>
			<div className="field">
				<label className="field-label" htmlFor={`${id}-input`}>
					邮箱
				</label>
				<input
					id={`${id}-input`}
					className="input"
					type="email"
					value={email}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					aria-invalid={problem !== null}
					aria-describedby={`${id}-email`}
					onChange={(event) => {
						setEmail(event.target.value);
						setProblem(null);
					}}
				/>
				<span
					id={`${id}-email`}
					className={problem === null ? "hint-inline" : "field-error"}
					role={problem === null ? undefined : "alert"}
				>
					{problem === null ? (
						<>
							<MailOffIcon />
							<span>仅生成链接，不发邮件</span>
						</>
					) : (
						problem
					)}
				</span>
			</div>
			<div className="dialog-actions">
				<button type="button" className="button" onClick={onClose}>
					取消
				</button>
				<button
					type="submit"
					className="button button-primary"
					disabled={email.trim() === "" || pending}
				>
					{pending ? "正在生成…" : "生成邀请链接"}
				</button>
			</div>
		</form>
	);
};

const InviteLink = ({
	invite,
	onAnother,
	onClose,
}: {
	invite: CreatedInvite;
	onAnother: () => void;
	onClose: () => void;
}) => (
	<div className="form">
		<CopyField
			label="邀请链接"
			value={new URL(
				invitePagePath(invite.token),
				window.location.origin,
			).toString()}
			copyLabel="复制邀请链接"
		/>
		<p className="invite-note">
			请转发给 <strong>{invite.email}</strong>，仅限该邮箱在{" "}
			<time dateTime={invite.expiresAt} title={fullTimestamp(invite.expiresAt)}>
				{listDate(invite.expiresAt, new Date())}
			</time>{" "}
			前使用一次。
		</p>
		<div className="dialog-actions">
			<button type="button" className="button" onClick={onAnother}>
				再邀请一位
			</button>
			<button type="button" className="button button-primary" onClick={onClose}>
				完成
			</button>
		</div>
	</div>
);

export const InviteDialog = ({
	deliveryId,
	onClose,
}: {
	deliveryId: DeliveryId;
	onClose: () => void;
}) => {
	const [created, setCreated] = useState<CreatedInvite | null>(null);
	return (
		<Dialog title="邀请成员" onClose={onClose}>
			{created === null ? (
				<InviteForm
					deliveryId={deliveryId}
					onCreated={setCreated}
					onClose={onClose}
				/>
			) : (
				<InviteLink
					invite={created}
					onAnother={() => setCreated(null)}
					onClose={onClose}
				/>
			)}
		</Dialog>
	);
};
