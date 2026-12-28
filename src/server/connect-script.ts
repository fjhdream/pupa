import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Hono } from "hono";
import { connectScriptPath } from "../../packages/contract/src/connect.ts";
import { machineBundle, machineProgram } from "./modules/sandboxes/index.ts";
import { type NodeRelease, nodeRelease } from "./node-release.ts";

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
async function connectScript(
	server: string,
	{ version, checksums }: NodeRelease,
): Promise<string> {
	packing ??= packProgram();
	const { sha256, lines } = await packing;
	return `#!/bin/sh
# Connects this computer to Pupa at ${server}.
# To pass options: curl -fsSL ${server}${connectScriptPath} | sh -s -- --help
set -eu

fail() {
	echo "$1" >&2
	exit 1
}

supported() {
	"$1" -e '${supportedNode}' </dev/null 2>/dev/null
}

# Runs in a subshell, so the traps and the change of directory end with it.
install_node() (
	os=$(uname -s | tr '[:upper:]' '[:lower:]')
	arch=$(uname -m)
	case "$arch" in
		x86_64 | amd64) arch=x64 ;;
		aarch64) arch=arm64 ;;
	esac
	format=tar.gz
	if [ "$os" = darwin ] || command -v xz >/dev/null; then format=tar.xz; fi
	name="node-${version}-$os-$arch"
	checksum=$(grep -F " $name.$format" <<'NODE_CHECKSUMS' || true
${checksums}
NODE_CHECKSUMS
	)
	if [ -z "$checksum" ]; then
		fail "Pupa has no Node.js for this computer ($os $arch). Install Node.js 24 or later, then run this command again."
	fi
	echo "This computer has no Node.js 24 or later. Downloading one for Pupa alone, into ~/.pupa/node." >&2
	mkdir -p "$HOME/.pupa/node"
	made=$(mktemp -d "$HOME/.pupa/node/new.XXXXXX")
	trap 'rm -rf "$made"' EXIT
	trap 'exit 1' HUP INT TERM
	cd "$made"
	curl -fL --progress-bar -o "$name.$format" "\${PUPA_NODE_MIRROR:-https://nodejs.org/dist}/${version}/$name.$format" ||
		fail "The download failed. Run this command again, set PUPA_NODE_MIRROR to a mirror of https://nodejs.org/dist, or install Node.js 24 or later."
	if command -v shasum >/dev/null; then sum="shasum -a 256"; else sum=sha256sum; fi
	echo "$checksum" | $sum -c - >/dev/null ||
		fail "The downloaded Node.js is not the one Pupa expects, so it was deleted. Run this command again."
	tar -xf "$name.$format" "$name/bin/node"
	supported "$name/bin/node" ||
		fail "The downloaded Node.js does not run on this computer. Install Node.js 24 or later, then run this command again."
	mkdir -p "$(dirname "$1")"
	mv -f "$name/bin/node" "$1"
)

connect() {
	node=node
	if ! supported "$node"; then
		node="$HOME/.pupa/node/${version}/node"
		if ! supported "$node"; then install_node "$node"; fi
	fi
	program="$HOME/.pupa/program/${sha256}"
	if [ ! -d "$program" ]; then
		"$node" -e '${install}' "$program" <<'PUPA_PROGRAM'
${lines}
PUPA_PROGRAM
	fi
	input=/dev/null
	if (: </dev/tty) 2>/dev/null; then input=/dev/tty; fi
	exec "$node" "$program/${machineProgram}" --server '${server}' --background "$@" <"$input"
}

connect "$@"
`;
}

export function connectRoutes(
	app: Hono,
	publicUrl: URL | undefined,
	release = nodeRelease,
) {
	app.get(connectScriptPath, async (c) => {
		// Without a public address the guard lets only loopback hosts through.
		const host = c.req.header("host") ?? new URL(c.req.url).host;
		const server = publicUrl?.origin ?? new URL(`http://${host}`).origin;
		c.header("Cache-Control", "no-store");
		return c.text(await connectScript(server, release));
	});
}
