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
		const norm = id.replaceAll("\\", "/");
		// Browser callers only branch on safeParse().success/.data and show Pupa's
		// own Chinese copy, so Zod's 5 KB English issue-formatting dictionary is unused.
		if (norm.endsWith("/zod/v4/locales/en.js")) {
			return 'export default function () { return { localeError: () => "Invalid input" }; }\n';
		}
		if (norm.endsWith("/zod/v4/classic/errors.js")) {
			const trimmed = code.replace(
				/^\s*_lazyMethod\(proto,\s*"(?:format|flatten)"[^\n]+\n/gm,
				"",
			);
			return trimmed !== code ? trimmed : null;
		}
		if (!norm.endsWith("/zod/v4/classic/schemas.js")) {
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
		// Browser callers only use synchronous parse() and safeParse(); drop unused
		// async/codec prototype methods so core/parse.js async & codec helpers shake out.
		const withoutUnusedParse = withoutMethod.replace(
			/\s*parseAsync:\s*async function _parseAsync[\s\S]*?safeDecodeAsync\(data,\s*params\)\s*\{[^}]*\},/,
			"\n    safeParse(data, params) {\n        return parse.safeParse(this, data, params);\n    },",
		);
		// Browser contracts have no recursive z.lazy schemas and validate acyclic
		// JSON payloads; skipping Zod's default cycle memoizer matches zod/mini and
		// lets Rolldown tree-shake core/memoizer.js (12 KB) out of dist/web.
		const withoutMemoizer = withoutUnusedParse.replace(
			/function _ensureDefaultMemoizer\(\)\s*\{\s*if \(!core\.globalConfig\.memoizer\)\s*core\.config\(\{ memoizer: core\.memoizer\(\) \}\);\s*\}/,
			"function _ensureDefaultMemoizer() {}",
		);
		// Contracts use z.email() and z.iso.datetime(). The deprecated string
		// methods such as z.string().email() pull in all formats, even unused ones.
		return withoutImport !== code &&
			withoutProcessors !== withoutImport &&
			withoutStandardJson !== withoutProcessors &&
			withoutMethod !== withoutStandardJson &&
			withoutUnusedParse !== withoutMethod &&
			withoutMemoizer !== withoutUnusedParse
			? withoutMemoizer.replace(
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

const serverOnlyWebApiSchemas = [
	"SetupRequest",
	"LoginRequest",
	"ChangePasswordRequest",
	"CreateDeliveryRequest",
	"AgentPlacement",
	"machinePlacement",
	"addAgentFields",
	"AddAgentRequest",
	"PostMessageRequest",
	"CreateImageUploadRequest",
	"PromoteImageRequest",
	"AcceptArtifactRequest",
	"UpdateWorkspacePolicyRequest",
	"RequestWorkspaceSyncRequest",
	"CreateInviteRequest",
	"SignupWithInviteRequest",
	"CreateMachineRequest",
	"CreateOrgRequest",
	"CreateOrgInviteRequest",
	"SetCapabilityRequest",
	"SignupRequest",
	"inDelivery",
	"inOrg",
	"byToken",
] as const;

const stripDeclaration = (source: string, name: string): string => {
	const match = new RegExp(`^(export )?const ${name} = `, "m").exec(source);
	if (match === null) return source;
	const start = match.index;
	let i = start + match[0].length;
	let depth = 0;
	let quote: string | null = null;
	for (; i < source.length; i += 1) {
		const ch = source[i];
		if (quote !== null) {
			if (ch === "\\") i += 1;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			quote = ch;
		} else if (ch === "(" || ch === "{" || ch === "[") {
			depth += 1;
		} else if (ch === ")" || ch === "}" || ch === "]") {
			depth -= 1;
		} else if (ch === ";" && depth === 0) {
			return `${source.slice(0, start)}${match[1] ?? ""}const ${name} = undefined as never;${source.slice(i + 1)}`;
		}
	}
	return source;
};

// The browser only parses server replies with webApi.<route>.reply and builds
// URLs from webApi.<route>.pattern; it never calls server-side request body or
// path-param schemas, nor the test/script-only `paths` table. Stripping those
// server/test-only definitions lets Rolldown tree-shake them out of dist/web.
const webApiReplyOnly = (): Plugin => ({
	name: "pupa-web-api-reply-only",
	enforce: "pre",
	transform(code, id) {
		if (
			!id.replaceAll("\\", "/").endsWith("/packages/contract/src/web-api.ts")
		) {
			return null;
		}
		const marker = "export const webApi = {";
		const start = code.indexOf(marker);
		if (start === -1) return null;
		const end = code.indexOf("\n} as const;", start);
		if (end === -1) return null;
		let head = code.slice(0, start);
		for (const name of serverOnlyWebApiSchemas) {
			head = stripDeclaration(head, name);
		}
		const block = code
			.slice(start, end)
			.replace(/^\t\t(?:body|params):\s*[^\n]+\n/gm, "");
		const rest = code
			.slice(end)
			.replace(/\nexport const paths = \{[\s\S]*?\n\} as const;/, "");
		const next = `${head}${block}${rest}`;
		return next !== code ? next : null;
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
		webApiReplyOnly(),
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
