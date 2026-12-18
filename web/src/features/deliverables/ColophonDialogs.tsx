import type { ArtifactId } from "@pupa/contract/ids.ts";
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import { Dialog, openModal } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";
import { Spinner } from "../../icons.tsx";

export interface ConfirmFinalizeSnapshot {
	readonly expectedEditionNumber: number;
	readonly expectedLatestArtifactSeq: number;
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
			openModal(element);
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
			onClose={(event) => {
				if (!event.currentTarget.open) onClose();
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
		<Dialog
			title={t(
				`定稿第 ${nextEdition} 版？`,
				`Sign off on Edition ${nextEdition}?`,
			)}
			onClose={onClose}
		>
			<div className="proof-change">
				<bdi>
					{rep !== undefined && rep.name !== deliveryTitle
						? `${deliveryTitle} · ${rep.name}`
						: deliveryTitle}
				</bdi>
				{snapshot.previousEditionNumber !== undefined && (
					<p className="proof-change-row">
						<span>{t("交付印本", "Delivery edition")}</span>
						<strong>
							<span className="sr-only">
								{t("当前版次", "Current edition")}{" "}
							</span>
							{t(
								`第 ${snapshot.previousEditionNumber} 版`,
								`Edition ${snapshot.previousEditionNumber}`,
							)}
						</strong>
						<span aria-hidden="true">→</span>
						<strong>
							<span className="sr-only">{t("新版次", "New edition")} </span>
							{t(`第 ${nextEdition} 版`, `Edition ${nextEdition}`)}
						</strong>
					</p>
				)}
				{rep !== undefined && (
					<p className="proof-change-row">
						<span>{t("文件终稿", "Final file version")}</span>
						<strong>
							<span className="sr-only">
								{t("当前终稿", "Current final version")}{" "}
							</span>
							{rep.previousVersion !== undefined
								? `v${rep.previousVersion}`
								: t("原版本", "Previous")}
						</strong>
						<span aria-hidden="true">→</span>
						<strong>
							<span className="sr-only">
								{t("新终稿", "New final version")}{" "}
							</span>
							v{rep.nextVersion}
						</strong>
					</p>
				)}
				<p data-copy="recovery">
					{snapshot.artifactIds.length === 0
						? t(
								"无文件直接定稿，保留讨论与贡献。",
								"Sign off without files and keep the discussion and contributions.",
							)
						: t(
								`将锁定 ${snapshot.artifactIds.length} 项交付物快照。`,
								`This locks a snapshot of ${snapshot.artifactIds.length} ${snapshot.artifactIds.length === 1 ? "deliverable" : "deliverables"}.`,
							)}
				</p>
				{snapshot.previousEditionNumber !== undefined ? (
					<p>
						{rep === undefined
							? t(
									"历史版次印本仍可随时回看。",
									"Past editions remain available.",
								)
							: t(
									"历史印本和原文件版本均可回看。",
									"Keeps old editions and file versions.",
								)}
					</p>
				) : (
					rep !== undefined && (
						<p>{t("原版本仍可回看。", "The prior version stays available.")}</p>
					)
				)}
			</div>
			<form method="dialog" className="dialog-actions">
				<button type="submit" className="button">
					{t("取消", "Cancel")}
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
					{t(`定稿第 ${nextEdition} 版`, `Sign off on Edition ${nextEdition}`)}
				</button>
			</form>
		</Dialog>
	);
}

interface ReopenDeliveryDialogProps {
	readonly editionNumber: number;
	readonly reason: string;
	readonly error: string | null;
	readonly busy: boolean;
	readonly reopening: boolean;
	readonly onReasonChange: (reason: string) => void;
	readonly onClose: () => void;
	readonly onConfirm: () => void;
}

export function ReopenDeliveryDialog({
	editionNumber,
	reason,
	error,
	busy,
	reopening,
	onReasonChange,
	onClose,
	onConfirm,
}: ReopenDeliveryDialogProps) {
	return (
		<Dialog
			title={t("发起新一轮修订？", "Start a revision?")}
			onClose={onClose}
		>
			<div className="proof-change">
				<p>
					{t(
						`第 ${editionNumber} 版印本将永久保留。`,
						`Edition ${editionNumber} will be kept permanently.`,
					)}
				</p>
				<label className="field">
					<span className="field-label">
						{t("修订说明（可选）", "Revision note (optional)")}
					</span>
					<input
						type="text"
						className="input"
						maxLength={400}
						value={reason}
						disabled={busy}
						placeholder={t("一句修订原因", "Why revise?")}
						onChange={(event) => onReasonChange(event.target.value)}
					/>
				</label>
				{error !== null && (
					<p className="field-error" role="alert">
						{error}
					</p>
				)}
			</div>
			<form method="dialog" className="dialog-actions">
				<button type="submit" className="button" disabled={busy}>
					{t("取消", "Cancel")}
				</button>
				<button
					type="button"
					className="button button-primary"
					disabled={busy}
					onClick={onConfirm}
				>
					{reopening && <Spinner />}
					{t("确认发起修订", "Start a revision")}
				</button>
			</form>
		</Dialog>
	);
}
