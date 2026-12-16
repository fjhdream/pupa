import type { ArtifactId } from "@pupa/contract/ids.ts";
import { Dialog } from "../../Dialog.tsx";
import { Spinner } from "../../icons.tsx";

export interface ConfirmFinalizeSnapshot {
	readonly expectedEditionNumber: number;
	readonly expectedLatestArtifactIds: ArtifactId[];
	readonly artifactIds: ArtifactId[];
	readonly summary: string;
	readonly previousEditionNumber?: number;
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
	return (
		<Dialog
			title={`定稿第 ${snapshot.expectedEditionNumber + 1} 版？`}
			onClose={onClose}
		>
			<div className="proof-change">
				<bdi>{deliveryTitle}</bdi>
				{snapshot.previousEditionNumber !== undefined && (
					<p>
						<span>
							当前版次 <strong>第 {snapshot.previousEditionNumber} 版</strong>
						</span>
						<span aria-hidden="true">→</span>
						<span>
							新版次 <strong>第 {snapshot.expectedEditionNumber + 1} 版</strong>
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
					定稿第 {snapshot.expectedEditionNumber + 1} 版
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
