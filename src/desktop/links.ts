export type LinkAction = "stay" | "open-in-browser" | "block";

const browserProtocols = new Set(["http:", "https:", "mailto:"]);

export const classifyLink = (url: string, appOrigin: string): LinkAction => {
	if (!URL.canParse(url)) return "block";
	const target = new URL(url);
	if (
		(target.protocol === "https:" || target.protocol === "http:") &&
		target.origin === appOrigin
	)
		return "stay";
	return browserProtocols.has(target.protocol) ? "open-in-browser" : "block";
};
