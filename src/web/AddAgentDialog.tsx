import { type FormEvent, useId, useState } from "react";
import { ClaudeModel, Handle, handleFromName } from "../shared/events.ts";
import type { DeliveryId } from "../shared/ids.ts";
import { api, type ClientError, errorText } from "./api.ts";
import { Dialog } from "./Dialog.tsx";

export const modelLabels = {
	"claude-opus-5-5": "Opus 5.5",
	"claude-sonnet-5-5": "Sonnet 5.5",
	"claude-haiku-5-5": "Haiku 5.5",
	"claude-fable-5-2": "Fable 5.2",
} satisfies Record<ClaudeModel, string>;

const defaultModel: ClaudeModel = "claude-opus-5-5";

export const AddAgentDialog = ({
	deliveryId,
	onClose,
}: {
	deliveryId: DeliveryId;
	onClose: () => void;
}) => {
	const id = useId();
	const [name, setName] = useState("Claude");
	const [typedHandle, setTypedHandle] = useState<string | null>(null);
	const [model, setModel] = useState<ClaudeModel>(defaultModel);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);

	const handle = typedHandle ?? handleFromName(name) ?? "";
	const handleMalformed = handle !== "" && !Handle.safeParse(handle).success;
	const handleTaken = error?.kind === "api" && error.code === "handle_taken";
	const handleProblem = handleTaken
		? `@${handle} 已经被这个交付的成员占用了，换一个提及名。`
		: handleMalformed
			? "提及名以小写字母或数字开头，只能包含小写字母、数字、- 和 _，最多 32 个字符。"
			: null;

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setPending(true);
		setError(null);
		const result = await api.addAgent(deliveryId, {
			handle,
			displayName: name,
			agent: { runner: "claude-code", model },
		});
		setPending(false);
		if (result.ok) onClose();
		else setError(result.error);
	};

	return (
		<Dialog title="添加 Agent" onClose={onClose}>
			<form className="form" onSubmit={submit}>
				<p className="dialog-lead">
					Agent 通过本机的 Claude Code
					在这个交付的工作目录里工作，会自己运行命令；高风险操作会被拒绝。
				</p>
				<div className="field-row">
					<label className="field">
						<span className="field-label">名称</span>
						<input
							className="input"
							value={name}
							maxLength={60}
							required
							onChange={(event) => setName(event.target.value)}
						/>
					</label>
					<label className="field">
						<span className="field-label">提及名</span>
						<span className="input-affix">
							<span className="input-prefix" aria-hidden="true">
								@
							</span>
							<input
								className="input input-mono"
								value={handle}
								maxLength={32}
								required
								spellCheck={false}
								autoCapitalize="off"
								autoComplete="off"
								aria-invalid={handleProblem !== null}
								aria-describedby={`${id}-handle`}
								onChange={(event) => {
									setTypedHandle(event.target.value.toLowerCase());
									setError(null);
								}}
							/>
						</span>
					</label>
				</div>
				<p
					id={`${id}-handle`}
					className={handleProblem === null ? "field-hint" : "field-error"}
				>
					{handleProblem ??
						`在消息里写 @${handle || "提及名"} 就能把工作交给它。`}
				</p>
				<label className="field">
					<span className="field-label">模型</span>
					<select
						className="input"
						value={model}
						onChange={(event) => {
							const picked = ClaudeModel.safeParse(event.target.value);
							if (picked.success) setModel(picked.data);
						}}
					>
						{ClaudeModel.options.map((option) => (
							<option key={option} value={option}>
								{option === defaultModel
									? `${modelLabels[option]}（默认）`
									: modelLabels[option]}
							</option>
						))}
					</select>
				</label>
				{error !== null && !handleTaken && (
					<p className="form-error" role="alert">
						{errorText(error)}
					</p>
				)}
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						取消
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={
							name.trim() === "" || handle === "" || handleMalformed || pending
						}
					>
						{pending ? "正在添加…" : "添加 Agent"}
					</button>
				</div>
			</form>
		</Dialog>
	);
};
