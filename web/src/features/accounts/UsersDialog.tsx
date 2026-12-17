import type { User } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useRef, useState } from "react";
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
				text: `重置后，${user.displayName} 的旧密码立即失效，所有设备都会退出登录。请将临时密码交给本人。`,
				confirm: "确认重置",
				working: "正在重置…",
			};
		case "revoke":
			return {
				text: `${user.displayName} 的所有机器令牌将立即失效，机器程序会退出。原 Agent 留在交付中，无法再 @。需重新添加机器和 Agent。撤销不可恢复。`,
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
		<p className="new-machine-warning" role="alert">
			临时密码只显示这一次。Pupa 不发邮件，请交给 {user.displayName}{" "}
			本人，登录后立即修改。
		</p>
		<div className="machine-confirm-actions">
			<button
				type="button"
				className="button button-small button-primary"
				onClick={onDone}
			>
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

const UserRow = ({
	user,
	isMe,
	step,
	setStep,
	disabled,
}: {
	user: User;
	isMe: boolean;
	step: Step;
	setStep: (step: Step) => void;
	disabled: boolean;
}) => {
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
								disabled={step.kind === "working"}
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
				<Avatar
					member={{
						kind: "human",
						userId: user.id,
						displayName: user.displayName,
					}}
				/>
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
							disabled={disabled}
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
							disabled={disabled}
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
	const [active, setActive] = useState<{ id: User["id"]; step: Step } | null>(
		null,
	);
	const [leaving, setLeaving] = useState(false);
	const list = useRef<HTMLUListElement>(null);
	const working = active?.step.kind === "working";
	const hasPassword = active?.step.kind === "reset";
	function requestClose() {
		if (working) return;
		if (!hasPassword) return onClose();
		setLeaving(true);
	}
	useEffect(() => {
		if (hasPassword && !leaving) {
			list.current
				?.querySelector<HTMLInputElement>(".user-reset input")
				?.focus();
		}
	}, [hasPassword, leaving]);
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
					<ul ref={list} className="machines" aria-label="用户">
						{load.users.map((user) => (
							<UserRow
								key={user.id}
								user={user}
								isMe={user.id === me.id}
								step={active?.id === user.id ? active.step : { kind: "idle" }}
								setStep={(step) => setActive({ id: user.id, step })}
								disabled={working || hasPassword}
							/>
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
		<Dialog
			title="用户"
			onClose={onClose}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) return;
				event.preventDefault();
				requestClose();
			}}
		>
			<div className="form">
				{body}
				<div className="dialog-actions">
					<button
						type="button"
						className="button"
						disabled={working}
						onClick={requestClose}
					>
						关闭用户列表
					</button>
				</div>
			</div>
			{leaving && (
				<Dialog title="关闭用户列表？" onClose={() => setLeaving(false)}>
					<div className="form">
						<p className="dialog-lead">
							关闭后将无法再查看临时密码，请先复制并交给本人。
						</p>
						<div className="dialog-actions">
							<button
								type="button"
								className="button"
								onClick={() => setLeaving(false)}
							>
								返回复制
							</button>
							<button
								type="button"
								className="button button-danger"
								onClick={(event) => {
									// Close the top layer first so the list can restore its opener.
									event.currentTarget.closest("dialog")?.close();
									onClose();
								}}
							>
								仍然关闭
							</button>
						</div>
					</div>
				</Dialog>
			)}
		</Dialog>
	);
};
