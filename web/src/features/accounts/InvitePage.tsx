import { deliveryInviteSignupJoinsOrg } from "@pupa/contract/orgs.ts";
import type {
	InviteToken,
	InviteView,
	OrgInviteView,
	Session,
	User,
} from "@pupa/contract/web-api.ts";
import { orgPagePath } from "@pupa/contract/web-api.ts";
import {
	type MouseEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	api,
	type ClientError,
	errorText,
	isApiError,
	type Result,
} from "../../api.ts";
import { locale, t } from "../../i18n.ts";
import { orgRoleLabels } from "../../labels.ts";
import { deliveryHref, type InviteRoute } from "../../route.ts";
import { AccountForm, AuthPage, SignInForm } from "./AuthScreens.tsx";
import { useInviteRefresh } from "./InviteFlow.tsx";
import { type ClosedView, inviteStep, type OpenView } from "./invite-step.ts";

type Joined = { user: User; landing: string };

type InviteKind<Open extends OpenView> = {
	fetch: (token: InviteToken) => Promise<Result<Open | ClosedView>>;
	signUp: (
		token: InviteToken,
		account: { displayName: string; password: string },
	) => Promise<Result<Joined>>;
	accept: (token: InviteToken) => Promise<Result<string>>;
	name: (invite: Open) => string;
	invitation: (invite: Open) => ReactNode;
	joinLabel: () => string;
	usedHint: () => string;
	missingHint: () => string;
};

const mapOk = <T, U>(result: Result<T>, map: (value: T) => U): Result<U> =>
	result.ok ? { ok: true, value: map(result.value) } : result;

type OpenDeliveryInvite = Extract<InviteView, { state: "open" }>;
type OpenOrgInvite = Extract<OrgInviteView, { state: "open" }>;

const deliveryInvites: InviteKind<OpenDeliveryInvite> = {
	fetch: api.invite,
	signUp: async (token, account) =>
		mapOk(await api.signUpWithInvite(token, account), (joined) => ({
			user: joined.user,
			landing: deliveryHref(joined.deliveryId),
		})),
	accept: async (token) =>
		mapOk(await api.acceptInvite(token), ({ deliveryId }) =>
			deliveryHref(deliveryId),
		),
	name: (invite) => invite.deliveryTitle,
	invitation: (invite) => (
		<>
			<strong>{invite.inviterName}</strong>
			{t(" 邀请你加入交付。", " invited you to this delivery.")}
			{!invite.hasAccount && deliveryInviteSignupJoinsOrg
				? t(
						"注册后还会成为所属团队的成员，其他交付仅限参与者查看。",
						" Your new account also joins the delivery’s team as a member. Other deliveries stay private to their participants.",
					)
				: t(
						"仅加入本交付，团队角色不变。",
						" You join only this delivery. Your team role stays the same.",
					)}
		</>
	),
	joinLabel: () => t("加入交付", "Join delivery"),
	usedHint: () =>
		t(
			"如已加入，登录后查看交付列表。",
			"Already joined? Sign in to see your deliveries.",
		),
	missingHint: () =>
		t(
			"请向交付的所有者要一个新的邀请链接。",
			"Ask the delivery owner for a new invitation link.",
		),
};

const orgInvites: InviteKind<OpenOrgInvite> = {
	fetch: api.orgInvite,
	signUp: async (token, account) =>
		mapOk(await api.signUpWithOrgInvite(token, account), (joined) => ({
			user: joined.user,
			landing: orgPagePath(joined.orgId),
		})),
	accept: async (token) =>
		mapOk(await api.acceptOrgInvite(token), ({ orgId }) => orgPagePath(orgId)),
	name: (invite) => invite.orgName,
	invitation: (invite) => (
		<>
			<strong>{invite.inviterName}</strong>
			{invite.role === "member"
				? t(
						" 邀请你加入团队，担任成员。",
						" invited you to join this team as a member.",
					)
				: t(
						` 邀请你加入团队，担任${orgRoleLabels[invite.role]}。`,
						` invited you to join this team as an ${orgRoleLabels[invite.role].toLowerCase()}.`,
					)}
			{t(
				"仅可查看自己参与的交付。",
				" Only deliveries you participate in will be visible.",
			)}
			{invite.role !== "member" &&
				t(
					"若团队已开通服务器 Agent，你还可在参与的交付中添加服务器 Agent。",
					" If this team has server agents enabled, you can also add them to deliveries you participate in.",
				)}
		</>
	),
	joinLabel: () => t("加入团队", "Join team"),
	usedHint: () =>
		t(
			"如已加入，登录后查看团队菜单。",
			"Already joined? Sign in to see your teams.",
		),
	missingHint: () =>
		t(
			"请向团队的所有者或管理员要一个新的邀请链接。",
			"Ask a team owner or admin for a new invitation link.",
		),
};

