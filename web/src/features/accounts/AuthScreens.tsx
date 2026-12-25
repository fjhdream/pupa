import type { OrgId } from "@pupa/contract/ids.ts";
import { OrgName } from "@pupa/contract/orgs.ts";
import {
	DisplayName,
	Email,
	NewPassword,
	type User,
} from "@pupa/contract/web-api.ts";
import {
	type ComponentProps,
	type FormEvent,
	type ReactNode,
	useEffect,
	useId,
	useState,
} from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { BrandMark } from "../../BrandMark.tsx";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { t } from "../../i18n.ts";
import { LanguagePicker } from "../../LanguagePicker.tsx";

export const useDocumentTitle = (title: string) => {
	useEffect(() => {
		document.title = title;
	}, [title]);
};

export const AuthPage = ({
	title,
	lead,
	children,
	foot,
}: {
	title: string;
	lead?: ReactNode;
	children?: ReactNode;
	foot?: ReactNode;
}) => {
	const titleId = useId();
	useDocumentTitle(`${title} · Pupa`);
	return (
		<main className="auth">
			<section className="auth-card" aria-labelledby={titleId}>
				<div className="brand auth-brand">
					<BrandMark />
				</div>
				<h1 id={titleId} className="auth-title">
					{title}
				</h1>
				{lead !== undefined && <div className="auth-lead">{lead}</div>}
				{children}
				{foot !== undefined && <div className="auth-foot">{foot}</div>}
				<LanguagePicker />
			</section>
		</main>
	);
};

export const FormError = ({
	text,
	error,
}: {
	text: string | null;
	error?: ClientError | null;
}) =>
	text === null ? null : (
		<p className="form-error">
			<span role="alert">{text}</span>
			<CopyDiagnosticsAction clientError={error} uiMessageShown={text} />
		</p>
	);

export interface AuthProblem {
	text: () => string;
	error?: ClientError;
}

const emailProblem = (email: string) =>
	Email.safeParse(email).success
		? null
		: {
				text: () => t("请输入有效的邮箱地址。", "Enter a valid email address."),
			};

export const useSlow = (pending: boolean, afterMs = 1000) => {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		if (!pending) {
			setSlow(false);
			return;
		}
		const timer = setTimeout(() => setSlow(true), afterMs);
		return () => clearTimeout(timer);
	}, [pending, afterMs]);
	return pending && slow;
};

export const passwordProblem = (password: string) =>
	NewPassword.safeParse(password).success
		? null
		: {
				text: () =>
					t(
						"密码要有 8 到 200 个字符。",
						"Use 8 to 200 characters for your password.",
					),
			};

export const TextField = ({
	label,
	hint,
	mono = false,
	onValue,
	...input
}: Omit<ComponentProps<"input">, "id" | "className" | "onChange"> & {
	label: string;
	hint?: string;
	mono?: boolean;
	onValue: (value: string) => void;
}) => {
	const id = useId();
	const hintId = `${id}-hint`;
	return (
		<div className="field">
			<label className="field-label" htmlFor={id}>
				{label}
			</label>
			<input
				{...input}
				id={id}
				className={mono ? "input input-mono" : "input"}
				aria-describedby={hint === undefined ? undefined : hintId}
				onChange={(event) => onValue(event.target.value)}
			/>
			{hint !== undefined && (
				<span id={hintId} className="field-hint">
					{hint}
				</span>
			)}
		</div>
	);
};

const EmailField = ({
	value,
	fixed,
	onValue,
}: {
	value: string;
	fixed: boolean;
	onValue: (value: string) => void;
}) => (
	<TextField
		label={t("邮箱", "Email")}
		type="email"
		value={value}
		readOnly={fixed}
		autoComplete="username"
		spellCheck={false}
		autoCapitalize="off"
		onValue={onValue}
	/>
);

type Credentials = { email: string; password: string };

