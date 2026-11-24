import {
	type ComponentProps,
	type FormEvent,
	type ReactNode,
	useEffect,
	useId,
	useState,
} from "react";
import { DisplayName, Email, NewPassword, type User } from "../shared/api.ts";
import { api, type ClientError, errorText, isApiError } from "./api.ts";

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
	children: ReactNode;
	foot?: ReactNode;
}) => {
	const titleId = useId();
	useDocumentTitle(`${title} · Pupa`);
	return (
		<main className="auth">
			<section className="auth-card" aria-labelledby={titleId}>
				<div className="brand auth-brand">
					<span className="brand-mark" aria-hidden="true" />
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

const FormError = ({ text }: { text: string | null }) =>
	text === null ? null : (
		<p className="form-error" role="alert">
			{text}
		</p>
	);

const emailProblem = (email: string) =>
	Email.safeParse(email).success ? null : "请输入有效的邮箱地址。";

const TextField = ({
	label,
	hint,
	onValue,
	...input
}: Omit<ComponentProps<"input">, "id" | "className" | "onChange"> & {
	label: string;
	hint?: string;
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
				className="input"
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

export type Credentials = { email: string; password: string };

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
	const [problem, setProblem] = useState<string | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const invalid = emailProblem(email);
		setProblem(invalid);
		if (invalid !== null) return;
		setPending(true);
		const error = await onSubmit({ email, password });
		setPending(false);
		setProblem(error === null ? null : errorText(error));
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
			<FormError text={problem} />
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

export type NewAccount = Credentials & { displayName: string };

const accountProblem = ({ email, displayName, password }: NewAccount) =>
	emailProblem(email) ??
	(DisplayName.safeParse(displayName).success
		? null
		: "名字不能为空，最多 60 个字符。") ??
	(NewPassword.safeParse(password).success
		? null
		: "密码要有 8 到 200 个字符。");

export const AccountForm = ({
	fixedEmail,
	submitLabel,
	pendingLabel,
	onSubmit,
}: {
	fixedEmail: string | null;
	submitLabel: string;
	pendingLabel: string;
	onSubmit: (account: NewAccount) => Promise<ClientError | null>;
}) => {
	const [email, setEmail] = useState(fixedEmail ?? "");
	const [displayName, setDisplayName] = useState("");
	const [password, setPassword] = useState("");
	const [pending, setPending] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const account = { email, displayName, password };
		const invalid = accountProblem(account);
		setProblem(invalid);
		if (invalid !== null) return;
		setPending(true);
		const error = await onSubmit(account);
		setPending(false);
		setProblem(error === null ? null : errorText(error));
	};

	return (
		<form className="form" noValidate onSubmit={submit}>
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
			<FormError text={problem} />
			<button
				type="submit"
				className="button button-primary button-block button-large"
				disabled={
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

export const SetupScreen = ({
	onSignedIn,
	onStale,
}: {
	onSignedIn: (user: User) => void;
	onStale: () => void;
}) => (
	<AuthPage
		title="创建管理员账号"
		lead={
			<p>
				这台 Pupa
				服务器还没有账号。先创建管理员，之后其他人通过交付里的邀请链接加入。
			</p>
		}
	>
		<AccountForm
			fixedEmail={null}
			submitLabel="创建并进入"
			pendingLabel="正在创建…"
			onSubmit={async (account) => {
				const result = await api.setup(account);
				if (result.ok) {
					onSignedIn(result.value.user);
					return null;
				}
				if (isApiError(result.error, "setup_done")) onStale();
				return result.error;
			}}
		/>
	</AuthPage>
);

export const SignInScreen = ({
	onSignedIn,
}: {
	onSignedIn: (user: User) => void;
}) => (
	<AuthPage
		title="登录 Pupa"
		foot={
			<p>
				还没有账号？Pupa
				不开放注册。请交付的所有者邀请你，打开邀请链接就能创建账号并加入。
			</p>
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
