import type { Org, OrgMember, User } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "./Avatar.tsx";
import { api, type ClientError, errorText, isApiError } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { orgRoleLabels } from "./labels.ts";

type MembersLoad =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; members: readonly OrgMember[] };

const loadErrorText = (error: ClientError) =>
	isApiError(error, "not_found")
		? "找不到这个团队，或者你已经不是它的成员。"
		: errorText(error);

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

export const OrgMembersDialog = ({
	me,
	org,
	onClose,
}: {
	me: User;
	org: Org;
	onClose: () => void;
}) => {
	const [load, setLoad] = useState<MembersLoad>({ kind: "loading" });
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
		<Dialog title="团队成员" onClose={onClose}>
			<div className="form">
				<p className="dialog-lead">
					「{org.name}
					」的成员都能在团队里新建交付。每个交付只有加入了它的人能看到。
				</p>
				{body}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						完成
					</button>
				</div>
			</div>
		</Dialog>
	);
};
