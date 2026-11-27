// Decides which side's checks a change needs. CI prints the result into
// $GITHUB_OUTPUT:  node scripts/ci-scope.ts <base ref>
import { execFileSync } from "node:child_process";

export type Scope = { web: boolean; server: boolean };

const webOnly = [/^src\/web\//, /^vite\.(config|proxy)\.ts$/, /^tsconfig\.web/];
const serverOnly = [
	/^src\/(server|machine|desktop)\//,
	/^tsconfig\.(json|ctl\.json)$/,
	/^docs\//,
	/^README\.md$/,
];

// A file outside both lists, such as the contract or the lockfile, needs
// both sides checked.
export const scopeOf = (files: readonly string[]): Scope => {
	const scope = { web: false, server: false };
	for (const file of files) {
		const web = webOnly.some((pattern) => pattern.test(file));
		const server = serverOnly.some((pattern) => pattern.test(file));
		if (web) scope.web = true;
		if (server) scope.server = true;
		if (!web && !server) return { web: true, server: true };
	}
	return scope;
};

if (import.meta.main) {
	const base = process.argv[2];
	const scope =
		base === undefined
			? { web: true, server: true }
			: scopeOf(
					execFileSync("git", ["diff", "--name-only", `${base}...HEAD`], {
						encoding: "utf8",
					})
						.split("\n")
						.filter((file) => file !== ""),
				);
	process.stdout.write(`web=${scope.web}\nserver=${scope.server}\n`);
}
