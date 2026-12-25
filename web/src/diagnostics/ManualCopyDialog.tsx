import { useEffect, useRef } from "react";
import { Dialog } from "../Dialog.tsx";
import { t } from "../i18n.ts";
import { closeManualCopy, useManualCopyText } from "./hub.ts";

export const ManualCopyDialog = ({
	text,
	onClose,
}: {
	text: string;
	onClose: () => void;
}) => {
	const ref = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		ref.current?.focus({ preventScroll: true });
		ref.current?.select();
	}, []);
	return (
		<Dialog
			title={t("手动复制诊断信息", "Copy diagnostics manually")}
			onClose={onClose}
		>
			<p className="dialog-lead" data-copy="recovery">
				{t(
					"自动复制失败，请按 ⌘C 或 Ctrl+C 复制已选报告。",
					"Automatic copying failed. Press ⌘C or Ctrl+C to copy the selected report.",
				)}
			</p>
			<textarea
				ref={ref}
				className="diag-manual-area"
				readOnly
				value={text}
				aria-label={t("脱敏诊断报告", "Redacted diagnostic report")}
				onFocus={(e) => e.currentTarget.select()}
			/>
			<div className="dialog-actions">
				<button
					type="button"
					className="button button-primary"
					onClick={onClose}
				>
					{t("关闭", "Close")}
				</button>
			</div>
		</Dialog>
	);
};

export const ManualCopyDialogHost = () => {
	const text = useManualCopyText();
	useEffect(() => {
		if (text === null) return;
		return () => {
			if (document.activeElement === document.body) {
				document
					.querySelector<HTMLElement>(".account-trigger")
					?.focus({ preventScroll: true });
			}
		};
	}, [text]);
	return text === null ? null : (
		<ManualCopyDialog key={text} text={text} onClose={closeManualCopy} />
	);
};
