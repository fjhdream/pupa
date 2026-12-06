import type { User } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "../../Avatar.tsx";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { CopyField } from "../../CopyField.tsx";
import { Dialog } from "../../Dialog.tsx";

type UsersLoad =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; users: readonly User[] };

type Action = "reset" | "revoke";

type Step =
	| { kind: "idle" }
	| { kind: "confirming"; action: Action; error: ClientError | null }
	| { kind: "working"; action: Action }
	| { kind: "reset"; temporaryPassword: string }
	| { kind: "revoked"; count: number };

const actionErrorText = (error: ClientError) =>
	isApiError(error, "not_found") ? "找不到这个账号了。" : errorText(error);

const confirmation = (user: User, action: Action) => {
	switch (action) {
		case "reset":
			return {
				text: (
					<>
						重置后，{user.displayName}
						的旧密码立即失效，TA
						在所有设备上的登录都会退出。你会拿到一个临时密码，交给 TA 登录。
					</>
				),
				confirm: "确认重置",
				working: "正在重置…",
			};
		case "revoke":
			return {
				text: `撤销后，${user.displayName} 名下所有机器的令牌立即失效，正在运行的机器程序会退出。放在这些机器上的 Agent 还留在交付里，但不能再 @ 它们。TA 要重新添加机器，再添加一个放在新机器上的 Agent。这一步不能撤回。`,
				confirm: "确认撤销",
				working: "正在撤销…",
			};
		default: {
			const _exhaustive: never = action;
			return _exhaustive;
		}
	}
};

const TemporaryPassword = ({
	user,
	password,
	onDone,
}: {
	user: User;
	password: string;
	onDone: () => void;
}) => (
	<div className="user-reset">
		<CopyField
			label={`${user.displayName} 的临时密码`}
			value={password}
			copyLabel="复制临时密码"
		/>
		<p className="new-machine-warning">
			临时密码只显示这一次。Pupa 不发邮件，请你亲自把它交给 {user.displayName}
			，并请 TA 登录后在「修改密码」里换成自己的密码。
		</p>
		<div className="machine-confirm-actions">
			<button type="button" className="button button-small" onClick={onDone}>
				我已记下
			</button>
		</div>
	</div>
);

const RevokeResult = ({
	user,
	count,
	onDone,
}: {
	user: User;
	count: number;
	onDone: () => void;
}) => (
	<div className="user-reset">
		<p className="form-status" role="status">
			{count === 0
				? `${user.displayName} 名下没有机器，没有可撤销的。`
				: `已撤销 ${user.displayName} 的 ${count} 台机器。`}
		</p>
		<div className="machine-confirm-actions">
			<button type="button" className="button button-small" onClick={onDone}>
				知道了
			</button>
		</div>
	</div>
);

const UserRow = ({ user, isMe }: { user: User; isMe: boolean }) => {
	const [step, setStep] = useState<Step>({ kind: "idle" });
	const idle = () => setStep({ kind: "idle" });
	const confirm = async (action: Action) => {
		setStep({ kind: "working", action });
		switch (action) {
			case "reset": {
				const result = await api.resetPassword(user.id);
				setStep(
					result.ok
						? {
								kind: "reset",
								temporaryPassword: result.value.temporaryPassword,
							}
						: { kind: "confirming", action, error: result.error },
				);
				return;
			}
			case "revoke": {
				const result = await api.revokeMachinesOf(user.id);
				setStep(
					result.ok
						? { kind: "revoked", count: result.value.revoked }
						: { kind: "confirming", action, error: result.error },
				);
				return;
			}
			default: {
				const _exhaustive: never = action;
				return _exhaustive;
			}
		}
	};
	const panel = (() => {
		switch (step.kind) {
			case "idle":
				return null;
			case "confirming":
			case "working": {
				const {
					text,
					confirm: confirmLabel,
					working,
				} = confirmation(user, step.action);
				return (
					<div className="machine-confirm">
						<p>{text}</p>
						{step.kind === "confirming" && step.error !== null && (
							<p className="form-error" role="alert">
								{actionErrorText(step.error)}
							</p>
						)}
						<div className="machine-confirm-actions">
							<button
								type="button"
								className="button button-small"
								onClick={idle}
							>
								取消
							</button>
							<button
								type="button"
								className="button button-small button-danger"
								disabled={step.kind === "working"}
								onClick={() => confirm(step.action)}
							>
								{step.kind === "working" ? working : confirmLabel}
							</button>
						</div>
					</div>
				);
			}
			case "reset":
				return (
					<TemporaryPassword
						user={user}
						password={step.temporaryPassword}
						onDone={idle}
					/>
				);
			case "revoked":
				return <RevokeResult user={user} count={step.count} onDone={idle} />;
			default: {
				const _exhaustive: never = step;
				return _exhaustive;
			}
		}
	})();
	return (
		<li className="machine user-row">
			<div className="machine-main">
				<Avatar member={{ kind: "human", displayName: user.displayName }} />
				<span className="machine-text">
					<span className="machine-name">
						{user.displayName}
						{isMe && <span className="member-row-me">（你）</span>}
					</span>
					<span className="machine-meta">
						<span className="user-email">{user.email}</span>
					</span>
				</span>
				{user.isAdmin && <span className="badge badge-owner">管理员</span>}
				{!isMe && step.kind === "idle" && (
					<span className="user-actions">
						<button
							type="button"
							className="button button-small"
							aria-label={`重置 ${user.displayName} 的密码`}
							onClick={() =>
								setStep({ kind: "confirming", action: "reset", error: null })
							}
						>
							重置密码
						</button>
						<button
							type="button"
							className="button button-small"
							aria-label={`撤销 ${user.displayName} 的机器`}
							onClick={() =>
								setStep({ kind: "confirming", action: "revoke", error: null })
							}
						>
							撤销机器
						</button>
					</span>
				)}
			</div>
			{panel}
		</li>
	);
};

export const UsersDialog = ({
	me,
	onClose,
}: {
	me: User;
	onClose: () => void;
}) => {
	const [load, setLoad] = useState<UsersLoad>({ kind: "loading" });
	const fetchUsers = useCallback(async () => {
		const result = await api.users();
		setLoad(
			result.ok
				? { kind: "ready", users: result.value.users }
				: { kind: "failed", error: result.error },
		);
	}, []);
	useEffect(() => {
		void fetchUsers();
	}, [fetchUsers]);

	const body = (() => {
		switch (load.kind) {
			case "loading":
				return <p className="field-hint">正在载入用户…</p>;
			case "failed":
				return (
					<p className="form-error" role="alert">
						没能载入用户：{errorText(load.error)}
					</p>
				);
			case "ready":
				return (
					<ul className="machines" aria-label="用户">
						{load.users.map((user) => (
							<UserRow key={user.id} user={user} isMe={user.id === me.id} />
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
		<Dialog title="用户" onClose={onClose}>
			<div className="form">
				<p className="dialog-lead">
					这里列出这台服务器上的所有账号。有人忘了密码时，给 TA
					重置一个临时密码。账号可能被别人用过时，撤销 TA
					名下的所有机器。你自己的密码和机器，请在「修改密码」和「我的机器」里管理。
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
