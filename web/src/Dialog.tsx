import {
	type ReactEventHandler,
	type ReactNode,
	useEffect,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useRef,
} from "react";

const nativeLayers = "dialog[open], :popover-open";
const drawer = '.app[data-nav="open"]';
const above = {
	nav: nativeLayers,
	members: `${nativeLayers}, ${drawer}`,
	agreement: `${nativeLayers}, ${drawer}, .member-rail, .artifact-proof`,
};

export const usePanelEscape = (
	active: boolean,
	layer: keyof typeof above,
	close: () => void,
) => {
	const dismiss = useEffectEvent(close);
	useEffect(() => {
		if (!active) return;
		const onKey = (event: KeyboardEvent) => {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				event.isComposing ||
				event.keyCode === 229 ||
				document.querySelector(above[layer])
			)
				return;
			event.preventDefault();
			dismiss();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [active, layer]);
};

export const Dialog = ({
	title,
	onCancel,
	onClose,
	children,
}: {
	title: string;
	onCancel?: ReactEventHandler<HTMLDialogElement>;
	onClose: () => void;
	children: ReactNode;
}) => {
	const ref = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	// Close before React removes the element so the browser restores focus.
	useLayoutEffect(() => {
		const dialog = ref.current;
		return () => dialog?.close();
	}, []);
	useEffect(() => {
		ref.current?.showModal();
	}, []);
	return (
		<dialog
			ref={ref}
			className="dialog"
			aria-labelledby={titleId}
			onCancel={onCancel}
			onClose={(event) => {
				if (!event.currentTarget.open) onClose();
			}}
		>
			<h2 id={titleId} className="dialog-title">
				{title}
			</h2>
			{children}
		</dialog>
	);
};
