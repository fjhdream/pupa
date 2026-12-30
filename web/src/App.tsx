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
import { desktopUpdate } from "./desktop-update.ts";
import {
	CopyDiagnosticsAction,
	resetAccountDiagnostics,
} from "./diagnostics/index.ts";
import {
	AuthPage,
	InvitePage,
	SignInScreen,
} from "./features/accounts/index.ts";
import { currentAccount, switchAccount } from "./features/rooms/index.ts";
import { t } from "./i18n.ts";
import { mark, measure } from "./perf.ts";
import { requestOrder } from "./request-order.ts";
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
		else if (path !== window.location.pathname) {
			window.history.pushState(null, "", path);
		}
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
	const [ask] = useState(requestOrder);
	const setSession = useCallback(
		(next: SessionState) => {
			// A session request already under way knows less than what is set here.
			ask();
			if (switchAccount(accountOf(next))) {
				resetAccountDiagnostics();
			}
			setSessionState(next);
		},
		[ask],
	);
	const reload = useCallback(async () => {
		const turn = ask();
		const result = await api.session();
		if (!sessionMarked.current) {
			sessionMarked.current = true;
			mark("pupa:session-ready");
			measure("pupa:boot-to-session", "pupa:boot", "pupa:session-ready");
		}
		if (!turn.latest()) return;
		setSession(
			result.ok ? result.value : { state: "unreachable", error: result.error },
		);
	}, [ask, setSession]);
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
		return (
			<AuthPage
				title={desktopUpdate?.title ?? t("Pupa 已更新", "Pupa updated")}
				lead={desktopUpdate && <p>{desktopUpdate.hint}</p>}
			>
				{!desktopUpdate && (
					<button
						type="button"
						className="button button-block button-large"
						onClick={() => window.location.reload()}
					>
						{t("刷新", "Refresh")}
					</button>
				)}
			</AuthPage>
		);
	}
	if (session.state === "loading") {
		return (
			<main className="notice" aria-live="polite">
				{t("载入中…", "Loading…")}
			</main>
		);
	}
	if (session.state === "unreachable") {
		const shown = errorText(session.error);
		return (
			<AuthPage
				title={t("连不上 Pupa", "Can’t reach Pupa")}
				lead={<p>{shown}</p>}
			>
				<div className="diag-auth-actions">
					<button
						type="button"
						className="button button-block button-large"
						onClick={() => void reload()}
					>
						{t("重试", "Retry")}
					</button>
					<CopyDiagnosticsAction
						clientError={session.error}
						uiMessageShown={shown}
						label={t("复制诊断", "Copy diagnostics")}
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
		case "anonymous":
			return (
				<SignInScreen
					orgSignup={session.orgSignup}
					onSignedIn={signIn}
					onSignedUp={(user, orgId) => {
						signIn(user);
						go(orgPagePath(orgId), "replace");
					}}
				/>
			);
		case "signed-in":
			return (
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
			);
		default: {
			const _exhaustive: never = session;
			return _exhaustive;
		}
	}
};
