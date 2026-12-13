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
					Pupa
				</div>
				<h1 id={titleId} className="auth-title">
					{title}
				</h1>
				{lead !== undefined && <div className="auth-lead">{lead}</div>}
				{children}
				{foot !== undefined && <div className="auth-foot">{foot}</div>}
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

const emailProblem = (email: string) =>
	Email.safeParse(email).success ? null : "请输入有效的邮箱地址。";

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
	return slow;
};

export const passwordProblem = (password: string) =>
	NewPassword.safeParse(password).success ? null : "密码要有 8 到 200 个字符。";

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
		label="邮箱"
		type="email"
		value={value}
		readOnly={fixed}
		autoComplete="username"
		spellCheck={false}
		autoCapitalize="off"
		hint={fixed ? "邀请只发给这个邮箱，不能更改。" : undefined}
		onValue={onValue}
	/>
);

type Credentials = { email: string; password: string };

export const SignInForm = ({
	fixedEmail,
	submitLabel,
	pendingLabel,
	onSubmit,
}: {
	fixedEmail: string | null;
	submitLabel: string;
	pendingLabel: string;
	onSubmit: (credentials: Credentials) => Promise<ClientError | null>;
}) => {
	const [email, setEmail] = useState(fixedEmail ?? "");
	const [password, setPassword] = useState("");
	const [pending, setPending] = useState(false);
	const slow = useSlow(pending);
	const [problem, setProblem] = useState<{
		text: string;
		error?: ClientError;
	} | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const invalid = emailProblem(email);
		if (invalid !== null) {
			setProblem({ text: invalid });
			return;
		}
		setProblem(null);
		setPending(true);
		const error = await onSubmit({ email, password });
		setPending(false);
		setProblem(error === null ? null : { text: errorText(error), error });
	};

	return (
		<form className="form" noValidate onSubmit={submit}>
			<EmailField
				value={email}
				fixed={fixedEmail !== null}
				onValue={setEmail}
			/>
			<TextField
				label="密码"
				type="password"
				value={password}
				autoComplete="current-password"
				onValue={setPassword}
			/>
			<FormError text={problem?.text ?? null} error={problem?.error} />
			{slow && (
				<p className="form-status" role="status">
					Pupa 正在核对密码。同一个邮箱连续输错几次后，每次核对最多要等 8 秒。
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
	code: string;
	orgName: string;
};

const accountProblem = (
	{ email, displayName, password, orgName }: NewAccount,
	needsOrgName: boolean,
) =>
	(needsOrgName && !OrgName.safeParse(orgName).success
		? "团队名称不能为空，最多 60 个字符。"
		: null) ??
	emailProblem(email) ??
	(DisplayName.safeParse(displayName).success
		? null
		: "名字不能为空，最多 60 个字符。") ??
	passwordProblem(password);

export const AccountForm = ({
	fixedEmail,
	needsCode,
	needsOrgName = false,
	submitLabel,
	pendingLabel,
	describeError = errorText,
	onSubmit,
}: {
	fixedEmail: string | null;
	needsCode: boolean;
	needsOrgName?: boolean;
	submitLabel: string;
	pendingLabel: string;
	describeError?: (error: ClientError) => string;
	onSubmit: (account: NewAccount) => Promise<ClientError | null>;
}) => {
	const [email, setEmail] = useState(fixedEmail ?? "");
	const [displayName, setDisplayName] = useState("");
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [orgName, setOrgName] = useState("");
	const [pending, setPending] = useState(false);
	const [problem, setProblem] = useState<{
		text: string;
		error?: ClientError;
	} | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const account = { email, displayName, password, code, orgName };
		const invalid = accountProblem(account, needsOrgName);
		if (invalid !== null) {
			setProblem({ text: invalid });
			return;
		}
		setProblem(null);
		setPending(true);
		const error = await onSubmit(account);
		setPending(false);
		setProblem(error === null ? null : { text: describeError(error), error });
	};

	return (
		<form className="form" noValidate onSubmit={submit}>
			{needsCode && (
				<TextField
					label="设置码"
					value={code}
					maxLength={100}
					autoComplete="off"
					spellCheck={false}
					autoCapitalize="characters"
					mono
					placeholder="XXXX-XXXX-XXXX"
					hint="服务器每次启动都会换一个设置码，请用最近一次启动时写下的那个。"
					onValue={setCode}
				/>
			)}
			{needsOrgName && (
				<TextField
					label="团队名称"
					value={orgName}
					maxLength={60}
					autoComplete="organization"
					placeholder="例如：设计组"
					onValue={setOrgName}
				/>
			)}
			<EmailField
				value={email}
				fixed={fixedEmail !== null}
				onValue={setEmail}
			/>
			<TextField
				label="名字"
				value={displayName}
				maxLength={60}
				autoComplete="name"
				placeholder="别人在交付里看到的名字"
				onValue={setDisplayName}
			/>
			<TextField
				label="密码"
				type="password"
				value={password}
				maxLength={200}
				autoComplete="new-password"
				hint="至少 8 个字符。"
				onValue={setPassword}
			/>
			<FormError text={problem?.text ?? null} error={problem?.error} />
			<button
				type="submit"
				className="button button-primary button-block button-large"
				disabled={
					(needsCode && code.trim() === "") ||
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

const setupErrorText = (error: ClientError) =>
	isApiError(error, "forbidden")
		? "设置码不对。请从服务器日志里 server.setup_code 那一行重新复制，注意用最近一次启动时的那个。"
		: errorText(error);

export const SetupScreen = ({
	needsCode,
	onSignedIn,
	onStale,
}: {
	needsCode: boolean;
	onSignedIn: (user: User) => void;
	onStale: () => void;
}) => (
	<AuthPage
		title="创建管理员账号"
		lead={
			<>
				<p>
					这台 Pupa
					服务器还没有账号。先创建管理员，之后其他人通过交付里的邀请链接加入。
				</p>
				{needsCode && (
					<p>
						其他电脑能访问这台服务器，所以创建管理员要填设置码。设置码写在服务器的日志里，在{" "}
						<code className="setup-code-line">server.setup_code</code> 那一行。
					</p>
				)}
			</>
		}
	>
		<AccountForm
			fixedEmail={null}
			needsCode={needsCode}
			submitLabel="创建并进入"
			pendingLabel="正在创建…"
			describeError={setupErrorText}
			onSubmit={async ({ email, displayName, password, code }) => {
				const result = await api.setup({
					email,
					displayName,
					password,
					code: needsCode ? code : undefined,
				});
				if (result.ok) {
					onSignedIn(result.value.user);
					return null;
				}
				if (
					isApiError(result.error, "setup_done") ||
					(!needsCode && isApiError(result.error, "forbidden"))
				) {
					onStale();
				}
				return result.error;
			}}
		/>
	</AuthPage>
);

const signupErrorText = (error: ClientError) =>
	isApiError(error, "forbidden")
		? "这台服务器现在不开放创建团队。请服务器的管理员为你创建。"
		: errorText(error);

const SignupScreen = ({
	onSignedUp,
	onSignIn,
}: {
	onSignedUp: (user: User, orgId: OrgId) => void;
	onSignIn: () => void;
}) => (
	<AuthPage
		title="创建团队"
		lead={<p>创建你的 Pupa 账号和团队。之后可以邀请同事加入团队。</p>}
		foot={
			<>
				<p>已经有账号了？</p>
				<button
					type="button"
					className="button button-block button-large"
					onClick={onSignIn}
				>
					登录
				</button>
			</>
		}
	>
		<AccountForm
			fixedEmail={null}
			needsCode={false}
			needsOrgName
			submitLabel="创建团队并进入"
			pendingLabel="正在创建…"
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

export const SignInScreen = ({
	orgSignup,
	onSignedIn,
	onSignedUp,
}: {
	orgSignup: boolean;
	onSignedIn: (user: User) => void;
	onSignedUp: (user: User, orgId: OrgId) => void;
}) => {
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
			title="登录 Pupa"
			foot={
				orgSignup ? (
					<>
						<p>
							还没有账号？可以创建一个团队，也可以打开别人发给你的邀请链接加入。
						</p>
						<button
							type="button"
							className="button button-block button-large"
							onClick={() => setSigningUp(true)}
						>
							创建团队
						</button>
					</>
				) : (
					<p>
						还没有账号？Pupa
						不开放注册。请交付的所有者或管理员邀请你，打开邀请链接就能创建账号并加入。
					</p>
				)
			}
		>
			<SignInForm
				fixedEmail={null}
				submitLabel="登录"
				pendingLabel="正在登录…"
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

export const OpenLinkScreen = () => (
	<AuthPage
		title="用启动链接打开 Pupa"
		lead={
			<>
				<p>这个 Pupa 只给这台电脑用，不用登录。请打开它启动时给出的链接。</p>
				<p>
					桌面应用会自己打开它。用{" "}
					<code className="setup-code-line">pnpm local</code>{" "}
					启动的，链接在日志里{" "}
					<code className="setup-code-line">local.open</code> 那一行。
				</p>
			</>
		}
	/>
);