type InviteLoad<Open extends OpenView> =
	| { kind: "loading" }
	| { kind: "missing" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; invite: Open | ClosedView };

type InviteActions = {
	onJoined: (user: User, landing: string) => void;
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
		{t("回到首页", "Back to home")}
	</a>
);

const Missing = ({ hint, goHome }: { hint: string; goHome: () => void }) => (
	<AuthPage
		title={t("找不到这个邀请", "Invitation not found")}
		lead={<p data-copy="recovery">{hint}</p>}
	>
		<HomeLink goHome={goHome} />
	</AuthPage>
);

const closesInvite = (error: ClientError) =>
	isApiError(error, "invite_not_usable") ||
	isApiError(error, "email_taken") ||
	isApiError(error, "not_found");

const JoinButton = ({
	initialError,
	label,
	join,
}: {
	initialError: ClientError | null;
	label: string;
	join: () => Promise<ClientError | null>;
}) => {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(initialError);
	const click = async () => {
		setPending(true);
		setError(null);
		const failure = await join();
		setPending(false);
		setError(failure);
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
				onClick={click}
			>
				{pending ? t("正在加入…", "Joining…") : label}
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
				{pending
					? t("正在退出…", "Signing out…")
					: t("退出登录并切换账号", "Sign out and switch accounts")}
			</button>
		</>
	);
};

