import type { ArtifactId } from "@pupa/contract/ids.ts";
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import { Dialog } from "../../Dialog.tsx";
import { Spinner } from "../../icons.tsx";

export interface ConfirmFinalizeSnapshot {
	readonly expectedEditionNumber: number;
	readonly expectedLatestArtifactIds: ArtifactId[];
	readonly artifactIds: ArtifactId[];
	readonly summary: string;
	readonly previousEditionNumber?: number;
	readonly replaceArtifact?: {
		readonly name: string;
		readonly previousVersion?: number;
		readonly nextVersion: number;
	};
}

export function ProofSheet({
	modal,
	className,
	label,
	onClose,
	dialogRef,
	closeRef,
	children,
}: {
	readonly modal: boolean;
	readonly className: string;
	readonly label: string;
	readonly onClose: () => void;
	readonly dialogRef?: RefObject<HTMLDialogElement | null>;
	readonly closeRef: RefObject<HTMLButtonElement | null>;
	readonly children: ReactNode;
}) {
	const internalRef = useRef<HTMLDialogElement>(null);
	const activeDialogRef = dialogRef ?? internalRef;

	useLayoutEffect(() => {
		const opener = document.activeElement;
		const element = modal ? activeDialogRef.current : null;
		if (element !== null) {
			element.showModal();
		} else {
			closeRef.current?.focus({ preventScroll: true });
		}
		return () => {
			element?.close();
			if (opener instanceof HTMLElement && opener.isConnected) {
				opener.focus({ preventScroll: true });
			}
		};
	}, [modal, activeDialogRef, closeRef]);

	useEffect(() => {
		if (modal) {
			return;
		}
		function handleEscape(event: KeyboardEvent) {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				event.isComposing ||
				event.keyCode === 229 ||
				document.querySelector(
					'dialog[open], :popover-open, .member-rail, .app[data-nav="open"]',
				) !== null
			) {
				return;
			}
			event.preventDefault();
			onClose();
		}
		document.addEventListener("keydown", handleEscape);
		return () => document.removeEventListener("keydown", handleEscape);
	}, [modal, onClose]);

	return modal ? (
		<dialog
			className={className}
			aria-label={label}
			ref={activeDialogRef}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) {
					return;
				}
				event.preventDefault();
				onClose();
			}}
		>
			{children}
		</dialog>
	) : (
		<aside className={className} aria-label={label}>
			{children}
		</aside>
	);
}

interface FinalizeEditionDialogProps {
	readonly deliveryTitle: string;
	readonly snapshot: ConfirmFinalizeSnapshot;
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onConfirm: (snapshot: ConfirmFinalizeSnapshot) => void;
}

export function FinalizeEditionDialog({
	deliveryTitle,
	snapshot,
	busy,
	onClose,
	onConfirm,
}: FinalizeEditionDialogProps) {
	const nextEdition = snapshot.expectedEditionNumber + 1;
	const rep = snapshot.replaceArtifact;
	return (
		<Dialog title={`定稿第 ${nextEdition} 版？`} onClose={onClose}>
			<div className="proof-change">
				<bdi>
					{rep !== undefined && rep.name !== deliveryTitle
						? `${deliveryTitle} · ${rep.name}`
						: deliveryTitle}
				</bdi>
				{snapshot.previousEditionNumber !== undefined && (
					<p>
						<span>
							当前版次 <strong>第 {snapshot.previousEditionNumber} 版</strong>
						</span>
						<span aria-hidden="true">→</span>
						<span>
							新版次 <strong>第 {nextEdition} 版</strong>
						</span>
					</p>
				)}
				{rep !== undefined && (
					<p>
						<span>
							当前终稿{" "}
							<strong>
								{rep.previousVersion !== undefined
									? `v${rep.previousVersion}`
									: "原版本"}
							</strong>
						</span>
						<span aria-hidden="true">→</span>
						<span>
							新终稿 <strong>v{rep.nextVersion}</strong>
						</span>
					</p>
				)}
				<p>
					{snapshot.artifactIds.length === 0
						? "无文件直接定稿，保留讨论与贡献。"
						: `将锁定 ${snapshot.artifactIds.length} 项交付物快照。`}
				</p>
				{snapshot.previousEditionNumber !== undefined && (
					<p>历史版次印本仍可随时回看。</p>
				)}
				{rep !== undefined && <p>原版本仍可回看。</p>}
			</div>
			<form method="dialog" className="dialog-actions">
				<button type="submit" className="button">
					取消
				</button>
				<button
					type="button"
					className="button button-primary"
					disabled={busy}
					onClick={(event) => {
						event.currentTarget.closest("dialog")?.close();
						onConfirm(snapshot);
					}}
				>
					定稿第 {nextEdition} 版
				</button>
			</form>
		</Dialog>
	);
}

interface ReopenDeliveryDialogProps {
	readonly editionNumber: number;
	readonly reason: string;
	readonly busy: boolean;
	readonly reopening: boolean;
	readonly onReasonChange: (reason: string) => void;
	readonly onClose: () => void;
	readonly onConfirm: () => void;
}

export function ReopenDeliveryDialog({
	editionNumber,
	reason,
	busy,
	reopening,
	onReasonChange,
	onClose,
	onConfirm,
}: ReopenDeliveryDialogProps) {
	return (
		<Dialog
			title="发起新一轮修订？"
			onClose={() => {
				if (!busy) {
					onClose();
				}
			}}
		>
			<div className="proof-change">
				<p>第 {editionNumber} 版印本将永久保留。</p>
				<label className="field">
					<span className="field-label">修订说明（可选）</span>
					<input
						type="text"
						className="input"
						maxLength={400}
						value={reason}
						disabled={busy}
						placeholder="一句修订原因"
						onChange={(event) => onReasonChange(event.target.value)}
					/>
				</label>
			</div>
			<form method="dialog" className="dialog-actions">
				<button type="submit" className="button" disabled={busy}>
					取消
				</button>
				<button
					type="button"
					className="button button-primary"
					disabled={busy}
					onClick={(event) => {
						event.currentTarget.closest("dialog")?.close();
						onConfirm();
					}}
				>
					{reopening && <Spinner />}
					确认发起修订
				</button>
			</form>
		</Dialog>
	);
}
