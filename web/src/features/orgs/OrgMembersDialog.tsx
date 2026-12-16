import type { OrgId } from "@pupa/contract/ids.ts";
import {
	type Caller,
	inviteAction,
	may,
	mayInviteSomeone,
	OrgRole,
} from "@pupa/contract/orgs.ts";
import {
	type CreatedOrgInvite,
	Email,
	type Org,
	type OrgMember,
	orgInvitePagePath,
	type User,
} from "@pupa/contract/web-api.ts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { Avatar } from "../../Avatar.tsx";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyField } from "../../CopyField.tsx";
import { Dialog } from "../../Dialog.tsx";
import { fullTimestamp, listDate } from "../../format.ts";
import { MailOffIcon, UserPlusIcon } from "../../icons.tsx";
import { orgRoleLabels } from "../../labels.ts";

type MembersLoad =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; members: readonly OrgMember[] };

const invitedRoles: readonly OrgRole[] = ["member", "admin", "owner"];

type Step =
	| { kind: "list" }
	| { kind: "inviting" }
	| { kind: "invited"; invite: CreatedOrgInvite };

const loadErrorText = (error: ClientError) =>
	isApiError(error, "not_found")
		? "找不到这个团队，或者你已经不是它的成员。"
		: errorText(error);

const inviteErrorText = (error: ClientError, email: string) => {
	if (isApiError(error, "invite_not_usable")) {
		return `${email} 已经是这个团队的成员了。`;
	}
	if (isApiError(error, "forbidden")) {
		return "你现在不能邀请别人加入团队。只有所有者和管理员能邀请，只有所有者能邀请所有者。";
	}
	if (isApiError(error, "invalid_request")) return "请输入有效的邮箱地址。";
	return errorText(error);
};

const MemberRow = ({ member, isMe }: { member: OrgMember; isMe: boolean }) => (
	<li className="machine user-row">
		<div className="machine-main">
			<Avatar member={{ kind: "human", displayName: member.displayName }} />
			<span className="machine-text">
				<span className="machine-name">
					{member.displayName}
					{isMe && <span className="member-row-me">（你）</span>}
				</span>
				<span className="machine-meta">
					<span className="user-email">{member.email}</span>
				</span>
			</span>
			<span className="badge badge-owner">{orgRoleLabels[member.role]}</span>
		</div>
	</li>
);

const InviteForm = ({
	orgId,
	roles,
	onCreated,
	onCancel,
}: {
	orgId: OrgId;
	roles: readonly OrgRole[];
	onCreated: (invite: CreatedOrgInvite) => void;
	onCancel: () => void;
}) => {
	const id = useId();
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<OrgRole>("member");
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
		const result = await api.createOrgInvite(orgId, { email, role });
		setPending(false);
		if (result.ok) onCreated(result.value);
		else setProblem(inviteErrorText(result.error, email.trim()));
	};

	return (
		<form className="form" noValidate onSubmit={submit}>
			<div className="field">
				<label className="field-label" htmlFor={`${id}-email`}>
					邮箱
				</label>
				<input
					id={`${id}-email`}
					className="input"
					type="email"
					value={email}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					aria-invalid={problem !== null}
					aria-describedby={`${id}-email-hint`}
					onChange={(event) => {
						setEmail(event.target.value);
						setProblem(null);
					}}
				/>
				<span
					id={`${id}-email-hint`}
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
			<label className="field">
				<span className="field-label">角色</span>
				<select
					className="input"
					value={role}
					aria-describedby={`${id}-role-hint`}
					onChange={(event) => {
						const chosen = OrgRole.safeParse(event.target.value);
						if (chosen.success) setRole(chosen.data);
					}}
				>
					{roles.map((option) => (
						<option key={option} value={option}>
							{orgRoleLabels[option]}
						</option>
					))}
				</select>
				<span id={`${id}-role-hint`} className="field-hint">
					仅所有者可邀请新所有者，管理员可邀请其他角色。
				</span>
			</label>
			<div className="dialog-actions">
				<button type="button" className="button" onClick={onCancel}>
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
	onDone,
}: {
	invite: CreatedOrgInvite;
	onAnother: () => void;
	onDone: () => void;
}) => (
	<div className="form">
		<CopyField
			label="邀请链接"
			value={new URL(
				orgInvitePagePath(invite.token),
				window.location.origin,
			).toString()}
			copyLabel="复制邀请链接"
		/>
		<p className="invite-note">
			请转发给 <strong>{invite.email}</strong>，仅限该邮箱在{" "}
			<time dateTime={invite.expiresAt} title={fullTimestamp(invite.expiresAt)}>
				{listDate(invite.expiresAt, new Date())}
			</time>{" "}
			前使用一次，加入后为
			{orgRoleLabels[invite.role]}。
		</p>
		<div className="dialog-actions">
			<button type="button" className="button" onClick={onAnother}>
				再邀请一位
			</button>
			<button type="button" className="button button-primary" onClick={onDone}>
				完成
			</button>
		</div>
	</div>
);

