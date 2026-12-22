import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Hono } from "hono";
import { connectScriptPath } from "../../packages/contract/src/connect.ts";
import { machineBundle } from "./modules/sandboxes/index.ts";

const compress = promisify(gzip);

const install = [
	'const fs = require("node:fs");',
	'const path = require("node:path");',
	'const zlib = require("node:zlib");',
	"const to = process.argv[1];",
	'const packed = Buffer.from(fs.readFileSync(0, "utf8"), "base64");',
	"const { files } = JSON.parse(zlib.gunzipSync(packed));",
	"fs.mkdirSync(path.dirname(to), { recursive: true });",
	'const made = fs.mkdtempSync(to + ".");',
	"for (const [name, body] of Object.entries(files)) {",
	"const file = path.join(made, name);",
	"fs.mkdirSync(path.dirname(file), { recursive: true });",
	"fs.writeFileSync(file, body);",
	"}",
	"try { fs.renameSync(made, to); } catch (error) {",
	"fs.rmSync(made, { recursive: true, force: true });",
	"if (!fs.existsSync(to)) throw error;",
	"}",
].join(" ");

const supportedNode =
	'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)';

async function packProgram() {
	const { sha256, filesJson } = await machineBundle();
	const packed = (await compress(filesJson)).toString("base64");
	return { sha256, lines: packed.replace(/.{76}/g, "$&\n") };
}

let packing: ReturnType<typeof packProgram> | undefined;

// curl fills standard input with this script, so the program reads the token
// from the terminal instead. Everything runs from a function called on the last
// line, so a download that stops halfway runs nothing.
async function connectScript(server: string): Promise<string> {
	packing ??= packProgram();
	const { sha256, lines } = await packing;
	return `#!/bin/sh
# Connects this computer to Pupa at ${server}.
# To pass options: curl -fsSL ${server}${connectScriptPath} | sh -s -- --help
set -eu

connect() {
	program="$HOME/.pupa/program/${sha256}"
	if ! node -e '${supportedNode}' </dev/null 2>/dev/null; then
		echo "Pupa needs Node.js 24 or later. Install it from https://nodejs.org, then run this command again." >&2
		exit 1
	fi
	if [ ! -d "$program" ]; then
		node -e '${install}' "$program" <<'PUPA_PROGRAM'
${lines}
PUPA_PROGRAM
	fi
	input=/dev/null
	if (: </dev/tty) 2>/dev/null; then input=/dev/tty; fi
	exec node "$program/src/machine/main.ts" --server '${server}' "$@" <"$input"
}

connect "$@"
`;
}

export function connectRoutes(app: Hono, publicUrl: URL | undefined) {
	app.get(connectScriptPath, async (c) => {
		// Without a public address the guard lets only loopback hosts through.
		const host = c.req.header("host") ?? new URL(c.req.url).host;
		const server = publicUrl?.origin ?? new URL(`http://${host}`).origin;
		c.header("Cache-Control", "no-store");
		return c.text(await connectScript(server));
	});
}
