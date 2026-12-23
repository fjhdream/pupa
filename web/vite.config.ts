import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { interfaceCopy } from "./vite.copy.ts";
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

const unusedZodMethods = [
	"register",
	"superRefine",
	"exactOptional",
	"nullish",
	"nonoptional",
	"array",
	"or",
	"and",
	"transform",
	"prefault",
	"readonly",
	"describe",
	"meta",
	"isOptional",
	"isNullable",
	"apply",
	'get "~standard"',
	'set "~standard"',
	"get description",
	"includes",
	"startsWith",
	"endsWith",
	"length",
	"nonempty",
	"lowercase",
	"uppercase",
	"normalize",
	"toUpperCase",
	"slugify",
	"gt",
	"gte",
	"lt",
	"lte",
	"multipleOf",
	"step",
	"finite",
	"safe",
	"negative",
	"nonpositive",
	"keyof",
	"catchall",
	"passthrough",
	"loose",
	"strip",
	"safeExtend",
	"merge",
	"pick",
	"omit",
	"partial",
	"exactPartial",
	"required",
	"unwrap",
	"with",
] as const;

function stripProtoMethods(source: string, names: readonly string[]): string {
	const pattern = new RegExp(
		`^ {4}(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\([^)]*\\) \\{[\\s\\S]*?^ {4}\\},\\n`,
		"gm",
	);
	return source.replace(pattern, "");
}

