import type { DeliveryId } from "@pupa/contract/ids.ts";
import {
	deliveryInviteSignupJoinsOrg,
	may,
	OrgRole,
} from "@pupa/contract/orgs.ts";
import {
	type CreatedInvite,
	type CreatedOrgInvite,
	Email,
	invitePagePath,
	type Org,
	orgInvitePagePath,
} from "@pupa/contract/web-api.ts";
import {
	type FormEvent,
	useEffect,
	useEffectEvent,
	useId,
	useState,
} from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyField } from "../../CopyField.tsx";
import { fullTimestamp } from "../../format.ts";
import { t } from "../../i18n.ts";
import { MailOffIcon } from "../../icons.tsx";
import { orgRoleLabels } from "../../labels.ts";

type Target =
	| { kind: "team"; org: Org; roles: readonly OrgRole[]; recheck: () => void }
	| { kind: "delivery"; id: DeliveryId; orgName?: string };

export function useInviteRefresh(refresh: () => void) {
	const check = useEffectEvent(refresh);
	useEffect(() => {
		function resume() {
			if (!document.hidden) check();
		}
		window.addEventListener("focus", resume);
		window.addEventListener("online", resume);
		document.addEventListener("visibilitychange", resume);
		return () => {
			window.removeEventListener("focus", resume);
			window.removeEventListener("online", resume);
			document.removeEventListener("visibilitychange", resume);
		};
	}, []);
}

function inviteErrorText(
	error: ClientError | "invalid",
	email: string,
	team: boolean,
) {
	if (error === "invalid" || isApiError(error, "invalid_request")) {
		return t("请输入有效邮箱。", "Enter a valid email.");
	}
	if (error.kind === "network") {
		return t(
			"未收到链接，请重连后重新生成。",
			"No link received. Reconnect and create another.",
		);
	}
	if (isApiError(error, "invite_not_usable")) {
		return team
			? t(`${email} 已在团队中。`, `${email} is already on this team.`)
			: t(`${email} 已在交付中。`, `${email} is already in this delivery.`);
	}
	if (isApiError(error, "forbidden")) {
		return team
			? t(
					"仅所有者和管理员可邀请，新所有者须由所有者邀请。",
					"Only owners and admins can invite. Only owners can add owners.",
				)
			: t(
					"请由所有者邀请。有服务器 Agent 时，邀请人须有其运行权限。",
					"Ask the owner. With a server agent, inviters need permission to run it.",
				);
	}
	if (isApiError(error, "not_found") && team) {
		return t("找不到团队，请核对权限。", "Team not found. Check your access.");
	}
	return errorText(error);
}

function roleAccess(role: OrgRole) {
	switch (role) {
		case "member":
			return t("可新建交付", "Can create deliveries");
		case "admin":
			return t(
				"可查看成员、邀请成员和管理员",
				"Can list members and invite members and admins",
			);
		case "owner":
			return t(
				"可查看成员、邀请任何角色",
				"Can list members and invite any role",
			);
		default: {
			const _exhaustive: never = role;
			return _exhaustive;
		}
	}
}

function teamAccess(role: OrgRole, org: Org) {
	const access = roleAccess(role);
	const server = may("runServerAgents", {
		role,
		capabilities: org.capabilities,
		selfServe: false,
	});
	return (
		access +
		(server ? t("，还可添加服务器 Agent", ", and add server agents") : "") +
		t("。仅可见所参与的交付。", ". Sees only deliveries they join.")
	);
}

function deliveryAccess(name?: string) {
	const team = name
		? t(`团队「${name}」`, `team “${name}”`)
		: t("所属团队", "its team");
	return deliveryInviteSignupJoinsOrg
		? t(
				`已有账号仅加入本交付，新账号还会成为${team}成员。其他交付仅参与者可见。`,
				`Existing accounts join only this delivery. New ones also join ${team} as members. Other deliveries stay private.`,
			)
		: t(
				"仅加入本交付，其他交付仅参与者可见。",
				"Joins only this delivery. Others stay private.",
			);
}

function focusEmail(input: HTMLInputElement | null) {
	return input?.focus();
}
function focusCopy(panel: HTMLDivElement | null) {
	return panel?.querySelector<HTMLButtonElement>(".copy-button")?.focus();
}

