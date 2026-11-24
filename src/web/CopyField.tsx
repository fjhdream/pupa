import { useEffect, useId, useState } from "react";
import { CheckIcon, CopyIcon } from "./icons.tsx";

type CopyState = "idle" | "copied" | "failed";

const copyText = {
	idle: "复制",
	copied: "已复制",
	failed: "复制失败",
} satisfies Record<CopyState, string>;

export const CopyButton = ({
	text,
	label,
}: {
	text: string;
	label: string;
}) => {
	const [state, setState] = useState<CopyState>("idle");
	useEffect(() => {
		if (state === "idle") return;
		const timer = setTimeout(() => setState("idle"), 2000);
		return () => clearTimeout(timer);
	}, [state]);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(text);
			setState("copied");
		} catch {
			setState("failed");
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
			{copyText[state]}
			<span className="sr-only" role="status">
				{state === "idle" ? "" : copyText[state]}
			</span>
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
				<CopyButton text={value} label={copyLabel} />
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
	<figure className="field copy-block">
		<figcaption className="field-label">{label}</figcaption>
		<div className="copy-block-body">
			<pre>
				<code>{value}</code>
			</pre>
			<CopyButton text={value} label={copyLabel} />
		</div>
	</figure>
);