// The browser only validates contracts with Zod and never emits JSON Schema
// or reads schema metadata getters. Dropping Zod's unused JSON Schema hooks,
// aggregateChecks getters, and unreferenced schema prototype methods lets
// Rolldown tree-shake those helpers out of dist/web.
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
			return [
				'import * as core from "../core/index.js";',
				'import { $ZodError } from "../core/index.js";',
				'const initializer = (inst, issues) => { $ZodError.init(inst, issues); inst.name = "ZodError"; };',
				'export const ZodError = /*@__PURE__*/ core.$constructor("ZodError", initializer);',
				'export const ZodRealError = /*@__PURE__*/ core.$constructor("ZodError", initializer, undefined, { Parent: Error });\n',
			].join("\n");
		}
		if (norm.endsWith("/zod/v4/core/errors.js")) {
			return [
				'import { $constructor } from "./core.js";',
				"const initializer = (inst, def) => {",
				'\tinst.name = "$ZodError";',
				"\tinst.issues = def;",
				'\tinst.message = "Invalid input";',
				"};",
				'export const $ZodError = $constructor("$ZodError", initializer);',
				'export const $ZodRealError = $constructor("$ZodError", initializer, undefined, { Parent: Error });',
				"export const flattenError = undefined;",
				"export const formatError = undefined;",
				"export const treeifyError = undefined;",
				"export const prettifyError = undefined;",
				"export const toDotPath = () => '';\n",
			].join("\n");
		}
		if (
			norm.endsWith("/zod/v4/classic/external.js") ||
			norm.endsWith("/zod/v4/core/index.js")
		) {
			const trimmed = code.replace(
				/^export \{ toJSONSchema \} from ["'][^"']+json-schema-processors\.js["'];?\n?/gm,
				"",
			);
			return trimmed !== code ? trimmed : null;
		}
		// The page never hands a schema to another library, so the Standard Schema
		// interface has no reader.
		if (norm.endsWith("/zod/v4/core/schemas.js")) {
			const trimmed = stripProtoMethods(code, [
				'get "~standard"',
				'set "~standard"',
			]);
			return trimmed !== code ? trimmed : null;
		}
		if (!norm.endsWith("/zod/v4/classic/schemas.js")) {
			return null;
		}
		const withoutImport = code
			.replace(
				/import\s*\{[^}]*createToJSONSchemaMethod[^}]*\}\s*from\s*["']\.\.\/core\/to-json-schema\.js["'];?\n?/,
				"",
			)
			.replace(
				/import\s*\*\s*as\s+processors\s+from\s*["']\.\.\/core\/json-schema-processors\.js["'];?\n?/,
				"",
			);
		const withoutDerived = withoutImport.replace(
			/\/\*@__PURE__\*\/ util\.derived\(\{[\s\S]*?\n\}, /g,
			"/*@__PURE__*/ ((m) => m)(",
		);
		const withoutProcessors = withoutDerived.replace(
			/^\s*inst\._zod\.processJSONSchema\s*=.*$/gm,
			"",
		);
		const withoutMethod = withoutProcessors.replace(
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
		const withoutUnusedMethods = stripProtoMethods(
			withoutMemoizer,
			unusedZodMethods,
		)
			// Skip runtime new Function() object JIT codegen so core/doc.js and
			// $ZodObjectJIT shake out while interpreted $ZodObject parses identically.
			.replace(
				"core.$ZodObjectJIT.init(inst, def);",
				"core.$ZodObject.init(inst, def);",
			)
			// No browser caller derives an enum from another one or reads the
			// `value` of a literal.
			.replace(
				/^ {4}const keys = new Set\(Object\.keys\(def\.entries\)\);\n {4}inst\.extract = [\s\S]*?^ {4}\};\n {4}inst\.exclude = [\s\S]*?^ {4}\};\n/m,
				"",
			)
			.replace(
				/^ {4}Object\.defineProperty\(inst, "value", \{\n {8}get\(\) \{\n {12}if \(def\.values\.length[\s\S]*?^ {4}\}\);\n/m,
				"",
			)
			.replace(/^ {4}inst\.(?:unwrap|removeDefault|removeCatch) = .*\n/gm, "");
		// Contracts use z.email() and z.iso.datetime(). The deprecated string
		// methods such as z.string().email() pull in all formats, even unused ones.
		return withoutImport !== code &&
			withoutDerived !== withoutImport &&
			withoutProcessors !== withoutDerived &&
			withoutMethod !== withoutProcessors &&
			withoutUnusedParse !== withoutMethod &&
			withoutMemoizer !== withoutUnusedParse &&
			withoutUnusedMethods !== withoutMemoizer
			? withoutUnusedMethods.replace(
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
			// strings, development jsxDEV nodes, or CSS-cased style objects.
			const withoutCssParser = withoutMdx
				.replace(": parseStyle(state, String(value))", ": undefined")
				.replace(
					"create = developmentCreate(filePath, options.jsxDEV)",
					"create = productionCreate(filePath, options.jsx, options.jsxs)",
				)
				.replace(": transformStylesToCssCasing(value)", ": value");
			return withoutImport !== code &&
				withoutOption !== withoutImport &&
				withoutAssign !== withoutOption &&
				withoutMdx !== withoutAssign &&
				withoutCssParser !== withoutMdx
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

// react-markdown only parses in-memory Markdown strings and never sets file
// paths or reads VFileMessage diagnostics. Using a minimal in-memory VFile and
// dropping react-markdown's legacy prop deprecation table drops POSIX minpath
// and vfile-message formatting from dist/web.
function markdownRuntimeSlim(): Plugin {
	return {
		name: "pupa-markdown-runtime-slim",
		transform(code, id) {
			const norm = id.replaceAll("\\", "/");
			if (norm.endsWith("/vfile/lib/index.js")) {
				return [
					"export class VFile {",
					"\tconstructor(value) {",
					'\t\tthis.cwd = "/";',
					"\t\tthis.data = {};",
					"\t\tthis.history = [];",
					"\t\tthis.messages = [];",
					'\t\tthis.value = typeof value === "string" ? value : value?.value;',
					"\t}",
					"\tmessage(reason) {",
					"\t\tconst err = new Error(String(reason));",
					"\t\tthis.messages.push(err);",
					"\t\treturn err;",
					"\t}",
					"\ttoString() {",
					'\t\treturn typeof this.value === "string" ? this.value : "";',
					"\t}",
					"}\n",
				].join("\n");
			}
			if (norm.endsWith("/vfile-message/lib/index.js")) {
				return "export class VFileMessage extends Error { constructor(reason) { super(String(reason)); } }\n";
			}
			if (norm.endsWith("/unified/lib/index.js")) {
				return [
					"export function unified() {",
					"\tconst store = {};",
					"\tconst transformers = [];",
					"\tconst add = (plugin, args) => {",
					'\t\tif (typeof plugin !== "function") return;',
					"\t\tconst fn = plugin.apply(proc, args);",
					'\t\tif (typeof fn === "function") transformers.push(fn);',
					"\t};",
					"\tconst proc = {",
					"\t\tparser: undefined,",
					"\t\tdata(key, value) {",
					"\t\t\tif (key === undefined) return store;",
					"\t\t\tif (arguments.length === 1) return store[key];",
					"\t\t\tstore[key] = value;",
					"\t\t\treturn proc;",
					"\t\t},",
					"\t\tuse(plugin, ...args) {",
					"\t\t\tif (Array.isArray(plugin)) {",
					"\t\t\t\tfor (const item of plugin) {",
					"\t\t\t\t\tif (Array.isArray(item)) add(item[0], item.slice(1));",
					"\t\t\t\t\telse add(item, []);",
					"\t\t\t\t}",
					"\t\t\t} else {",
					"\t\t\t\tadd(plugin, args);",
					"\t\t\t}",
					"\t\t\treturn proc;",
					"\t\t},",
					"\t\tparse(file) {",
					"\t\t\treturn proc.parser(String(file), file);",
					"\t\t},",
					"\t\trunSync(tree, file) {",
					"\t\t\tlet cur = tree;",
					"\t\t\tfor (const fn of transformers) {",
					"\t\t\t\tconst next = fn(cur, file);",
					"\t\t\t\tif (next !== undefined) cur = next;",
					"\t\t\t}",
					"\t\t\treturn cur;",
					"\t\t},",
					"\t};",
					"\treturn proc;",
					"}\n",
				].join("\n");
			}
			if (norm.endsWith("/react-markdown/lib/index.js")) {
				const trimmed = code.replace(
					/const deprecations = \[[\s\S]*?\n\]/,
					"const deprecations = []",
				);
				return trimmed !== code ? trimmed : null;
			}
			return null;
		},
	};
}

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
	"CreateDeliverableRequest",
	"RequestReviewRequest",
	"FinalizeEditionRequest",
	"ReopenDeliveryRequest",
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

const serverOnlyWorkspaceSchemas = [
	"AddAgentWorkspace",
	"SyncDirection",
	"NonFileArtifactSource",
	"DeliverableDirective",
	"AcceptancePolicy",
	"defaultAcceptancePolicy",
	"WorkspaceFileEntry",
	"WorkspaceManifest",
	"WorkspaceSyncDirective",
] as const;

const stripDeclaration = (source: string, name: string): string => {
	const match = new RegExp(`^(export )?const ${name}(?::[^=]+)? = `, "m").exec(
		source,
	);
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
		if (ch === "/" && source[i + 1] === "/") {
			const eol = source.indexOf("\n", i + 2);
			if (eol === -1) break;
			i = eol;
			continue;
		}
		if (ch === "/" && source[i + 1] === "*") {
			const close = source.indexOf("*/", i + 2);
			if (close === -1) break;
			i = close + 1;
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
// URLs from webApi.<route>.pattern. It never uses the request body and path-param
// schemas, the note of who may call a route, or the test/script-only `paths`
// table. Stripping them lets Rolldown tree-shake their schemas out of dist/web.
const webApiReplyOnly = (): Plugin => ({
	name: "pupa-web-api-reply-only",
	enforce: "pre",
	transform(code, id) {
		const norm = id.replaceAll("\\", "/");
		if (norm.endsWith("/packages/contract/src/workspaces.ts")) {
			let next = code;
			for (const name of serverOnlyWorkspaceSchemas) {
				next = stripDeclaration(next, name);
			}
			return next !== code ? next : null;
		}
		if (norm.endsWith("/packages/contract/src/events.ts")) {
			// Flatten the sole browser `.and(...)` intersection so $ZodIntersection
			// (3.5 KB) tree-shakes out of dist/web while validating identically.
			const next = code.replace(
				"export const TimelineEvent = EventEnvelope.and(EventBody);",
				'export const TimelineEvent = z.discriminatedUnion("kind", EventBody.options.map((o) => EventEnvelope.extend(o.shape)));',
			);
			return next !== code ? next : null;
		}
		if (!norm.endsWith("/packages/contract/src/web-api.ts")) {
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
		// Replace the sole browser `z.record(z.string(), z.string())` so
		// $ZodRecord (5 KB) tree-shakes out while validating plain string maps.
		head = head.replace(
			"headers: z.record(z.string(), z.string()),",
			'headers: z.custom<Record<string, string>>((v) => typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string")),',
		);
		const block = code
			.slice(start, end)
			.replace(/^\t\t(?:access|body|params):\s*[^\n]+\n/gm, "");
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
		interfaceCopy(),
		react(),
		remarkGfmParseOnly(),
		hastHtmlOnly(),
		zodParseOnly(),
		nativeStructuredClone(),
		markdownRuntimeSlim(),
		webApiReplyOnly(),
	],
	build: {
		// Building a schema has no side effects, so one that the page never reads
		// can be left out.
		rolldownOptions: {
			treeshake: { manualPureFunctions: ["z", "prefixed"] },
		},
		// Single JS entry with no modulepreload links: no fallback fetch observer needed.
		modulePreload: { polyfill: false },
		outDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
		emptyOutDir: true,
	},
	server: {
		proxy: {
			"/api/": devApiProxy(serverOrigin),
			"/object-transfer/": devApiProxy(serverOrigin),
			"/connect.sh": devApiProxy(serverOrigin),
		},
	},
});
