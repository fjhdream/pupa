import { type ReactNode, useEffect, useId, useRef } from "react";

export const Dialog = ({
	title,
	onClose,
	children,
}: {
	title: string;
	onClose: () => void;
	children: ReactNode;
}) => {
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	useEffect(() => {
		const dialog = ref.current;
		if (dialog !== null && !dialog.open) dialog.showModal();
	}, []);
	return (
		<dialog
			ref={ref}
			className="dialog"
			aria-labelledby={titleId}
			onClose={onClose}
		>
			<h2 id={titleId} className="dialog-title">
				{title}
			</h2>
			{children}
		</dialog>
	);
};
