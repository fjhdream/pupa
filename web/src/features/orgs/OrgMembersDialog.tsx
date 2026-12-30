import {
	type Caller,
	inviteAction,
	may,
	type OrgRole,
} from "@pupa/contract/orgs.ts";
import type { Org, OrgMember, User } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "../../Avatar.tsx";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";
import { UserPlusIcon } from "../../icons.tsx";
import { orgRoleLabels } from "../../labels.ts";
import { requestOrder } from "../../request-order.ts";
import { InviteFlow, useInviteRefresh } from "../accounts/index.ts";

type MembersLoad =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; members: readonly OrgMember[] };

const invitedRoles: readonly OrgRole[] = ["member", "admin", "owner"];

const loadErrorText = (error: ClientError) =>
	isApiError(error, "not_found")
		? t(
				"找不到团队，或你已不是成员。",
				"Team not found, or you’re no longer a member.",
			)
		: errorText(error);

const MemberRow = ({ member, isMe }: { member: OrgMember; isMe: boolean }) => (
	<li className="machine user-row">
		<div className="machine-main">
			<Avatar
				member={{
					kind: "human",
					userId: member.id,
					displayName: member.displayName,
				}}
			/>
			<span className="machine-text">
				<span className="machine-name">
					{member.displayName}
					{isMe && (
						<span className="member-row-me">{t("（你）", " (you)")}</span>
					)}
				</span>
				<span className="machine-meta">
					<span className="user-email">{member.email}</span>
				</span>
			</span>
			<span className="badge badge-owner">{orgRoleLabels[member.role]}</span>
		</div>
	</li>
);

const focusInvite = (button: HTMLButtonElement | null) => button?.focus();
const Members = ({
	me,
	org,
	load,
	onInvite,
	onRetry,
	onClose,
}: {
	me: User;
	org: Org;
	load: MembersLoad;
	onInvite: (() => void) | null;
	onRetry: () => void;
	onClose: () => void;
}) => {
	const body = (() => {
		switch (load.kind) {
			case "loading":
				return <p className="field-hint">{t("载入中…", "Loading…")}</p>;
			case "failed":
				return (
					<>
						<p className="form-error" role="alert">
							{t("成员载入失败：", "Couldn’t load members. ")}
							{loadErrorText(load.error)}
						</p>
						<button type="button" className="button" onClick={onRetry}>
							{t("重试", "Retry")}
						</button>
					</>
				);
			case "ready":
				return (
					<ul className="machines" aria-label={t("团队成员", "Team members")}>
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
			<p className="dialog-lead" data-copy="permission">
				{t(
					`「${org.name}」成员可新建交付，仅参与者可见。`,
					`Members of “${org.name}” can create deliveries. Only participants can see them.`,
				)}
			</p>
			{body}
			<div className="dialog-actions">
				{onInvite !== null && (
					<button
						type="button"
						className="button"
						ref={focusInvite}
						onClick={onInvite}
					>
						<UserPlusIcon />
						{t("邀请加入团队", "Invite to team")}
					</button>
				)}
				<button
					type="button"
					className="button button-primary"
					onClick={onClose}
				>
					{t("完成", "Done")}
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
	const [inviting, setInviting] = useState(false);
	const [pending, setPending] = useState(false);
	const [ask] = useState(requestOrder);
	const fetchMembers = useCallback(
		async (background = false) => {
			const turn = ask();
			const result = await api.orgMembers(org.id);
			if (!turn.latest()) return;
			if (
				background &&
				!result.ok &&
				!isApiError(result.error, "forbidden") &&
				!isApiError(result.error, "not_found")
			)
				return;
			setLoad(
				result.ok
					? { kind: "ready", members: result.value.members }
					: { kind: "failed", error: result.error },
			);
			if (!result.ok) setInviting(false);
		},
		[ask, org.id],
	);
	useEffect(() => {
		void fetchMembers();
	}, [fetchMembers]);
	useInviteRefresh(() => void fetchMembers(load.kind === "ready"));
	const role =
		load.kind === "ready"
			? (load.members.find((member) => member.id === me.id)?.role ?? null)
			: null;
	const roles = invitedRoles.filter(
		(option) =>
			may(inviteAction(option), caller) &&
			may(inviteAction(option), { ...caller, role }),
	);
	const canInvite = roles.length > 0;
	const showForm = inviting && canInvite;

	return (
		<Dialog
			title={
				showForm
					? t(`邀请加入「${org.name}」`, `Invite to “${org.name}”`)
					: t("团队成员", "Team members")
			}
			busy={pending}
			onClose={onClose}
		>
			{showForm ? (
				<InviteFlow
					key={roles.join(",")}
					target={{ kind: "team", org, roles, recheck: fetchMembers }}
					pending={pending}
					setPending={setPending}
					onDone={() => setInviting(false)}
				/>
			) : (
				<Members
					me={me}
					org={org}
					load={load}
					onInvite={canInvite ? () => setInviting(true) : null}
					onRetry={() => {
						setLoad({ kind: "loading" });
						void fetchMembers();
					}}
					onClose={onClose}
				/>
			)}
		</Dialog>
	);
};
