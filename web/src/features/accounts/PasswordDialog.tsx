import { type FormEvent, useState } from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";
import {
	type AuthProblem,
	FormError,
	passwordProblem,
	TextField,
	useSlow,
} from "./AuthScreens.tsx";

const changeErrorText = (error: ClientError) =>
	error.kind === "network"
		? t(
				"无法确认密码是否已修改，请恢复连接后用新密码登录核实。",
				"Password change unconfirmed. Reconnect and try signing in with your new password.",
			)
		: isApiError(error, "invalid_credentials")
			? t("当前密码不对。", "Incorrect current password.")
			: errorText(error);

function focusDone(button: HTMLButtonElement | null) {
	return button?.focus();
}

function ChangeForm({
	pending,
	setPending,
	email,
	onChanged,
	onClose,
}: {
	pending: boolean;
	setPending: (value: boolean) => void;
	email: string;
	onChanged: () => void;
	onClose: () => void;
}) {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");

	const slow = useSlow(pending);
	const [problem, setProblem] = useState<AuthProblem | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (pending) return;
		const invalid = passwordProblem(next);
		setProblem(invalid);
		if (invalid !== null) return;
		setPending(true);
		const result = await api.changePassword({ current, next });
		setPending(false);
		if (result.ok) onChanged();
		else setProblem({ text: () => changeErrorText(result.error) });
	};

	return (
		<form
			className="form"
			noValidate
			onSubmit={submit}
			onChange={() => setProblem(null)}
		>
			<p className="dialog-lead" data-copy="permission">
				{t(
					"修改后，其他设备和浏览器将退出登录。",
					"Changing your password signs you out on all other devices and browsers.",
				)}
			</p>
			<input
				type="email"
				value={email}
				autoComplete="username"
				readOnly
				hidden
			/>
			<TextField
				label={t("当前密码", "Current password")}
				type="password"
				readOnly={pending}
				value={current}
				maxLength={200}
				autoComplete="current-password"
				onValue={setCurrent}
			/>
			<TextField
				label={t("新密码", "New password")}
				type="password"
				readOnly={pending}
				value={next}
				maxLength={200}
				autoComplete="new-password"
				hint={
					problem === null
						? t("至少 8 个字符。", "At least 8 characters.")
						: undefined
				}
				onValue={setNext}
			/>
			<FormError text={problem?.text() ?? null} />
			{slow && (
				<p className="form-status" role="status">
					{t(
						"正在核对当前密码，连续输错后最多需等 8 秒。",
						"Checking password (up to 8 seconds)",
					)}
				</p>
			)}
			<div className="dialog-actions">
				<button
					type="button"
					className="button"
					disabled={pending}
					onClick={onClose}
				>
					{t("取消", "Cancel")}
				</button>
				<button
					type="submit"
					className="button button-primary"
					disabled={current === "" || next === "" || pending}
				>
					{pending
						? t("正在修改…", "Changing…")
						: t("修改密码", "Change password")}
				</button>
			</div>
		</form>
	);
}

export const PasswordDialog = ({
	email,
	onClose,
}: {
	email: string;
	onClose: () => void;
}) => {
	const [pending, setPending] = useState(false);
	const [changed, setChanged] = useState(false);
	return (
		<Dialog
			busy={pending}
			title={t("修改密码", "Change password")}
			onClose={onClose}
		>
			{changed ? (
				<div className="form">
					<p className="dialog-lead" role="status" data-copy="permission">
						{t(
							"密码已修改，其他设备和浏览器均已退出登录。",
							"Password changed. All other devices and browsers have been signed out.",
						)}
					</p>
					<div className="dialog-actions">
						<button
							type="button"
							className="button button-primary"
							ref={focusDone}
							onClick={onClose}
						>
							{t("完成", "Done")}
						</button>
					</div>
				</div>
			) : (
				<ChangeForm
					pending={pending}
					setPending={setPending}
					email={email}
					onChanged={() => setChanged(true)}
					onClose={onClose}
				/>
			)}
		</Dialog>
	);
};
