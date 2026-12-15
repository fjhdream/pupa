import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { devApiProxy } from "./vite.proxy.ts";

const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? 8787}`;

// react-markdown parses Markdown to HAST/JSX and never calls remark-stringify.
// Dropping remark-gfm's unused toMarkdown hook lets Rolldown tree-shake
// mdast-util-to-markdown out of the browser bundle.
const remarkGfmParseOnly = (): Plugin => ({
	name: "pupa-remark-gfm-parse-only",
	transform(code, id) {
		if (!id.replaceAll("\\", "/").endsWith("/remark-gfm/lib/index.js")) {
			return null;
		}
		const withoutImport = code.replace(
			"import {gfmFromMarkdown, gfmToMarkdown} from 'mdast-util-gfm'",
			"import {gfmFromMarkdown} from 'mdast-util-gfm'",
		);
		const withoutPush = withoutImport.replace(
			"toMarkdownExtensions.push(gfmToMarkdown(settings))",
			"",
		);
		return withoutImport !== code && withoutPush !== withoutImport
			? withoutPush
			: null;
	},
});

// The browser only validates contracts with Zod and never emits JSON Schema.
// Dropping Zod's unused toJSONSchema/processJSONSchema hooks lets Rolldown
// tree-shake to-json-schema and its schema processors out of dist/web while
// keeping aggregateChecks intact for schema metadata getters.
const zodParseOnly = (): Plugin => ({
	name: "pupa-zod-parse-only",
	transform(code, id) {
		if (!id.replaceAll("\\", "/").endsWith("/zod/v4/classic/schemas.js")) {
			return null;
		}
		const withoutImport = code.replace(
			/import\s*\{[^}]*createToJSONSchemaMethod[^}]*\}\s*from\s*["']\.\.\/core\/to-json-schema\.js["'];?\n?/,
			"",
		);
		const withoutProcessors = withoutImport.replace(
			/^\s*inst\._zod\.processJSONSchema\s*=.*$/gm,
			"",
		);
		const withoutStandardJson = withoutProcessors.replace(
			/jsonSchema:\s*\{\s*input:\s*createStandardJSONSchemaMethod\([^)]*\),\s*output:\s*createStandardJSONSchemaMethod\([^)]*\),?\s*\},?/,
			"",
		);
		const withoutMethod = withoutStandardJson.replace(
			/toJSONSchema\(params\)\s*\{\s*return\s+createToJSONSchemaMethod\(this,\s*\{\}\)\(params\);\s*\},?/,
			"",
		);
		// Contracts use z.email() and z.iso.datetime(). The deprecated string
		// methods such as z.string().email() pull in all formats, even unused ones.
		return withoutImport !== code &&
			withoutProcessors !== withoutImport &&
			withoutStandardJson !== withoutProcessors &&
			withoutMethod !== withoutStandardJson
			? withoutMethod.replace(
					/^ {4}\w+\(params\) \{\n {8}return this\.check\(core\._\w+\(Zod\w+, params\)\);\n {4}\},\n/gm,
					"",
				)
			: null;
	},
});

// react-markdown without rehype-raw or MDX never produces SVG, XML/XLink, or
// MDX nodes. Dropping those unused branches in hast-util-to-jsx-runtime and
// property-information lets Rolldown tree-shake svg/xlink/xml/xmlns tables and
// MDX helpers out of dist/web.
const hastHtmlOnly = (): Plugin => ({
	name: "pupa-hast-html-only",
	transform(code, id) {
		const norm = id.replaceAll("\\", "/");
		if (norm.endsWith("/hast-util-to-jsx-runtime/lib/index.js")) {
			const withoutImport = code.replace(
				"import {find, hastToReact, html, svg} from 'property-information'",
				"import {find, hastToReact, html} from 'property-information'",
			);
			const withoutOption = withoutImport.replace(
				"options.space === 'svg' ? svg : html",
				"html",
			);
			const withoutAssign = withoutOption.replaceAll(
				"schema = svg",
				"schema = html",
			);
			const withoutMdx = withoutAssign.replace(
				/if \(node\.type === 'mdxFlowExpression'[\s\S]*?return mdxEsm\(state, node\)\n\s*\}/,
				"",
			);
			// Neither Markdown nor our mention/reference handlers emit CSS
			// strings. GFM table alignment is assigned as a style object.
			const withoutCssParser = withoutMdx.replace(
				": parseStyle(state, String(value))",
				": undefined",
			);
			return withoutImport !== code &&
				withoutOption !== withoutImport &&
				withoutAssign !== withoutOption &&
				withoutMdx !== withoutAssign
				? withoutCssParser
				: null;
		}
		if (norm.endsWith("/property-information/index.js")) {
			// mdast already emits React property names (className, checked, etc.).
			// Keep ARIA and data-* mapping for GFM footnotes; all other names
			// pass through find() unaltered. No raw HTML attributes are parsed.
			const withoutImports = code
				.replace("import {html as htmlBase} from './lib/html.js'\n", "")
				.replace("import {svg as svgBase} from './lib/svg.js'\n", "")
				.replace("import {xlink} from './lib/xlink.js'\n", "")
				.replace("import {xmlns} from './lib/xmlns.js'\n", "")
				.replace("import {xml} from './lib/xml.js'\n", "");
			const withoutHtmlXml = withoutImports.replace(
				"export const html = merge([aria, htmlBase, xlink, xmlns, xml], 'html')",
				"export const html = merge([aria], 'html')",
			);
			const withoutSvg = withoutHtmlXml.replace(
				"export const svg = merge([aria, svgBase, xlink, xmlns, xml], 'svg')",
				"export const svg = html",
			);
			return withoutImports !== code &&
				withoutHtmlXml !== withoutImports &&
				withoutSvg !== withoutHtmlXml
				? withoutSvg
				: null;
		}
		return null;
	},
});

// mdast-util-to-hast imports @ungap/structured-clone only for single-argument
// structuredClone(val) calls; modern browsers and Electron 45 provide native
// structuredClone, so bundling the serialize/deserialize polyfill is dead weight.
const nativeStructuredClone = (): Plugin => ({
	name: "pupa-native-structured-clone",
	transform(_code, id) {
		if (
			!id
				.replaceAll("\\", "/")
				.endsWith("/@ungap/structured-clone/esm/index.js")
		) {
			return null;
		}
		return "export default globalThis.structuredClone;\n";
	},
});

// Absolute paths, so the build lands in the checkout's dist/web from any
// working directory. The server, the desktop app and e2e serve it from there.
export default defineConfig({
	root: fileURLToPath(new URL("./src", import.meta.url)),
	plugins: [
		react(),
		remarkGfmParseOnly(),
		hastHtmlOnly(),
		zodParseOnly(),
		nativeStructuredClone(),
	],
	build: {
		// Single JS entry with no modulepreload links: no fallback fetch observer needed.
		modulePreload: { polyfill: false },
		outDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
		emptyOutDir: true,
	},
	server: {
		proxy: {
			"/api/": devApiProxy(serverOrigin),
			"/object-transfer/": devApiProxy(serverOrigin),
		},
	},
});
