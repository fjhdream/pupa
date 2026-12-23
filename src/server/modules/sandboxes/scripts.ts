import { type BundleFiles, machineProgram } from "./bundle.ts";

export const launchExit = { noBundle: 3, noToken: 4, alreadyRunning: 75 };

const sandboxDir = 'dir="$HOME/.pupa/sandbox"';

function bundleDir(sha256: string) {
	if (!/^[0-9a-f]{64}$/.test(sha256)) {
		throw new Error(`${sha256} is not a sha256 in hex.`);
	}
	return `bundle="$dir/bundles/${sha256}"`;
}

export function tokenScript(): string {
	return [
		"set -eu",
		"umask 077",
		sandboxDir,
		'mkdir -p "$dir"',
		'printf \'%s\' "$PUPA_MACHINE_TOKEN" > "$dir/token.new"',
		'mv -f "$dir/token.new" "$dir/token"',
	].join("\n");
}

// flock -o keeps the lock out of the program's children, so a claude
// process that outlives the program does not block the next launch.
export function launchScript(sha256: string, idleExitSeconds: number): string {
	if (!Number.isInteger(idleExitSeconds) || idleExitSeconds <= 0) {
		throw new Error(`${idleExitSeconds} is not a whole number of seconds.`);
	}
	const program = [
		'for old in "$1"/bundles/*; do [ "$old" = "$2" ] || rm -rf "$old"; done',
		`exec node "$2/${machineProgram}" --exit-when-idle ${idleExitSeconds} < "$1/token"`,
	].join("; ");
	return [
		sandboxDir,
		bundleDir(sha256),
		`[ -f "$bundle/.ready" ] || exit ${launchExit.noBundle}`,
		`[ -s "$dir/token" ] || exit ${launchExit.noToken}`,
		`exec flock -n -o -E ${launchExit.alreadyRunning} "$dir/lock" sh -c '${program}' sh "$dir" "$bundle"`,
	].join("\n");
}

const filesKey = "files" satisfies keyof BundleFiles;

const unpacker = [
	'const fs = require("node:fs");',
	'const path = require("node:path");',
	'const crypto = require("node:crypto");',
	"const [from, to, sha256] = process.argv.slice(1);",
	'const text = fs.readFileSync(from, "utf8");',
	'if (crypto.createHash("sha256").update(text).digest("hex") !== sha256) process.exit(5);',
	"const base = path.resolve(to);",
	`for (const [name, body] of Object.entries(JSON.parse(text).${filesKey})) {`,
	"const file = path.resolve(base, name);",
	"if (!file.startsWith(base + path.sep)) process.exit(6);",
	"fs.mkdirSync(path.dirname(file), { recursive: true });",
	"fs.writeFileSync(file, body);",
	"}",
].join(" ");

export function unpackScript(sha256: string, upload: string): string {
	if (!/^\/[\w./-]+$/.test(upload)) {
		throw new Error(`${upload} is not a plain absolute path.`);
	}
	return [
		"set -eu",
		sandboxDir,
		bundleDir(sha256),
		`upload="${upload}"`,
		'if [ ! -f "$bundle/.ready" ]; then',
		'mkdir -p "$dir/bundles"',
		'tmp="$dir/unpack.$$"',
		'rm -rf "$tmp"',
		`node -e '${unpacker}' "$upload" "$tmp" ${sha256}`,
		'touch "$tmp/.ready"',
		'mv -T "$tmp" "$bundle" 2>/dev/null || rm -rf "$tmp"',
		"fi",
		'rm -f "$upload"',
		'[ -f "$bundle/.ready" ]',
	].join("\n");
}
