import { type ESTree, type Plugin, parseSync, Visitor } from "vite";

// Keep both languages available offline after startup. Only fixed pairs go in
// the catalog. Values from the room and dynamic messages stay at the call site.
export function interfaceCopy(): Plugin {
	const pairs = new Map<string, number>();
	let href = "";
	return {
		name: "pupa-interface-copy",
		apply: "build",
		enforce: "pre",
		buildStart() {
			pairs.clear();
		},
		transform(source, id) {
			// The entry point must still render recovery instructions if the catalog fails.
			if (
				id.endsWith("/main.tsx") ||
				!/\/web\/src\/.*\.tsx?$/.test(id) ||
				!source.includes("i18n.ts")
			) {
				return null;
			}
			const { program } = parseSync(id, source);
			if (
				!program.body.some(
					(node) =>
						node.type === "ImportDeclaration" &&
						node.source.value.endsWith("/i18n.ts") &&
						node.specifiers.some(
							(item) =>
								item.type === "ImportSpecifier" && item.local.name === "t",
						),
				)
			) {
				return null;
			}

			let output = "";
			let cursor = 0;

			function visitCallExpression(call: ESTree.CallExpression) {
				if (call.callee.type !== "Identifier" || call.callee.name !== "t") {
					return;
				}
				const [zh, en] = call.arguments;
				if (
					zh?.type !== "Literal" ||
					typeof zh.value !== "string" ||
					en?.type !== "Literal" ||
					typeof en.value !== "string"
				) {
					return;
				}
				const pair = JSON.stringify([zh.value, en.value]);
				const index = pairs.get(pair) ?? pairs.size;
				pairs.set(pair, index);
				output += `${source.slice(cursor, call.start)}t.label(${index})`;
				cursor = call.end;
			}
			new Visitor({ CallExpression: visitCallExpression }).visit(program);
			return cursor ? output + source.slice(cursor) : null;
		},
		renderStart() {
			const ref = this.emitFile({
				type: "asset",
				name: "interface.json",
				source: `[${[...pairs.keys()].join(",")}]`,
			});
			href = `/${this.getFileName(ref)}`;
		},
		transformIndexHtml() {
			return [
				{
					tag: "link",
					attrs: {
						id: "interface-copy",
						"data-count": String(pairs.size),
						rel: "preload",
						as: "fetch",
						crossorigin: "anonymous",
						href,
					},
					injectTo: "head-prepend",
				},
			];
		},
	};
}
