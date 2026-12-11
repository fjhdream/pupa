import type {
	CausalContext,
	DiagnosticFault,
} from "@pupa/contract/diagnostics/types.ts";
import { type MouseEvent, useEffect, useState } from "react";
import { CheckIcon, CopyIcon } from "../icons.tsx";
import {
	buildManualDiagnosticFault,
	copyDiagnostics,
	shouldShowCopyDiagnostics,
} from "./hub.ts";

export type CopyDiagnosticsActionProps = {
	fault?: DiagnosticFault;
	causal?: Partial<CausalContext>;
	variant?: "inline" | "banner" | "menu";
	label?: string;
	showDot?: boolean;
	className?: string;
};

export const CopyDiagnosticsAction = ({
	fault,
	causal,
	variant = "inline",
	label,
	showDot = false,
	className,
}: CopyDiagnosticsActionProps) => {
	const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
	useEffect(() => {
		if (state === "idle") return;
		const t = setTimeout(() => setState("idle"), 2000);
		return () => clearTimeout(t);
	}, [state]);

	if (fault && !shouldShowCopyDiagnostics(fault, variant)) return null;

	const shown =
		state === "copied"
			? "已复制"
			: state === "manual"
				? "手动复制"
				: (label ?? (variant === "menu" ? "复制诊断信息" : "复制诊断"));

	const onClick = async (e: MouseEvent<HTMLButtonElement>) => {
		const anchorElement = e.currentTarget;
		const r = fault ? { fault, causal } : buildManualDiagnosticFault();
		const res = await copyDiagnostics(r.fault, {
			causal: causal ? { ...r.causal, ...causal } : r.causal,
			anchorElement,
		});
		setState(res.ok ? "copied" : "manual");
	};

	const base =
		variant === "menu"
			? "nav-button diag-menu-btn"
			: `button button-small diag-copy-btn${variant === "banner" ? " diag-copy-banner" : ""}`;

	return (
		<button
			type="button"
			className={className ? `${base} ${className}` : base}
			data-diag-copy={variant}
			data-state={state}
			data-silent-alert={showDot ? "true" : undefined}
			onClick={(e) => void onClick(e)}
		>
			{state === "copied" ? <CheckIcon /> : <CopyIcon />}
			<span aria-live="polite">{shown}</span>
			{showDot && <span className="diag-dot" aria-hidden="true" />}
		</button>
	);
};