function InviteLink({
	invite,
	scope,
	onAnother,
	onDone,
}: {
	invite: CreatedInvite | CreatedOrgInvite;
	scope: string;
	onAnother: () => void;
	onDone: () => void;
}) {
	const team = "role" in invite;
	const [state, setState] = useState<"open" | "expired" | "accepted">("open");
	useInviteRefresh(async () => {
		if (state !== "open") return;
		const result = await (team
			? api.orgInvite(invite.token)
			: api.invite(invite.token));
		if (result.ok && result.value.state !== "open") {
			setState(result.value.state);
		} else if (!result.ok && isApiError(result.error, "not_found")) {
			setState("expired");
		}
	});
	return (
		<div className="form" ref={focusCopy}>
			{state === "open" ? (
				<>
					<p className="invite-note" data-copy="permission">
						{scope}
					</p>
					<CopyField
						label={t("邀请链接", "Invite link")}
						value={new URL(
							(team ? orgInvitePagePath : invitePagePath)(invite.token),
							window.location.origin,
						).toString()}
						copyLabel={t("复制链接", "Copy link")}
					/>
					<p className="invite-note">
						{t("仅发给 ", "Send only to ")}
						<strong>{invite.email}</strong>
						{t(
							" 本人。持链接者可用该邮箱注册。限用一次，",
							". Anyone with the link can register that address. One use, before ",
						)}
						<time dateTime={invite.expiresAt}>
							{fullTimestamp(invite.expiresAt)}
						</time>
						{t(" 前有效。", ".")}
						{team &&
							t(
								`角色为${orgRoleLabels[invite.role]}。`,
								` Role: ${orgRoleLabels[invite.role].toLowerCase()}.`,
							)}
					</p>
				</>
			) : (
				<p className="form-status" role="status">
					{state === "expired"
						? t("邀请已过期", "Invite expired")
						: t("邀请已使用", "Invite already used")}
				</p>
			)}
			<div className="dialog-actions">
				<button type="button" className="button" onClick={onAnother}>
					{t("再邀请一位", "Invite another")}
				</button>
				<button
					type="button"
					className="button button-primary"
					onClick={onDone}
				>
					{t("完成", "Done")}
				</button>
			</div>
		</div>
	);
}

export function InviteFlow({
	target,
	pending,
	setPending,
	onDone,
}: {
	target: Target;
	pending: boolean;
	setPending: (pending: boolean) => void;
	onDone: () => void;
}) {
	const id = useId();
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<OrgRole>("member");
	const [problem, setProblem] = useState<"invalid" | ClientError | null>(null);
	const [created, setCreated] = useState<
		CreatedInvite | CreatedOrgInvite | null
	>(null);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		const parsed = Email.safeParse(email);
		if (!parsed.success) {
			setProblem("invalid");
			return;
		}
		setPending(true);
		setProblem(null);
		setEmail(parsed.data);
		const result =
			target.kind === "team"
				? await api.createOrgInvite(target.org.id, { email: parsed.data, role })
				: await api.createInvite(target.id, { email: parsed.data });
		setPending(false);
		if (result.ok) {
			setCreated(result.value);
		} else {
			setProblem(result.error);
			if (
				target.kind === "team" &&
				(isApiError(result.error, "forbidden") ||
					isApiError(result.error, "not_found"))
			) {
				target.recheck();
			}
		}
	}

	const scope =
		target.kind === "team"
			? teamAccess(
					created && "role" in created ? created.role : role,
					target.org,
				)
			: deliveryAccess(target.orgName);
	if (created) {
		return (
			<InviteLink
				scope={scope}
				invite={created}
				onDone={onDone}
				onAnother={() => {
					setEmail("");
					setRole("member");
					setCreated(null);
				}}
			/>
		);
	}
	return (
		<form className="form" noValidate onSubmit={submit}>
			<div className="field">
				<label className="field-label" htmlFor={id}>
					{t("邮箱", "Email")}
				</label>
				<input
					ref={focusEmail}
					id={id}
					className="input"
					type="email"
					value={email}
					readOnly={pending}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					aria-invalid={problem !== null}
					aria-describedby={`${id}-hint ${id}-scope`}
					onChange={(event) => {
						setEmail(event.target.value);
						setProblem(null);
					}}
				/>
				<span
					id={`${id}-hint`}
					className={problem === null ? "hint-inline" : "field-error"}
					role={problem === null ? undefined : "alert"}
				>
					{problem === null ? (
						<>
							<MailOffIcon />
							<span>{t("不发邮件", "No email is sent")}</span>
						</>
					) : (
						inviteErrorText(problem, email.trim(), target.kind === "team")
					)}
				</span>
			</div>
			{target.kind === "team" && (
				<label className="field">
					<span className="field-label">{t("角色", "Role")}</span>
					<select
						className="input"
						value={role}
						disabled={pending}
						aria-describedby={`${id}-scope`}
						onChange={(event) => {
							const chosen = OrgRole.safeParse(event.target.value);
							if (chosen.success) setRole(chosen.data);
							setProblem(null);
						}}
					>
						{target.roles.map((option) => (
							<option key={option} value={option}>
								{orgRoleLabels[option]}
							</option>
						))}
					</select>
				</label>
			)}
			<p id={`${id}-scope`} className="invite-note" data-copy="permission">
				{scope}
			</p>
			<div className="dialog-actions">
				<button
					type="button"
					className="button"
					disabled={pending}
					onClick={onDone}
				>
					{t("取消", "Cancel")}
				</button>
				<button
					type="submit"
					className="button button-primary"
					disabled={email.trim() === "" || pending}
				>
					{pending ? t("生成中…", "Creating…") : t("生成链接", "Create link")}
				</button>
			</div>
		</form>
	);
}
