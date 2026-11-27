import { type MouseEvent, useCallback, useEffect, useState } from "react";
import type { DeliveryId } from "../../packages/contract/src/ids.ts";
import type {
	InviteToken,
	InviteView,
	Session,
	User,
} from "../../packages/contract/src/web-api.ts";
import { AccountForm, AuthPage, SignInForm } from "./AuthScreens.tsx";
import { api, type ClientError, errorText, isApiError } from "./api.ts";
import { inviteStep, type OpenInvite } from "./invite-step.ts";
import type { InviteRoute } from "./route.ts";

type InviteLoad =
	| { kind: "loading" }
	| { kind: "missing" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; invite: InviteView };

type InviteActions = {
	onJoined: (user: User, deliveryId: DeliveryId) => void;
	onSignedIn: (user: User) => void;
	onSignOut: () => Promise<ClientError | null>;
	goHome: () => void;
};

const HomeLink = ({ goHome }: { goHome: () => void }) => (
	<a
		className="button button-block button-large"
		href="/"
		onClick={(event: MouseEvent) => {
			event.preventDefault();
			goHome();
		}}
	>
		回到首页
	</a>
);

const Missing = ({ goHome }: { goHome: () => void }) => (
	<AuthPage
		title="找不到这个邀请"
		lead={<p>链接可能不完整。请向交付的所有者要一个新的邀请链接。</p>}
	>
		<HomeLink goHome={goHome} />
	</AuthPage>
);

const Invitation = ({ invite }: { invite: OpenInvite }) => (
	<>
		<strong>{invite.inviterName}</strong> 邀请你加入交付「
		{invite.deliveryTitle}」。
	</>
);

const closesInvite = (error: ClientError) =>
	isApiError(error, "invite_not_usable") || isApiError(error, "email_taken");

const JoinButton = ({
	token,
	user,
	onJoined,
}: {
	token: InviteToken;
	user: User;
	onJoined: InviteActions["onJoined"];
}) => {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const join = async () => {
		setPending(true);
		setError(null);
		const result = await api.acceptInvite(token);
		setPending(false);
		if (result.ok) onJoined(user, result.value.deliveryId);
		else setError(result.error);
	};
	return (
		<div className="form">
			{error !== null && (
				<p className="form-error" role="alert">
					{errorText(error)}
				</p>
			)}
			<button
				type="button"
				className="button button-primary button-block button-large"
				disabled={pending}
				onClick={join}
			>
				{pending ? "正在加入…" : "加入交付"}
			</button>
		</div>
	);
};

const SignOutButton = ({
	onSignOut,
}: {
	onSignOut: InviteActions["onSignOut"];
}) => {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const signOut = async () => {
		setPending(true);
		const failure = await onSignOut();
		setPending(false);
		setError(failure);
	};
	return (
		<>
			{error !== null && (
				<p className="form-error" role="alert">
					{errorText(error)}
				</p>
			)}
			<button
				type="button"
				className="button button-primary button-block button-large"
				disabled={pending}
				onClick={signOut}
			>
				{pending ? "正在退出…" : "退出登录"}
			</button>
		</>
	);
};

