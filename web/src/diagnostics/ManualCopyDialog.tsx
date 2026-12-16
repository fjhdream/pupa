import { useEffect, useRef } from "react";
import { Dialog } from "../Dialog.tsx";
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
		<Dialog title="手动复制诊断信息" onClose={onClose}>
			<p className="dialog-lead">
				自动复制失败，请按 ⌘C 或 Ctrl+C 复制已选报告。
			</p>
			<textarea
				ref={ref}
				className="diag-manual-area"
				readOnly
				value={text}
				aria-label="脱敏诊断报告"
				onFocus={(e) => e.currentTarget.select()}
			/>
			<div className="dialog-actions">
				<button
					type="button"
					className="button button-primary"
					onClick={onClose}
				>
					关闭
				</button>
			</div>
		</Dialog>
	);
};

export const ManualCopyDialogHost = () => {
	const text = useManualCopyText();
	return text === null ? null : (
		<ManualCopyDialog key={text} text={text} onClose={closeManualCopy} />
	);
};
