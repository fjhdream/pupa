import { useCallback, useEffect, useState } from "react";
import type { User } from "../shared/api.ts";
import { Avatar } from "./Avatar.tsx";
import { api, type ClientError, errorText, isApiError } from "./api.ts";
import { CopyField } from "./CopyField.tsx";
import { Dialog } from "./Dialog.tsx";

type UsersLoad =
	| { kind: "loading" }
	| { kind: "failed"; error: ClientError }
	| { kind: "ready"; users: readonly User[] };

type Reset =
	| { kind: "idle" }
	| { kind: "confirming"; error: ClientError | null }
	| { kind: "resetting" }
	| { kind: "done"; temporaryPassword: string };

const resetErrorText = (error: ClientError) =>
	isApiError(error, "not_found") ? "找不到这个账号了。" : errorText(error);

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

const UserRow = ({ user, isMe }: { user: User; isMe: boolean }) => {
	const [reset, setReset] = useState<Reset>({ kind: "idle" });
	const confirm = async () => {
		setReset({ kind: "resetting" });
		const result = await api.resetPassword(user.id);
		setReset(
			result.ok
				? { kind: "done", temporaryPassword: result.value.temporaryPassword }
				: { kind: "confirming", error: result.error },
		);
	};
	const panel = (() => {
		switch (reset.kind) {
			case "idle":
				return null;
			case "confirming":
			case "resetting":
				return (
					<div className="machine-confirm">
						<p>
							重置后，{user.displayName}
							的旧密码立即失效，TA
							在所有设备上的登录都会退出。你会拿到一个临时密码，交给 TA 登录。
						</p>
						{reset.kind === "confirming" && reset.error !== null && (
							<p className="form-error" role="alert">
								{resetErrorText(reset.error)}
							</p>
						)}
						<div className="machine-confirm-actions">
							<button
								type="button"
								className="button button-small"
								onClick={() => setReset({ kind: "idle" })}
							>
								取消
							</button>
							<button
								type="button"
								className="button button-small button-danger"
								disabled={reset.kind === "resetting"}
								onClick={confirm}
							>
								{reset.kind === "resetting" ? "正在重置…" : "确认重置"}
							</button>
						</div>
					</div>
				);
			case "done":
				return (
					<TemporaryPassword
						user={user}
						password={reset.temporaryPassword}
						onDone={() => setReset({ kind: "idle" })}
					/>
				);
			default: {
				const _exhaustive: never = reset;
				return _exhaustive;
			}
		}
	})();
	return (
		<li className="machine">
			<div className="machine-main">
				<Avatar member={{ kind: "human", displayName: user.displayName }} />
				<span className="machine-text">
					<span className="machine-name">
						{user.displayName}
						{isMe && <span className="member-row-me">（你）</span>}
					</span>
					<span className="machine-meta">
						<span>{user.email}</span>
					</span>
				</span>
				{user.isAdmin && <span className="badge badge-owner">管理员</span>}
				{!isMe && reset.kind === "idle" && (
					<button
						type="button"
						className="button button-small"
						aria-label={`重置 ${user.displayName} 的密码`}
						onClick={() => setReset({ kind: "confirming", error: null })}
					>
						重置密码
					</button>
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
					重置一个临时密码。改你自己的密码请用「修改密码」。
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