const InviteScreen = ({
	token,
	session,
	onJoined,
	onSignedIn,
	onSignOut,
	goHome,
}: InviteActions & { token: InviteToken; session: Session }) => {
	const [load, setLoad] = useState<InviteLoad>({ kind: "loading" });

	const fetchInvite = useCallback(async () => {
		const result = await api.invite(token);
		if (result.ok) setLoad({ kind: "ready", invite: result.value });
		else if (isApiError(result.error, "not_found"))
			setLoad({ kind: "missing" });
		else setLoad({ kind: "failed", error: result.error });
	}, [token]);

	useEffect(() => {
		void fetchInvite();
	}, [fetchInvite]);

	switch (load.kind) {
		case "loading":
			return null;
		case "missing":
			return <Missing goHome={goHome} />;
		case "failed":
			return (
				<AuthPage title="载入邀请失败" lead={<p>{errorText(load.error)}</p>}>
					<button
						type="button"
						className="button button-block button-large"
						onClick={() => void fetchInvite()}
					>
						重试
					</button>
				</AuthPage>
			);
		case "ready":
			break;
		default: {
			const _exhaustive: never = load;
			return _exhaustive;
		}
	}

	const step = inviteStep(load.invite, session);
	switch (step.kind) {
		case "sign-up":
			return (
				<AuthPage
					title={`加入「${step.invite.deliveryTitle}」`}
					lead={
						<p>
							<Invitation invite={step.invite} />
							创建你的 Pupa 账号后就能进入。
						</p>
					}
				>
					<AccountForm
						fixedEmail={step.invite.email}
						needsCode={false}
						submitLabel="创建账号并加入"
						pendingLabel="正在创建…"
						onSubmit={async ({ displayName, password }) => {
							const result = await api.signUpWithInvite(token, {
								displayName,
								password,
							});
							if (result.ok) {
								onJoined(result.value.user, result.value.deliveryId);
								return null;
							}
							if (closesInvite(result.error)) void fetchInvite();
							return result.error;
						}}
					/>
				</AuthPage>
			);
		case "sign-in":
			return (
				<AuthPage
					title={`加入「${step.invite.deliveryTitle}」`}
					lead={
						<p>
							<Invitation invite={step.invite} />
							这个邮箱已经有 Pupa 账号，登录后就会加入。
						</p>
					}
				>
					<SignInForm
						fixedEmail={step.invite.email}
						submitLabel="登录并加入"
						pendingLabel="正在登录…"
						onSubmit={async (credentials) => {
							const login = await api.login(credentials);
							if (!login.ok) return login.error;
							const accepted = await api.acceptInvite(token);
							if (accepted.ok) {
								onJoined(login.value.user, accepted.value.deliveryId);
								return null;
							}
							onSignedIn(login.value.user);
							if (closesInvite(accepted.error)) void fetchInvite();
							return accepted.error;
						}}
					/>
				</AuthPage>
			);
		case "join":
			return (
				<AuthPage
					title={`加入「${step.invite.deliveryTitle}」`}
					lead={
						<p>
							<Invitation invite={step.invite} />
							你现在登录的是 {step.user.email}。
						</p>
					}
				>
					<JoinButton token={token} user={step.user} onJoined={onJoined} />
				</AuthPage>
			);
		case "wrong-account":
			return (
				<AuthPage
					title="这个邀请发给了另一个邮箱"
					lead={
						<p>
							邀请是发给 <strong>{step.invite.email}</strong> 的，你现在登录的是{" "}
							<strong>{step.user.email}</strong>。退出登录后，用{" "}
							{step.invite.email} {step.invite.hasAccount ? "登录" : "创建账号"}
							，就能加入「
							{step.invite.deliveryTitle}」。
						</p>
					}
				>
					<div className="form">
						<SignOutButton onSignOut={onSignOut} />
						<HomeLink goHome={goHome} />
					</div>
				</AuthPage>
			);
		case "closed":
			return step.reason === "expired" ? (
				<AuthPage
					title="邀请已过期"
					lead={<p>这个邀请链接已经失效了。请向邀请你的人要一个新的。</p>}
				>
					<HomeLink goHome={goHome} />
				</AuthPage>
			) : (
				<AuthPage
					title="邀请已经用过了"
					lead={
						<p>
							这个邀请链接已经被用过，不能再用了。如果是你接受的，登录后就能在交付列表里找到那个交付。
						</p>
					}
				>
					<HomeLink goHome={goHome} />
				</AuthPage>
			);
		default: {
			const _exhaustive: never = step;
			return _exhaustive;
		}
	}
};

export const InvitePage = ({
	route,
	session,
	...actions
}: InviteActions & { route: InviteRoute; session: Session }) => {
	switch (route.kind) {
		case "unknown-invite":
			return <Missing goHome={actions.goHome} />;
		case "invite":
			return (
				<InviteScreen
					key={route.token}
					token={route.token}
					session={session}
					{...actions}
				/>
			);
		default: {
			const _exhaustive: never = route;
			return _exhaustive;
		}
	}
};
