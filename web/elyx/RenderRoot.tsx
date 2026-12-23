import type { ReactNode } from "react";
import proof from "../src/features/deliverables/artifact-proof.css?raw";
import styles from "../src/styles.css?raw";
import welcome from "../src/welcome.css?raw";
import { adapted } from "./in-place.ts";

// Elyx drops a `font` shorthand that reads a variable, so write it out in full.
function longhand(css: string) {
	return css.replace(
		/\bfont: (?:(\d{3}) )?([^;/]+?)(?: \/ ([\d.]+))? (var\(--font-\w+\));/g,
		(_, weight = "400", size, height = "normal", family) =>
			`font-weight: ${weight}; font-size: ${size}; line-height: ${height}; font-family: ${family};`,
	);
}

// in-place.ts draws the wordmark that these rules would cut out with a mask.
const wordmark = `.brand-mark, .notice-mark { background: none; color: var(--text); }
.brand-mark > svg, .notice-mark > svg { display: block; width: 100%; height: 100%; fill: currentColor; }`;

// What a browser's own stylesheet says: an open dialog is a block, and a popover
// that nothing has opened isn't drawn.
const browser = `dialog[open] { display: block; }
[popover] { display: none !important; }`;

// Elyx only approximates a grid track in percent, and drops a gap in percent.
const welcomeGrid =
	"div.welcome { grid-template-columns: minmax(0, 52fr) minmax(0, 44fr); gap: 40px; }";

const light = [
	browser,
	...[styles, welcome, proof].map(longhand),
	wordmark,
	welcomeGrid,
].join("\n");

// index.html sets data-theme on the page's root element, which a design doesn't
// have, so the dark theme's rule applies to :root itself.
const sheets = {
	light,
	dark: light.replaceAll(':root[data-theme="dark"]', ":root"),
};

export function RenderRoot({
	colorScheme = "light",
	children,
}: {
	colorScheme?: "light" | "dark";
	children?: ReactNode;
}) {
	return (
		<>
			<style>{sheets[colorScheme]}</style>
			{adapted(children)}
		</>
	);
}
