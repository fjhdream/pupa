import {
	orgPagePath,
	type Session,
	type User,
} from "@pupa/contract/web-api.ts";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	api,
	type ClientError,
	confirmAccount,
	errorText,
	isOutdated,
	onOutdated,
	onSessionChanged,
} from "./api.ts";
import { desktopUpdateHint } from "./desktop-update.ts";
import {
	CopyDiagnosticsAction,
	resetAccountDiagnostics,
	setDiagnosticRuntimeMode,
} from "./diagnostics/index.ts";
import {
	AuthPage,
	InvitePage,
	OpenLinkScreen,
	SetupScreen,
	SignInScreen,
} from "./features/accounts/index.ts";
import { currentAccount, switchAccount } from "./features/rooms/index.ts";
import { OffersContext, offersByMode } from "./mode.ts";
import { mark, measure } from "./perf.ts";
import { type Navigate, parseRoute } from "./route.ts";
import { Workspace } from "./Workspace.tsx";

type SessionState =
	| { state: "loading" }
	| { state: "unreachable"; error: ClientError }
	| Session;

const useRoute = () => {
	const [route, setRoute] = useState(() =>
		parseRoute(window.location.pathname),
	);
	useEffect(() => {
		const sync = () => setRoute(parseRoute(window.location.pathname));
		window.addEventListener("popstate", sync);
		return () => window.removeEventListener("popstate", sync);
	}, []);
	const go = useCallback<Navigate>((path, mode = "push") => {
		if (mode === "replace") window.history.replaceState(null, "", path);
		else window.history.pushState(null, "", path);
		setRoute(parseRoute(path));
	}, []);
	return { route, go };
};

const accountOf = (session: SessionState) =>
	session.state === "signed-in" ? session.user.id : null;

const takesSignups = (session: SessionState) =>
	session.state !== "loading" &&
	session.state !== "unreachable" &&
	session.orgSignup;

const useSession = () => {
	const [session, setSessionState] = useState<SessionState>({
		state: "loading",
	});
	const sessionMarked = useRef(false);
	const setSession = useCallback((next: SessionState) => {
		if (next.state === "anonymous" || next.state === "signed-in") {
			setDiagnosticRuntimeMode(next.mode);
		}
		if (switchAccount(accountOf(next))) {
			resetAccountDiagnostics();
		}
		setSessionState(next);
	}, []);
	const reload = useCallback(async () => {
		const result = await api.session();
		if (!sessionMarked.current) {
			sessionMarked.current = true;
			mark("pupa:session-ready");
			measure("pupa:boot-to-session", "pupa:boot", "pupa:session-ready");
		}
		setSession(
			result.ok ? result.value : { state: "unreachable", error: result.error },
		);
	}, [setSession]);
	useEffect(() => {
		void reload();
		return onSessionChanged(() => void reload());
	}, [reload]);
	useEffect(() => {
		const check = () => {
			if (document.visibilityState === "visible") {
				void confirmAccount(currentAccount());
			}
		};
		document.addEventListener("visibilitychange", check);
		return () => document.removeEventListener("visibilitychange", check);
	}, []);
	const otherTabs = useRef<BroadcastChannel | null>(null);
	useEffect(() => {
		const channel = new BroadcastChannel("pupa-session");
		channel.onmessage = () => void reload();
		otherTabs.current = channel;
		return () => {
			otherTabs.current = null;
			channel.close();
		};
	}, [reload]);
	const signIn = useCallback(
		(user: User) => {
			setSession({
				state: "signed-in",
				user,
				mode: "shared",
				orgSignup: takesSignups(session),
			});
			otherTabs.current?.postMessage("changed");
		},
		[session, setSession],
	);
	const signOut = useCallback(async (): Promise<ClientError | null> => {
		const result = await api.logout();
		if (!result.ok) return result.error;
		setSession({
			state: "anonymous",
			mode: "shared",
			orgSignup: takesSignups(session),
		});
		otherTabs.current?.postMessage("changed");
		return null;
	}, [session, setSession]);
	return { session, reload, signIn, signOut };
};

export const App = () => {
	const { route, go } = useRoute();
	const { session, reload, signIn, signOut } = useSession();
	const outdated = useSyncExternalStore(onOutdated, isOutdated);

	if (outdated) {
		const hint = desktopUpdateHint();
		if (hint) {
			return (
				<AuthPage
					title="需要更新 Pupa 桌面版"
					lead={<p>当前版本已无法连接这台服务器。{hint}</p>}
				/>
			);
		}
		return (
			<AuthPage
				title="Pupa 已经更新"
				lead={
					<p>这个页面是旧版本，服务已经不再接受它的请求。刷新后就是新版本。</p>
				}
			>
				<button
					type="button"
					className="button button-block button-large"
					onClick={() => window.location.reload()}
				>
					刷新页面
				</button>
			</AuthPage>
		);
	}
	if (session.state === "loading") return null;
	if (session.state === "unreachable") {
		const shown = errorText(session.error);
		return (
			<AuthPage title="连不上 Pupa" lead={<p>{shown}</p>}>
				<div className="diag-auth-actions">
					<button
						type="button"
						className="button button-block button-large"
						onClick={() => void reload()}
					>
						重试
					</button>
					<CopyDiagnosticsAction
						clientError={session.error}
						uiMessageShown={shown}
						label="复制诊断信息"
						className="button-block button-large"
					/>
				</div>
			</AuthPage>
		);
	}

	if (route.kind === "invite" || route.kind === "unknown-invite") {
		return (
			<InvitePage
				route={route}
				session={session}
				onJoined={(user: User, landing: string) => {
					signIn(user);
					go(landing, "replace");
				}}
				onSignedIn={signIn}
				onSignOut={signOut}
				goHome={() => go("/")}
			/>
		);
	}

	switch (session.state) {
		case "setup":
			return (
				<SetupScreen
					needsCode={session.needsCode}
					onSignedIn={signIn}
					onStale={() => void reload()}
				/>
			);
		case "anonymous":
			return offersByMode[session.mode].accounts ? (
				<SignInScreen
					orgSignup={session.orgSignup}
					onSignedIn={signIn}
					onSignedUp={(user, orgId) => {
						signIn(user);
						go(orgPagePath(orgId), "replace");
					}}
				/>
			) : (
				<OpenLinkScreen />
			);
		case "signed-in":
			return (
				<OffersContext value={offersByMode[session.mode]}>
					<Workspace
						key={session.user.id}
						me={session.user}
						selfServe={session.orgSignup}
						route={route}
						go={go}
						onSignOut={async () => {
							const failure = await signOut();
							if (failure === null) go("/", "replace");
							return failure;
						}}
					/>
				</OffersContext>
			);
		default: {
			const _exhaustive: never = session;
			return _exhaustive;
		}
	}
};
