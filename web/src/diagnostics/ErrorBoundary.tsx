import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { BrandMark } from "../BrandMark.tsx";
import { t } from "../i18n.ts";
import { LanguagePicker } from "../LanguagePicker.tsx";
import { CopyDiagnosticsAction } from "./CopyDiagnosticsAction.tsx";
import { deriveRenderCrashFault, recordRenderCrash } from "./hub.ts";

export class RootErrorBoundary extends Component<
	{ children: ReactNode },
	{ fault: DiagnosticFault | null }
> {
	override state: { fault: DiagnosticFault | null } = { fault: null };

	static getDerivedStateFromError(error: unknown) {
		return { fault: deriveRenderCrashFault(error) };
	}

	override componentDidCatch(error: Error, info: ErrorInfo): void {
		const stack = info.componentStack || undefined;
		recordRenderCrash(error, stack);
		if (stack) this.setState({ fault: deriveRenderCrashFault(error, stack) });
	}

	override render(): ReactNode {
		const { fault } = this.state;
		if (!fault) return this.props.children;
		return (
			<main className="auth">
				<section
					className="auth-card diag-error-fallback"
					role="alert"
					aria-label={t("页面出现异常", "Something went wrong")}
				>
					<div className="brand auth-brand">
						<BrandMark />
					</div>
					<h1 className="auth-title">
						{t("页面出现异常", "Something went wrong")}
					</h1>
					<div className="auth-lead">
						<p>
							{t(
								"刷新可重试，诊断信息已脱敏。",
								"Refresh to try again. Sensitive details have been removed from the diagnostic report.",
							)}
						</p>
					</div>
					<div className="diag-auth-actions">
						<CopyDiagnosticsAction
							fault={fault}
							label={t("复制诊断信息", "Copy diagnostics")}
							className="button-block button-large"
						/>
						<button
							type="button"
							className="button button-primary button-block button-large"
							onClick={() => window.location.reload()}
						>
							{t("刷新页面", "Refresh page")}
						</button>
					</div>
					<LanguagePicker />
				</section>
			</main>
		);
	}
}
