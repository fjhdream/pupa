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
		return withoutImport !== code &&
			withoutProcessors !== withoutImport &&
			withoutStandardJson !== withoutProcessors &&
			withoutMethod !== withoutStandardJson
			? withoutMethod
			: null;
	},
});

// Absolute paths, so the build lands in the checkout's dist/web from any
// working directory. The server, the desktop app and e2e serve it from there.
export default defineConfig({
	root: fileURLToPath(new URL("./src", import.meta.url)),
	plugins: [react(), remarkGfmParseOnly(), zodParseOnly()],
	build: {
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
