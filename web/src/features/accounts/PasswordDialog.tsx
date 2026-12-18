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
	isApiError(error, "invalid_credentials")
		? t("当前密码不对。", "Incorrect current password.")
		: errorText(error);

const ChangeForm = ({
	email,
	onChanged,
	onClose,
}: {
	email: string;
	onChanged: () => void;
	onClose: () => void;
}) => {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [pending, setPending] = useState(false);
	const slow = useSlow(pending);
	const [problem, setProblem] = useState<AuthProblem | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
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
		<form className="form" noValidate onSubmit={submit}>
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
				value={current}
				maxLength={200}
				autoComplete="current-password"
				onValue={setCurrent}
			/>
			<TextField
				label={t("新密码", "New password")}
				type="password"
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
				<button type="button" className="button" onClick={onClose}>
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
};

export const PasswordDialog = ({
	email,
	onClose,
}: {
	email: string;
	onClose: () => void;
}) => {
	const [changed, setChanged] = useState(false);
	return (
		<Dialog title={t("修改密码", "Change password")} onClose={onClose}>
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
							onClick={onClose}
						>
							{t("完成", "Done")}
						</button>
					</div>
				</div>
			) : (
				<ChangeForm
					email={email}
					onChanged={() => setChanged(true)}
					onClose={onClose}
				/>
			)}
		</Dialog>
	);
};