export const SignInForm = ({
	fixedEmail,
	submitLabel,
	pendingLabel,
	onPendingChange,
	onSubmit,
}: {
	fixedEmail: string | null;
	submitLabel: string;
	pendingLabel: string;
	onPendingChange?: (pending: boolean) => void;
	onSubmit: (credentials: Credentials) => Promise<ClientError | null>;
}) => {
	const [email, setEmail] = useState(fixedEmail ?? "");
	const [password, setPassword] = useState("");
	const [pending, setPending] = useState(false);
	const slow = useSlow(pending);
	const [problem, setProblem] = useState<AuthProblem | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (pending) return;
		const invalid = emailProblem(email);
		if (invalid !== null) {
			setProblem(invalid);
			return;
		}
		setProblem(null);
		setPending(true);
		onPendingChange?.(true);
		const error = await onSubmit({ email, password });
		setPending(false);
		onPendingChange?.(false);
		setProblem(error === null ? null : { text: () => errorText(error), error });
	};

	return (
		<form
			className="form"
			noValidate
			onSubmit={submit}
			onChange={() => setProblem(null)}
		>
			<EmailField
				value={email}
				fixed={pending || fixedEmail !== null}
				onValue={setEmail}
			/>
			<TextField
				label={t("密码", "Password")}
				type="password"
				value={password}
				readOnly={pending}
				autoComplete="current-password"
				onValue={setPassword}
			/>
			<FormError text={problem?.text() ?? null} error={problem?.error} />
			{slow && (
				<p className="form-status" role="status">
					{t(
						"正在核对密码，连续输错后最多需等 8 秒。",
						"Checking password (up to 8 seconds)",
					)}
				</p>
			)}
			<button
				type="submit"
				className="button button-primary button-block button-large"
				disabled={email.trim() === "" || password === "" || pending}
			>
				{pending ? pendingLabel : submitLabel}
			</button>
		</form>
	);
};

type NewAccount = Credentials & {
	displayName: string;
	orgName: string;
};

const accountProblem = (
	{ email, displayName, password, orgName }: NewAccount,
	needsOrgName: boolean,
) =>
	(needsOrgName && !OrgName.safeParse(orgName).success
		? {
				text: () =>
					t(
						"团队名称不能为空，最多 60 个字符。",
						"Enter a team name of up to 60 characters.",
					),
			}
		: null) ??
	emailProblem(email) ??
	(DisplayName.safeParse(displayName).success
		? null
		: {
				text: () =>
					t(
						"名字不能为空，最多 60 个字符。",
						"Enter a name of up to 60 characters.",
					),
			}) ??
	passwordProblem(password);

export const AccountForm = ({
	fixedEmail,
	needsOrgName = false,
	submitLabel,
	pendingLabel,
	onPendingChange,
	describeError = errorText,
	onSubmit,
}: {
	fixedEmail: string | null;
	needsOrgName?: boolean;
	submitLabel: string;
	pendingLabel: string;
	onPendingChange?: (pending: boolean) => void;
	describeError?: (error: ClientError) => string;
	onSubmit: (account: NewAccount) => Promise<ClientError | null>;
}) => {
	const [email, setEmail] = useState(fixedEmail ?? "");
	const [displayName, setDisplayName] = useState("");
	const [password, setPassword] = useState("");
	const [orgName, setOrgName] = useState("");
	const [pending, setPending] = useState(false);
	const [problem, setProblem] = useState<AuthProblem | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (pending) return;
		const account = { email, displayName, password, orgName };
		const invalid = accountProblem(account, needsOrgName);
		if (invalid !== null) {
			setProblem(invalid);
			return;
		}
		setProblem(null);
		setPending(true);
		onPendingChange?.(true);
		const error = await onSubmit(account);
		setPending(false);
		onPendingChange?.(false);
		setProblem(
			error === null ? null : { text: () => describeError(error), error },
		);
	};

	return (
		<form
			className="form"
			noValidate
			onSubmit={submit}
			onChange={() => setProblem(null)}
		>
			{needsOrgName && (
				<TextField
					label={t("团队名称", "Team name")}
					value={orgName}
					readOnly={pending}
					maxLength={60}
					autoComplete="organization"
					onValue={setOrgName}
				/>
			)}
			<EmailField
				value={email}
				fixed={pending || fixedEmail !== null}
				onValue={setEmail}
			/>
			<TextField
				label={t("名字", "Name")}
				value={displayName}
				readOnly={pending}
				maxLength={60}
				autoComplete="name"
				onValue={setDisplayName}
			/>
			<TextField
				label={t("密码", "Password")}
				type="password"
				value={password}
				readOnly={pending}
				maxLength={200}
				autoComplete="new-password"
				hint={
					problem === null
						? t("至少 8 个字符。", "At least 8 characters.")
						: undefined
				}
				onValue={setPassword}
			/>
			<FormError text={problem?.text() ?? null} error={problem?.error} />
			<button
				type="submit"
				className="button button-primary button-block button-large"
				disabled={
					(needsOrgName && orgName.trim() === "") ||
					email.trim() === "" ||
					displayName.trim() === "" ||
					password === "" ||
					pending
				}
			>
				{pending ? pendingLabel : submitLabel}
			</button>
		</form>
	);
};

