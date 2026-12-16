import { type FormEvent, useState } from "react";
import { api, type ClientError, errorText, isApiError } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import {
	FormError,
	passwordProblem,
	TextField,
	useSlow,
} from "./AuthScreens.tsx";

const changeErrorText = (error: ClientError) =>
	isApiError(error, "invalid_credentials")
		? "当前密码不对。"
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
	const [problem, setProblem] = useState<string | null>(null);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const invalid = passwordProblem(next);
		setProblem(invalid);
		if (invalid !== null) return;
		setPending(true);
		const result = await api.changePassword({ current, next });
		setPending(false);
		if (result.ok) onChanged();
		else setProblem(changeErrorText(result.error));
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
				label="当前密码"
				type="password"
				value={current}
				maxLength={200}
				autoComplete="current-password"
				onValue={setCurrent}
			/>
			<TextField
				label="新密码"
				type="password"
				value={next}
				maxLength={200}
				autoComplete="new-password"
				hint={problem === null ? "至少 8 个字符。" : undefined}
				onValue={setNext}
			/>
			<FormError text={problem} />
			{slow && (
				<p className="form-status" role="status">
					正在核对当前密码，连续输错后最多需等 8 秒。
				</p>
			)}
			<div className="dialog-actions">
				<button type="button" className="button" onClick={onClose}>
					取消
				</button>
				<button
					type="submit"
					className="button button-primary"
					disabled={current === "" || next === "" || pending}
				>
					{pending ? "正在修改…" : "修改密码"}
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
		<Dialog title="修改密码" onClose={onClose}>
			{changed ? (
				<div className="form">
					<p className="dialog-lead" role="status">
						密码已修改，其他设备和浏览器均已退出登录。
					</p>
					<div className="dialog-actions">
						<button
							type="button"
							className="button button-primary"
							onClick={onClose}
						>
							完成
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
