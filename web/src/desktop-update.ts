// Only the installed shell adds this metadata, before the page scripts run.
// The API and room banner also run in Node without a document.
type DesktopUpdate = { title: string; hint: string };
const browser = globalThis as {
	document?: {
		querySelector(selector: string): { dataset: DesktopUpdate } | null;
	};
};

export const desktopUpdate = browser.document?.querySelector(
	'meta[name="pupa-desktop"]',
)?.dataset;
