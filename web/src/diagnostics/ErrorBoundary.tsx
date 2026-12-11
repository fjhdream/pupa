import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { BrandMark } from "../BrandMark.tsx";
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
					aria-label="页面出现异常"
				>
					<div className="brand auth-brand">
						<BrandMark />
						Pupa
					</div>
					<h1 className="auth-title">页面出现异常</h1>
					<div className="auth-lead">
						<p>
							当前视图渲染失败。你可以复制脱敏后的诊断信息反馈问题，或刷新页面恢复。
						</p>
					</div>
					<div className="diag-auth-actions">
						<CopyDiagnosticsAction
							fault={fault}
							label="复制诊断信息"
							className="button-block button-large"
						/>
						<button
							type="button"
							className="button button-primary button-block button-large"
							onClick={() => window.location.reload()}
						>
							刷新页面
						</button>
					</div>
				</section>
			</main>
		);
	}
}
