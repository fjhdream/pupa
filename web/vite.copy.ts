import { type ESTree, type Plugin, parseSync, Visitor } from "vite";

// Keep both languages available offline after startup. Only static text goes
// in the catalog. Values from the room stay at the call site.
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
				if (call.start < cursor || call.arguments.length !== 2) return;
				// Both languages usually name the same values.
				const slots = new Map<string, number>();
				function slot(value: string) {
					const index = slots.get(value) ?? slots.size;
					slots.set(value, index);
					return `{${index}}`;
				}
				const texts = [];
				for (const literal of call.arguments) {
					if (literal.type === "Literal" && typeof literal.value === "string") {
						if (/\{\d+\}/.test(literal.value)) return;
						texts.push(literal.value);
						continue;
					}
					if (literal.type !== "TemplateLiteral") {
						if (literal.type === "SpreadElement") return;
						texts.push(slot(`(${source.slice(literal.start, literal.end)})`));
						continue;
					}
					let text = "";
					for (const [i, part] of literal.quasis.entries()) {
						const cooked = part.value.cooked;
						if (cooked == null || /\{\d+\}/.test(cooked)) return;
						text += cooked;
						const expr = literal.expressions[i];
						if (!expr) continue;
						text += slot(`\`\${${source.slice(expr.start, expr.end)}}\``);
					}
					texts.push(text);
				}
				const pair = JSON.stringify(texts);
				const index = pairs.get(pair) ?? pairs.size;
				pairs.set(pair, index);
				output += `${source.slice(cursor, call.start)}t(${[index, ...slots.keys()].join(",")})`;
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
