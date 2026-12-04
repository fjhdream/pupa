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
	useState,
} from "react";
import { AccountForm, AuthPage, SignInForm } from "./AuthScreens.tsx";
import {
	api,
	type ClientError,
	errorText,
	isApiError,
	type Result,
} from "./api.ts";
import { type ClosedView, inviteStep, type OpenView } from "./invite-step.ts";
import { orgRoleLabels } from "./labels.ts";
import { deliveryHref, type InviteRoute } from "./route.ts";

type Joined = { user: User; landing: string };

// One kind of invite link: into a delivery, or into an org.
type InviteKind<Open extends OpenView> = {
	fetch: (token: InviteToken) => Promise<Result<Open | ClosedView>>;
	signUp: (
		token: InviteToken,
		account: { displayName: string; password: string },
	) => Promise<Result<Joined>>;
	// Resolves to the path to land on.
	accept: (token: InviteToken) => Promise<Result<string>>;
	name: (invite: Open) => string;
	invitation: (invite: Open) => ReactNode;
	joinLabel: string;
	usedHint: string;
	missingHint: string;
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
			<strong>{invite.inviterName}</strong> 邀请你加入交付「
			{invite.deliveryTitle}」。
		</>
	),
	joinLabel: "加入交付",
	usedHint: "如果是你接受的，登录后就能在交付列表里找到那个交付。",
	missingHint: "请向交付的所有者要一个新的邀请链接。",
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
			<strong>{invite.inviterName}</strong> 邀请你加入团队「{invite.orgName}」
			{invite.role === "member"
				? ""
				: `，成为团队的${orgRoleLabels[invite.role]}`}
			。
		</>
	),
	joinLabel: "加入团队",
	usedHint: "如果是你接受的，登录后就能在团队菜单里找到那个团队。",
	missingHint: "请向团队的所有者或管理员要一个新的邀请链接。",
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
		回到首页
	</a>
);

const Missing = ({ hint, goHome }: { hint: string; goHome: () => void }) => (
	<AuthPage title="找不到这个邀请" lead={<p>链接可能不完整。{hint}</p>}>
		<HomeLink goHome={goHome} />
	</AuthPage>
);

const closesInvite = (error: ClientError) =>
	isApiError(error, "invite_not_usable") || isApiError(error, "email_taken");

const JoinButton = ({
	label,
	join,
}: {
	label: string;
	join: () => Promise<ClientError | null>;
}) => {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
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
				{pending ? "正在加入…" : label}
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

	const fetchInvite = useCallback(async () => {
		const result = await kind.fetch(token);
		if (result.ok) setLoad({ kind: "ready", invite: result.value });
		else if (isApiError(result.error, "not_found"))
			setLoad({ kind: "missing" });
		else setLoad({ kind: "failed", error: result.error });
	}, [kind, token]);

	useEffect(() => {
		void fetchInvite();
	}, [fetchInvite]);

	switch (load.kind) {
		case "loading":
			return null;
		case "missing":
			return <Missing hint={kind.missingHint} goHome={goHome} />;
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
					title={`加入「${kind.name(step.invite)}」`}
					lead={
						<p>
							{kind.invitation(step.invite)}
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
					title={`加入「${kind.name(step.invite)}」`}
					lead={
						<p>
							{kind.invitation(step.invite)}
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
							const accepted = await kind.accept(token);
							if (accepted.ok) {
								onJoined(login.value.user, accepted.value);
								return null;
							}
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
					title={`加入「${kind.name(step.invite)}」`}
					lead={
						<p>
							{kind.invitation(step.invite)}
							你现在登录的是 {user.email}。
						</p>
					}
				>
					<JoinButton
						label={kind.joinLabel}
						join={async () => {
							const accepted = await kind.accept(token);
							if (!accepted.ok) return accepted.error;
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
					title="这个邀请发给了另一个邮箱"
					lead={
						<p>
							邀请是发给 <strong>{step.invite.email}</strong> 的，你现在登录的是{" "}
							<strong>{step.user.email}</strong>。退出登录后，用{" "}
							{step.invite.email} {step.invite.hasAccount ? "登录" : "创建账号"}
							，就能加入「
							{kind.name(step.invite)}」。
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
					lead={<p>这个邀请链接已经被用过，不能再用了。{kind.usedHint}</p>}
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
			return <Missing hint={kind.missingHint} goHome={actions.goHome} />;
		case "invite":
			return (
				<InviteScreen
					key={route.token}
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
