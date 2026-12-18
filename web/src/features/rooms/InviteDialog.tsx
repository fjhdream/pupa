import type { DeliveryId } from "@pupa/contract/ids.ts";
import {
	type CreatedInvite,
	type Delivery,
	Email,
	invitePagePath,
} from "@pupa/contract/web-api.ts";
import { type FormEvent, useId, useState } from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyField } from "../../CopyField.tsx";
import { Dialog } from "../../Dialog.tsx";
import { fullTimestamp } from "../../format.ts";
import { t } from "../../i18n.ts";
import { MailOffIcon } from "../../icons.tsx";

type InviteProblem = "invalid" | { error: ClientError; email: string };
const inviteErrorText = (problem: InviteProblem) => {
	if (problem === "invalid" || isApiError(problem.error, "invalid_request")) {
		return t("请输入有效的邮箱地址。", "Enter a valid email address.");
	}
	const { error, email } = problem;
	if (isApiError(error, "invite_not_usable")) {
		return t(
			`${email} 已经是这个交付的成员了。`,
			`${email} is already a member of this delivery.`,
		);
	}
	if (isApiError(error, "forbidden")) {
		return t(
			"请联系交付所有者邀请。有服务器 Agent 时，邀请人须有运行权限。",
			"Ask the delivery owner for an invite. If the delivery has a server agent, the inviter needs permission to run server agents.",
		);
	}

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
	const [problem, setProblem] = useState<InviteProblem | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!Email.safeParse(email).success) {
			setProblem("invalid");
			return;
		}
		setPending(true);
		setProblem(null);
		const result = await api.createInvite(deliveryId, { email });
		setPending(false);
		if (result.ok) onCreated(result.value);
		else setProblem({ error: result.error, email: email.trim() });
	};

	return (
		<form className="form" noValidate onSubmit={submit}>
			<div className="field">
				<label className="field-label" htmlFor={`${id}-input`}>
					{t("邮箱", "Email")}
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
							<span>
								{t(
									"仅生成链接，不发邮件",
									"Creates a link without sending email",
								)}
							</span>
						</>
					) : (
						inviteErrorText(problem)
					)}
				</span>
			</div>
			<div className="dialog-actions">
				<button type="button" className="button" onClick={onClose}>
					{t("取消", "Cancel")}
				</button>
				<button
					type="submit"
					className="button button-primary"
					disabled={email.trim() === "" || pending}
				>
					{pending
						? t("正在生成…", "Creating…")
						: t("生成邀请链接", "Create invite link")}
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
			label={t("邀请链接", "Invite link")}
			value={new URL(
				invitePagePath(invite.token),
				window.location.origin,
			).toString()}
			copyLabel={t("复制邀请链接", "Copy invite link")}
		/>
		<p className="invite-note">
			{t("请转发给 ", "Forward to ")}
			<strong>{invite.email}</strong>
			{t(
				"，仅限该邮箱在 ",
				". Only this address can use the link once before ",
			)}
			<time dateTime={invite.expiresAt}>{fullTimestamp(invite.expiresAt)}</time>
			{t(" 前使用一次。", ".")}
		</p>
		<div className="dialog-actions">
			<button type="button" className="button" onClick={onAnother}>
				{t("再邀请一位", "Invite another member")}
			</button>
			<button type="button" className="button button-primary" onClick={onClose}>
				{t("完成", "Done")}
			</button>
		</div>
	</div>
);

export const InviteDialog = ({
	delivery,
	onClose,
}: {
	delivery: Delivery;
	onClose: () => void;
}) => {
	const [created, setCreated] = useState<CreatedInvite | null>(null);
	return (
		<Dialog
			title={t(
				`邀请成员加入交付「${delivery.title}」`,
				`Invite members to “${delivery.title}”`,
			)}
			onClose={onClose}
		>
			{created === null ? (
				<InviteForm
					deliveryId={delivery.id}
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