const signupErrorText = (error: ClientError) => {
	if (isApiError(error, "forbidden")) {
		return t(
			"这台服务器暂未开放新建团队，请通过邀请链接加入。",
			"Team creation is disabled on this server. Use an invitation link to join.",
		);
	}
	if (isApiError(error, "too_many_attempts")) {
		return t(
			"注册请求太多了，请稍后再试。",
			"Too many sign-up requests. Try again later.",
		);
	}
	return errorText(error);
};

const SignupScreen = ({
	onSignedUp,
	onSignIn,
}: {
	onSignedUp: (user: User, orgId: OrgId) => void;
	onSignIn: () => void;
}) => {
	const [pending, setPending] = useState(false);
	return (
		<AuthPage
			title={t("创建团队", "Create team")}
			foot={
				<>
					<p>{t("已经有账号了？", "Already have an account?")}</p>
					<button
						type="button"
						className="link-button"
						disabled={pending}
						onClick={onSignIn}
					>
						{t("登录", "Sign in")}
					</button>
				</>
			}
		>
			<AccountForm
				fixedEmail={null}
				needsOrgName
				onPendingChange={setPending}
				submitLabel={t("创建团队并进入", "Create team and sign in")}
				pendingLabel={t("正在创建…", "Creating…")}
				describeError={signupErrorText}
				onSubmit={async ({ email, displayName, password, orgName }) => {
					const result = await api.signup({
						email,
						displayName,
						password,
						orgName,
					});
					if (!result.ok) return result.error;
					onSignedUp(result.value.user, result.value.orgId);
					return null;
				}}
			/>
		</AuthPage>
	);
};

export const SignInScreen = ({
	orgSignup,
	onSignedIn,
	onSignedUp,
}: {
	orgSignup: boolean;
	onSignedIn: (user: User) => void;
	onSignedUp: (user: User, orgId: OrgId) => void;
}) => {
	const [pending, setPending] = useState(false);
	const [signingUp, setSigningUp] = useState(false);
	if (orgSignup && signingUp) {
		return (
			<SignupScreen
				onSignedUp={onSignedUp}
				onSignIn={() => setSigningUp(false)}
			/>
		);
	}
	return (
		<AuthPage
			title={t("登录", "Sign in")}
			foot={
				orgSignup ? (
					<>
						<p>{t("有邀请链接可直接加入", "Use an invite link to join.")}</p>
						<button
							type="button"
							className="link-button"
							disabled={pending}
							onClick={() => setSigningUp(true)}
						>
							{t("创建团队", "Create team")}
						</button>
					</>
				) : (
					<p>
						{t(
							"注册仅限邀请，请联系交付所有者或管理员。",
							"Ask the owner or admin for an invite.",
						)}
					</p>
				)
			}
		>
			<SignInForm
				onPendingChange={setPending}
				fixedEmail={null}
				submitLabel={t("登录", "Sign in")}
				pendingLabel={t("正在登录…", "Signing in…")}
				onSubmit={async (credentials) => {
					const result = await api.login(credentials);
					if (!result.ok) return result.error;
					onSignedIn(result.value.user);
					return null;
				}}
			/>
		</AuthPage>
	);
};
