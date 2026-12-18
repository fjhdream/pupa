import { t } from "./i18n.ts";

// Only the installed shell adds this metadata, before the page scripts run.
// The API and room banner also run in Node without a document.
type DesktopUpdate = {
	title: string;
	hint: string;
	titleEn?: string;
	hintEn?: string;
};
const browser = globalThis as {
	document?: {
		querySelector(selector: string): { dataset: DesktopUpdate } | null;
	};
};

const data = browser.document?.querySelector(
	'meta[name="pupa-desktop"]',
)?.dataset;

export const desktopUpdate = data && {
	get title() {
		return t(data.title, data.titleEn ?? data.title);
	},
	get hint() {
		return t(data.hint, data.hintEn ?? data.hint);
	},
};