const Members = ({
	me,
	org,
	load,
	onInvite,
	onClose,
}: {
	me: User;
	org: Org;
	load: MembersLoad;
	onInvite: (() => void) | null;
	onClose: () => void;
}) => {
	const body = (() => {
		switch (load.kind) {
			case "loading":
				return <p className="field-hint">正在载入成员…</p>;
			case "failed":
				return (
					<p className="form-error" role="alert">
						没能载入成员：{loadErrorText(load.error)}
					</p>
				);
			case "ready":
				return (
					<ul className="machines" aria-label="团队成员">
						{load.members.map((member) => (
							<MemberRow
								key={member.id}
								member={member}
								isMe={member.id === me.id}
							/>
						))}
					</ul>
				);
			default: {
				const _exhaustive: never = load;
				return _exhaustive;
			}
		}
	})();
	return (
		<div className="form">
			<p className="dialog-lead">
				「{org.name}」的成员可新建交付，仅参与者可查看。
			</p>
			{body}
			<div className="dialog-actions">
				{onInvite !== null && (
					<button type="button" className="button" onClick={onInvite}>
						<UserPlusIcon />
						邀请加入团队
					</button>
				)}
				<button
					type="button"
					className="button button-primary"
					onClick={onClose}
				>
					完成
				</button>
			</div>
		</div>
	);
};

export const OrgMembersDialog = ({
	me,
	org,
	caller,
	onClose,
}: {
	me: User;
	org: Org;
	caller: Caller;
	onClose: () => void;
}) => {
	const [load, setLoad] = useState<MembersLoad>({ kind: "loading" });
	const [step, setStep] = useState<Step>({ kind: "list" });
	const fetchMembers = useCallback(async () => {
		const result = await api.orgMembers(org.id);
		setLoad(
			result.ok
				? { kind: "ready", members: result.value.members }
				: { kind: "failed", error: result.error },
		);
	}, [org.id]);
	useEffect(() => {
		void fetchMembers();
	}, [fetchMembers]);
	const invite = () => setStep({ kind: "inviting" });
	const list = () => setStep({ kind: "list" });

	const content = (() => {
		switch (step.kind) {
			case "list":
				return (
					<Members
						me={me}
						org={org}
						load={load}
						onInvite={mayInviteSomeone(caller) ? invite : null}
						onClose={onClose}
					/>
				);
			case "inviting":
				return (
					<InviteForm
						orgId={org.id}
						roles={invitedRoles.filter((role) =>
							may(inviteAction(role), caller),
						)}
						onCreated={(created) =>
							setStep({ kind: "invited", invite: created })
						}
						onCancel={list}
					/>
				);
			case "invited":
				return (
					<InviteLink invite={step.invite} onAnother={invite} onDone={list} />
				);
			default: {
				const _exhaustive: never = step;
				return _exhaustive;
			}
		}
	})();

	return (
		<Dialog
			title={step.kind === "list" ? "团队成员" : "邀请加入团队"}
			onClose={onClose}
		>
			{content}
		</Dialog>
	);
};
