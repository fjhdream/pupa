import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const stylesheet = readFileSync(
	new URL("./styles.css", import.meta.url),
	"utf8",
);
const [lightRules = "", darkRules = ""] = stylesheet.split(
	':root[data-theme="dark"]',
);

const tokensIn = (rules: string) =>
	new Map(
		[...rules.matchAll(/(--[\w-]+):\s*#([0-9a-f]{6})\b/gi)].map(
			([, name = "", hex = ""]): [string, string] => [name, hex],
		),
	);

const luminance = (hex: string) => {
	const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((at) => {
		const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
		return channel <= 0.03928
			? channel / 12.92
			: ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

const contrast = (one: string, other: string) => {
	const [lighter = 0, darker = 0] = [luminance(one), luminance(other)].sort(
		(a, b) => b - a,
	);
	return (lighter + 0.05) / (darker + 0.05);
};

const textColours = [
	"--text",
	"--text-muted",
	"--text-faint",
	"--accent",
	"--danger",
	"--agent",
	"--success",
	"--warning",
];
const surfaces = [
	"--bg",
	"--bg-sidebar",
	"--surface",
	"--surface-sunken",
	"--surface-raised",
];
const readable = 4.5;

for (const [theme, rules] of [
	["light", lightRules],
	["dark", darkRules],
] as const) {
	test(`controls and focus contrast at least 3:1 in the ${theme} theme`, () => {
		const tokens = new Map([...tokensIn(lightRules), ...tokensIn(rules)]);
		for (const edge of ["--control-border", "--accent", "--danger"]) {
			for (const surface of surfaces) {
				const ratio = contrast(
					tokens.get(edge) ?? "",
					tokens.get(surface) ?? "",
				);
				assert.ok(
					ratio >= 3,
					`${edge} on ${surface} is ${ratio.toFixed(2)} to 1`,
				);
			}
		}
	});
	test(`every text colour is readable on every surface in the ${theme} theme`, () => {
		const tokens = new Map([...tokensIn(lightRules), ...tokensIn(rules)]);
		const tooFaint = textColours.flatMap((text) =>
			surfaces.flatMap((surface) => {
				const ratio = contrast(
					tokens.get(text) ?? "",
					tokens.get(surface) ?? "",
				);
				return ratio >= readable
					? []
					: [`${text} on ${surface} is ${ratio.toFixed(2)} to 1`];
			}),
		);
		for (const [fg, bg] of [
			["--on-agent", "--agent-fill"],
			["--on-human", "--human-fill"],
			["--on-accent", "--accent-fill"],
			["--on-accent", "--accent-fill-hover"],
			["--on-accent", "--danger-fill"],
			["--on-accent", "--danger-fill-hover"],
			["--accent", "--accent-soft"],
			["--agent", "--agent-soft"],
		] as const) {
			const ratio = contrast(tokens.get(fg) ?? "", tokens.get(bg) ?? "");
			if (ratio < readable)
				tooFaint.push(`${fg} on ${bg} is ${ratio.toFixed(2)} to 1`);
		}
		assert.deepEqual(tooFaint, []);
	});
}

for (const screen of ["ask-mode", "ask-server"]) {
	test(`desktop ${screen} keeps text, controls and focus readable in both themes`, () => {
		const page = readFileSync(
			new URL(`../../src/desktop/${screen}.ts`, import.meta.url),
			"utf8",
		);
		const themes = [...page.matchAll(/:root\s*\{([^}]+)\}/g)];
		assert.equal(themes.length, 2);
		for (const [, rules = ""] of themes) {
			const tokens = tokensIn(rules);
			function check(fg: string, bg: string, min: number) {
				const ratio = contrast(tokens.get(fg) ?? "", tokens.get(bg) ?? "");
				assert.ok(
					ratio >= min,
					`${screen} ${fg} on ${bg} is ${ratio.toFixed(2)} to 1`,
				);
			}
			check("--ink", "--paper", readable);
			check("--ink", "--wash", readable);
			check("--accent", "--paper", 3);
			if (screen === "ask-mode") {
				check("--line", "--paper", 3);
				check("--accent", "--wash", 3);
			} else {
				check("--control-border", "--paper", 3);
				for (const text of ["--ink-muted", "--warn", "--danger"]) {
					check(text, "--paper", readable);
				}
				check("--on-accent", "--accent-fill", readable);
				check("--on-accent", "--accent-fill-hover", readable);
			}
		}
	});
}
