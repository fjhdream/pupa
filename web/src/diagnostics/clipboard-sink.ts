import { encodeClipboardMarkdownKv16KB } from "@pupa/contract/diagnostics/encode-text.ts";
import type {
	DiagnosticSink,
	SinkEmitResult,
} from "@pupa/contract/diagnostics/types.ts";
import { formatTextUtf8Bytes } from "@pupa/contract/diagnostics/utf8.ts";

export type DesktopClipboardWriteResult = {
	ok: boolean;
	bytes?: number;
	reason?: string;
};

export type DesktopDiagSnapshotRequest = {
	faultKind?: string;
	httpStatus?: number;
};

export type PupaDesktopDiagBridge = {
	writeClipboardText: (text: string) => Promise<DesktopClipboardWriteResult>;
	getDesktopDiagnostics?: (
		request?: DesktopDiagSnapshotRequest,
	) => Promise<Record<string, unknown> | undefined>;
};

export type DomParentLike = {
	append: (...nodes: unknown[]) => void;
	isConnected?: boolean;
};

export type DomElementLike = {
	closest: (selector: string) => DomParentLike | null;
};

export type WebClipboardContext = {
	anchorElement?: DomElementLike | null;
	copyParent?: DomParentLike | null;
	isCancelled?: () => boolean;
};

type TextAreaLike = {
	value: string;
	readOnly: boolean;
	style: Record<string, string>;
	setAttribute: (name: string, value: string) => void;
	focus: (options?: { preventScroll?: boolean }) => void;
	select: () => void;
	remove: () => void;
};

type DocumentLike = {
	activeElement?: {
		focus?: (options: { preventScroll: boolean }) => void;
	} | null;
	body: DomParentLike | null;
	visibilityState?: string;
	createElement: (tag: "textarea") => TextAreaLike;
	execCommand?: (command: string) => boolean;
};

export type WebGlobals = {
	window?: {
		isSecureContext?: boolean;
		pupaDesktopDiag?: PupaDesktopDiagBridge;
		addEventListener?: (
			type: string,
			listener: (event: Record<string, unknown>) => void,
		) => void;
		removeEventListener?: (
			type: string,
			listener: (event: Record<string, unknown>) => void,
		) => void;
	};
	document?: DocumentLike;
	navigator?: {
		platform?: string;
		userAgent?: string;
		onLine?: boolean;
		clipboard?: { writeText?: (text: string) => Promise<void> };
	};
	location?: { pathname?: string };
	pupaDesktopDiag?: PupaDesktopDiagBridge;
	__pupaPerf?: { snapshot?: () => Record<string, unknown> };
};

export const webGlobals = globalThis as unknown as WebGlobals;

export const getDesktopDiagBridge = (): PupaDesktopDiagBridge | undefined => {
	const raw = webGlobals.window?.pupaDesktopDiag ?? webGlobals.pupaDesktopDiag;
	return typeof raw?.writeClipboardText === "function" ? raw : undefined;
};

const getDoc = (): DocumentLike | undefined =>
	typeof webGlobals.document?.createElement === "function"
		? webGlobals.document
		: undefined;

export const captureCopyParent = (
	anchorElement?: DomElementLike | null,
): DomParentLike | null =>
	anchorElement?.closest("dialog") ?? getDoc()?.body ?? null;

const copySelection = (text: string, parent: DomParentLike | null): boolean => {
	const doc = getDoc();
	const target = parent?.isConnected === false ? doc?.body : parent;
	if (!doc || !target) return false;
	const area = doc.createElement("textarea");
	area.value = text;
	area.readOnly = true;
	area.setAttribute("aria-hidden", "true");
	Object.assign(area.style, {
		position: "fixed",
		top: "0",
		left: "0",
		opacity: "0",
	});
	const focused = doc.activeElement;
	target.append(area);
	try {
		area.focus({ preventScroll: true });
		area.select();
		return typeof doc.execCommand === "function" && doc.execCommand("copy");
	} catch {
		return false;
	} finally {
		area.remove();
		focused?.focus?.({ preventScroll: true });
	}
};

export const createWebClipboardSink =
	(): DiagnosticSink<WebClipboardContext> => ({
		id: "web-clipboard",
		async emit(bundle, context): Promise<SinkEmitResult> {
			const parent =
				context?.copyParent ?? captureCopyParent(context?.anchorElement);
			const text = encodeClipboardMarkdownKv16KB(bundle);
			const bytes = formatTextUtf8Bytes(text);

			if (context?.isCancelled?.()) {
				return { ok: false, reason: "account_changed" };
			}
			const bridge = getDesktopDiagBridge();
			if (bridge) {
				try {
					const res = await bridge.writeClipboardText(text);
					if (res.ok) {
						return {
							ok: true,
							method: "desktop-preload",
							bytes: res.bytes ?? bytes,
						};
					}
				} catch {}
				if (context?.isCancelled?.()) {
					return { ok: false, reason: "account_changed" };
				}
			}

			const clip = webGlobals.navigator?.clipboard;
			if (
				webGlobals.window?.isSecureContext &&
				typeof clip?.writeText === "function"
			) {
				try {
					await clip.writeText(text);
					return { ok: true, method: "navigator.clipboard", bytes };
				} catch {}
				if (context?.isCancelled?.()) {
					return { ok: false, reason: "account_changed" };
				}
			}

			if (copySelection(text, parent)) {
				return { ok: true, method: "execCommand", bytes };
			}
			return {
				ok: false,
				reason: "clipboard_unavailable",
				fallbackText: text,
			};
		},
	});
