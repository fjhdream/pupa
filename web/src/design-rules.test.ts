import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

type Container = {
	selector?: string;
	name?: string;
	params?: string;
	parent?: Container;
};
type Declaration = {
	prop: string;
	value: string;
	parent: Container;
	source: { start: { line: number } };
};

// Use Vite's CSS parser so comments, nesting and multiline declarations are handled as in the build.
const { parse } = createRequire(import.meta.resolve("vite"))("postcss") as {
	parse(css: string): {
		walkDecls(visit: (decl: Declaration) => void): void;
		walkAtRules(visit: (rule: Container) => void): void;
	};
};

const namedColors = new Set(
	`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
	cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
	darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
	darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
	firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
	hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
	lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
	lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
	mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream
	mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
	paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown
	royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow
	springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(
		/\s+/,
	),
);

function hasColor(value: string) {
	const css = value.replace(/url\([^)]*\)|"[^"]*"|'[^']*'/gi, "").toLowerCase();
	return (
		/#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color|device-cmyk)\(/.test(
			css,
		) || css.match(/[\w-]+/g)?.some((word) => namedColors.has(word))
	);
}

const families = new Set([
	"-apple-system",
	"BlinkMacSystemFont",
	"Segoe UI",
	"PingFang SC",
	"Hiragino Sans GB",
	"Microsoft YaHei",
	"Noto Sans CJK SC",
	"system-ui",
	"sans-serif",
	"Times New Roman",
	"Songti SC",
	"STSong",
	"Noto Serif CJK SC",
	"Noto Serif SC",
	"SimSun",
	"Georgia",
	"ui-serif",
	"serif",
	"ui-monospace",
	"SF Mono",
	"SFMono-Regular",
	"Menlo",
	"Consolas",
	"Liberation Mono",
	"monospace",
]);

const light = new Map<string, string>();
const dark = new Map<string, string>();
const colors: string[] = [];
const fonts: string[] = [];
let focus = false;
let reducedMotion = false;
const src = new URL("./", import.meta.url);
for (const file of globSync("**/*.css", { cwd: src })) {
	const sheet = parse(readFileSync(new URL(file, src), "utf8"));
	sheet.walkAtRules(({ name, params }) => {
		if (
			name === "font-face" ||
			(name === "import" && /fonts\./i.test(params ?? ""))
		)
			fonts.push(`${file}: @${name} ${params}`);
	});
	sheet.walkDecls(({ prop, value, parent, source }) => {
		const selector = parent.selector ?? "";
		const theme =
			selector === ":root"
				? light
				: /^:root\[data-theme\s*=\s*["']?dark["']?\]$/.test(selector)
					? dark
					: undefined;
		const token = file === "styles.css" && theme && prop.startsWith("--");
		const location = `${file}:${source.start.line} ${prop}: ${value}`;
		if (token) theme.set(prop, value);
		else if (hasColor(value)) colors.push(location);

		if (/^--font-(sans|serif|mono)$/.test(prop)) {
			if (
				!token ||
				!value
					.split(",")
					.every((name) =>
						families.has(name.trim().replace(/^["']|["']$/g, "")),
					)
			)
				fonts.push(location);
		}
		if (/^font(-family)?$/i.test(prop) && !/^(inherit|unset)$/.test(value)) {
			const stack = value.match(/var\(\s*--font-(sans|serif|mono)\s*\)$/)?.[0];
			if (
				!stack ||
				(prop.toLowerCase() === "font-family" && value !== stack) ||
				/,\s*var\(\s*--font-/.test(value)
			)
				fonts.push(location);
		}

		if (
			selector.includes(":focus-visible") &&
			!selector.includes(":has(") &&
			/^(outline|box-shadow|border|background)(-color)?$/.test(prop) &&
			!/^(none|0|transparent)$/.test(value)
		)
			focus = true;
		if (
			/animation|transition|duration|scroll-behavior/.test(prop) &&
			/^(none|auto|0(?:\.0+)?m?s?)\b/.test(value)
		) {
			for (let node: Container | undefined = parent; node; node = node.parent) {
				if (
					node.name === "media" &&
					/prefers-reduced-motion\s*:\s*reduce\b/.test(node.params ?? "")
				)
					reducedMotion = true;
			}
		}
	});
}

test("print paper, sidebar, ink and primary fill have light and dark tokens", () => {
	const palette = {
		"--bg": "#fffefa",
		"--bg-sidebar": "#f6f5ef",
		"--text": "#23231f",
		"--accent-fill": "#c63b19",
	};
	for (const key of Object.keys(palette))
		assert.ok(dark.get(key), `Missing dark ${key}`);
	assert.deepEqual(
		Object.fromEntries(
			Object.keys(palette).map((key) => [key, light.get(key)?.toLowerCase()]),
		),
		palette,
	);
});

test("the shared touch target is at least 44 CSS pixels in both themes", () => {
	for (const theme of [light, dark]) {
		const target =
			theme.get("--touch-target") ?? light.get("--touch-target") ?? "";
		assert.match(target, /^\d+px$/);
		assert.ok(Number(target.slice(0, -2)) >= 44, target);
	}
});

test("only root theme tokens contain literal colours", () =>
	assert.deepEqual(colors, []));
test("type uses approved system stacks through font tokens", () => {
	assert.deepEqual(fonts, []);
	for (const kind of ["sans", "mono", "serif"])
		assert.ok(light.get(`--font-${kind}`), `Missing --font-${kind}`);
});
test("the wordmark uses the shared mask and the illustration stays in the welcome story", () => {
	for (const file of globSync("**/*.{css,jsx,tsx}", { cwd: src })) {
		const source = readFileSync(new URL(file, src), "utf8");
		if (file === "styles.css") {
			assert.match(source, /mask:\s*url\([^)]*pupa\.svg/);
		} else {
			assert.doesNotMatch(source, /\bpupa\.svg\b/, `${file} 请复用 BrandMark`);
		}
		if (file !== "Welcome.tsx" && file !== "Story.tsx") {
			assert.doesNotMatch(
				source,
				/seven-and-a-half\.webp/,
				`${file} 七张半插画仅限欢迎页和故事页`,
			);
		}
	}
});
test("the wordmark, app icons and mode screen share one p outline", () => {
	const mark = readFileSync(new URL("pupa.svg", src), "utf8");
	const outline = mark.match(/<path id="p" d="([^"]+)"/)?.[1];
	assert.ok(outline);
	assert.match(mark, /<use href="#p"/);
	for (const file of [
		"public/icon.svg",
		"public/icon-dark.svg",
		"../../src/desktop/app-icon.svg",
		"../../src/desktop/ask-mode.ts",
	]) {
		const source = readFileSync(new URL(file, src), "utf8");
		assert.ok(source.includes(`d="${outline}"`), file);
	}
});
test("keyboard focus has a visible treatment", () => assert.ok(focus));
test("reduced motion disables nonessential effects", () =>
	assert.ok(reducedMotion));
