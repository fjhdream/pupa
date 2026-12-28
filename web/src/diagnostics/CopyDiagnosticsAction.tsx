import type {
	CausalContext,
	DiagnosticFault,
} from "@pupa/contract/diagnostics/types.ts";
import { type MouseEvent, useEffect, useState } from "react";
import { t } from "../i18n.ts";
import { CheckIcon, CopyIcon } from "../icons.tsx";
import {
	buildHttpFault,
	type ClientError,
	causalFromClientError,
} from "./http.ts";
import {
	buildManualDiagnosticFault,
	copyDiagnostics,
	shouldShowCopyDiagnostics,
} from "./hub.ts";

export type CopyDiagnosticsActionProps = {
	fault?: DiagnosticFault;
	clientError?: ClientError | null;
	primarySlice?: "http" | "workspaces" | "images";
	uiMessageShown?: string;
	causal?: Partial<CausalContext>;
	variant?: "inline" | "banner" | "menu";
	label?: string;
	showDot?: boolean;
	className?: string;
};

export const CopyDiagnosticsAction = ({
	fault,
	clientError,
	primarySlice,
	uiMessageShown,
	causal,
	variant = "inline",
	label,
	showDot = false,
	className,
}: CopyDiagnosticsActionProps) => {
	const [state, setState] = useState<
		"idle" | "copying" | "copied" | "manual" | "failed"
	>("idle");
	useEffect(() => {
		if (state !== "copied" && state !== "manual") return;
		const timer = setTimeout(() => setState("idle"), 2000);
		return () => clearTimeout(timer);
	}, [state]);

	const resolvedFault =
		fault ??
		(clientError != null
			? buildHttpFault(clientError, { primarySlice, uiMessageShown })
			: undefined);
	const actionableFault =
		resolvedFault !== undefined &&
		shouldShowCopyDiagnostics(resolvedFault, variant)
			? resolvedFault
			: undefined;
	if (
		variant === "menu"
			? !showDot && state === "idle" && !actionableFault
			: !actionableFault
	) {
		return null;
	}

	const shown =
		state === "failed"
			? t("采集失败，重试", "Capture failed, retry")
			: state === "copying"
				? t("正在复制…", "Copying…")
				: state === "copied"
					? t("已复制", "Copied")
					: state === "manual"
						? t("手动复制", "Copy manually")
						: (label ??
							(variant === "menu"
								? t("复制诊断信息", "Copy diagnostics")
								: t("复制诊断", "Copy diagnostics")));

	const onClick = async (e: MouseEvent<HTMLButtonElement>) => {
		if (state === "copying") return;
		const anchorElement = e.currentTarget;
		const r = actionableFault
			? { fault: actionableFault }
			: buildManualDiagnosticFault();
		const merged =
			clientError != null || causal || r.causal
				? {
						...r.causal,
						...(clientError != null
							? causalFromClientError(clientError)
							: undefined),
						...causal,
					}
				: undefined;
		setState("copying");
		try {
			const res = await copyDiagnostics(r.fault, {
				causal: merged,
				anchorElement,
			});
			setState(
				res.ok
					? "copied"
					: res.fallbackText !== undefined
						? "manual"
						: "failed",
			);
		} catch {
			setState("failed");
		}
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
			aria-busy={state === "copying" || undefined}
			data-silent-alert={showDot ? "true" : undefined}
			onClick={(e) => void onClick(e)}
		>
			{state === "copied" ? <CheckIcon /> : <CopyIcon />}
			<span aria-live="polite">{shown}</span>
			{showDot && <span className="diag-dot" aria-hidden="true" />}
		</button>
	);
};