const InviteScreen = <Open extends OpenView>({
	kind,
	token,
	session,
	onJoined,
	onSignedIn,
	onSignOut,
	goHome,
}: InviteActions & {
	kind: InviteKind<Open>;
	token: InviteToken;
	session: Session;
}) => {
	const [load, setLoad] = useState<InviteLoad<Open>>({ kind: "loading" });

	const [joinError, setJoinError] = useState<ClientError | null>(null);
	const request = useRef(0);
	const fetchInvite = useCallback(
		async (background = false) => {
			const ticket = ++request.current;
			const result = await kind.fetch(token);
			if (ticket !== request.current) return;
			if (result.ok) setLoad({ kind: "ready", invite: result.value });
			else if (isApiError(result.error, "not_found"))
				setLoad({ kind: "missing" });
			else if (!background) setLoad({ kind: "failed", error: result.error });
		},
		[kind, token],
	);

	useEffect(() => {
		void fetchInvite();
	}, [fetchInvite]);
	useInviteRefresh(() => {
		if (load.kind === "ready" && load.invite.state === "open")
			void fetchInvite(true);
	});

	switch (load.kind) {
		case "loading":
			return (
				<main className="notice" aria-live="polite">
					{t("正在载入邀请…", "Loading invitation…")}
				</main>
			);
		case "missing":
			return <Missing hint={kind.missingHint()} goHome={goHome} />;
		case "failed":
			return (
				<AuthPage
					title={t("载入邀请失败", "Couldn’t load invitation")}
					lead={<p>{errorText(load.error)}</p>}
				>
					<button
						type="button"
						className="button button-block button-large"
						onClick={() => {
							setLoad({ kind: "loading" });
							void fetchInvite();
						}}
					>
						{t("重试", "Retry")}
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
					title={t(
						`加入「${kind.name(step.invite)}」`,
						`Join “${kind.name(step.invite)}”`,
					)}
					lead={<p data-copy="permission">{kind.invitation(step.invite)}</p>}
				>
					<AccountForm
						fixedEmail={step.invite.email}
						submitLabel={t("创建账号并加入", "Create account and join")}
						pendingLabel={t("正在创建…", "Creating…")}
						onSubmit={async ({ displayName, password }) => {
							const result = await kind.signUp(token, {
								displayName,
								password,
							});
							if (result.ok) {
								onJoined(result.value.user, result.value.landing);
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
					title={t(
						`加入「${kind.name(step.invite)}」`,
						`Join “${kind.name(step.invite)}”`,
					)}
					lead={<p data-copy="permission">{kind.invitation(step.invite)}</p>}
				>
					<SignInForm
						fixedEmail={step.invite.email}
						submitLabel={t("登录并加入", "Sign in and join")}
						pendingLabel={t("正在登录…", "Signing in…")}
						onSubmit={async (credentials) => {
							const login = await api.login(credentials);
							if (!login.ok) return login.error;
							const accepted = await kind.accept(token);
							if (accepted.ok) {
								onJoined(login.value.user, accepted.value);
								return null;
							}
							setJoinError(accepted.error);
							onSignedIn(login.value.user);
							if (closesInvite(accepted.error)) void fetchInvite();
							return accepted.error;
						}}
					/>
				</AuthPage>
			);
		case "join": {
			const { user } = step;
			return (
				<AuthPage
					title={t(
						`加入「${kind.name(step.invite)}」`,
						`Join “${kind.name(step.invite)}”`,
					)}
					lead={
						<p data-copy="permission">
							{kind.invitation(step.invite)}
							{t(
								`你现在登录的是 ${user.email}。`,
								` You’re signed in as ${user.email}.`,
							)}
						</p>
					}
				>
					<JoinButton
						initialError={joinError}
						label={kind.joinLabel()}
						join={async () => {
							const accepted = await kind.accept(token);
							if (!accepted.ok) {
								if (closesInvite(accepted.error)) void fetchInvite();
								return accepted.error;
							}
							onJoined(user, accepted.value);
							return null;
						}}
					/>
				</AuthPage>
			);
		}
		case "wrong-account":
			return (
				<AuthPage
					title={t(
						"这个邀请发给了另一个邮箱",
						"This invite is for a different email",
					)}
					lead={
						<p data-copy="recovery">
							{locale() === "zh-CN" ? (
								<>
									当前账号为 <strong>{step.user.email}</strong>，请退出后用{" "}
									<strong>{step.invite.email}</strong>{" "}
									{step.invite.hasAccount ? "登录" : "创建账号"}，加入「
									{kind.name(step.invite)}」。
								</>
							) : (
								<>
									You’re signed in as <strong>{step.user.email}</strong>. To
									join “{kind.name(step.invite)}”, sign out and{" "}
									{step.invite.hasAccount ? "sign in" : "create an account"}{" "}
									with <strong>{step.invite.email}</strong>.
								</>
							)}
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
					title={t("邀请已过期", "Invitation expired")}
					lead={
						<p>
							{t(
								"请联系邀请人重新生成链接。",
								"Ask the sender for a new link.",
							)}
						</p>
					}
				>
					<HomeLink goHome={goHome} />
				</AuthPage>
			) : (
				<AuthPage
					title={t("邀请已经用过了", "Invitation already used")}
					lead={<p data-copy="recovery">{kind.usedHint()}</p>}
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

const InviteOf = <Open extends OpenView>({
	kind,
	route,
	session,
	...actions
}: InviteActions & {
	kind: InviteKind<Open>;
	route: InviteRoute;
	session: Session;
}) => {
	switch (route.kind) {
		case "unknown-invite":
			return <Missing hint={kind.missingHint()} goHome={actions.goHome} />;
		case "invite":
			return (
				<InviteScreen
					key={route.to + route.token}
					kind={kind}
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

export const InvitePage = ({
	route,
	...props
}: InviteActions & { route: InviteRoute; session: Session }) => {
	switch (route.to) {
		case "delivery":
			return <InviteOf kind={deliveryInvites} route={route} {...props} />;
		case "org":
			return <InviteOf kind={orgInvites} route={route} {...props} />;
		default: {
			const _exhaustive: never = route.to;
			return _exhaustive;
		}
	}
};
