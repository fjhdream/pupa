import { type MouseEvent, useEffect, useId, useState } from "react";
import { t } from "./i18n.ts";
import { CheckIcon, CopyIcon } from "./icons.tsx";

type CopyState = "idle" | "copied" | "failed";

const copyText = {
	get idle() {
		return t("复制", "Copy");
	},
	get copied() {
		return t("已复制", "Copied");
	},
	get failed() {
		return t("复制失败，重试", "Copy failed, retry");
	},
} satisfies Record<CopyState, string>;

const copySelection = (text: string, parent: ParentNode) => {
	const focused = document.activeElement;
	const area = document.createElement("textarea");
	area.value = text;
	area.readOnly = true;
	area.setAttribute("aria-hidden", "true");
	area.style.position = "fixed";
	area.style.top = "0";
	area.style.left = "0";
	area.style.opacity = "0";
	parent.append(area);
	area.select();
	try {
		return document.execCommand("copy");
	} catch {
		return false;
	} finally {
		area.remove();
		if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
	}
};

export const CopyButton = ({
	text,
	label,
}: {
	text: string;
	label: string;
}) => {
	const [state, setState] = useState<CopyState>("idle");
	useEffect(() => {
		if (state !== "copied") return;
		const timer = setTimeout(() => setState("idle"), 2000);
		return () => clearTimeout(timer);
	}, [state]);
	const copy = async (event: MouseEvent<HTMLButtonElement>) => {
		// Capture the dialog before the await. writeText rejects in the desktop
		// app, which denies clipboard-sanitized-write, and it is missing entirely
		// on an http origin that is not loopback. The selection copy still works
		// there, including inside the open dialog.
		const parent = event.currentTarget.closest("dialog") ?? document.body;
		try {
			await navigator.clipboard.writeText(text);
			setState("copied");
		} catch {
			setState(copySelection(text, parent) ? "copied" : "failed");
		}
	};
	return (
		<button
			type="button"
			className="button button-small copy-button"
			data-state={state}
			aria-label={label}
			onClick={copy}
		>
			{state === "copied" ? <CheckIcon /> : <CopyIcon />}
			<span aria-live="polite">{copyText[state]}</span>
		</button>
	);
};

export const CopyField = ({
	label,
	value,
	copyLabel,
}: {
	label: string;
	value: string;
	copyLabel: string;
}) => {
	const labelId = useId();
	return (
		<div className="field">
			<span id={labelId} className="field-label">
				{label}
			</span>
			<div className="copy-field">
				<input
					className="input input-mono"
					readOnly
					value={value}
					aria-labelledby={labelId}
					onFocus={(event) => event.target.select()}
				/>
				<CopyButton key={value} text={value} label={copyLabel} />
			</div>
		</div>
	);
};

export const CopyBlock = ({
	label,
	value,
	copyLabel,
}: {
	label: string;
	value: string;
	copyLabel: string;
}) => (
	<figure className="field copy-block" aria-label={label}>
		<div className="copy-block-head">
			<span className="field-label">{label}</span>
			<CopyButton key={value} text={value} label={copyLabel} />
		</div>
		<pre>
			<code>{value}</code>
		</pre>
	</figure>
);
