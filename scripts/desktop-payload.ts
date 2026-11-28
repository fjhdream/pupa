// The folders copied into Pupa.app. Every file the desktop entry imports must
// sit in one of them; scripts/desktop-payload.test.ts checks that.
export const payloadFolders = [
	"src/desktop",
	"src/local",
	"src/server",
	"packages/contract",
	"src/machine",
	"src/runtime",
	"dist/web",
] as const;

// The payload installs only what the server and the desktop app run. The page
// is already built into dist/web, so the web package and its dependencies stay
// out of the payload's workspace and lockfile. The workspace file also makes
// the payload its own workspace root, so pnpm does not climb into the
// checkout it was built in.
export const payloadWorkspace = "packages:\n  - packages/*\n";

export const withoutImporter = (lockfile: string, importer: string) => {
	const kept: string[] = [];
	let skipping = false;
	for (const line of lockfile.split("\n")) {
		if (line === `  ${importer}:`) {
			skipping = true;
			continue;
		}
		if (skipping && /^ {0,2}\S/.test(line)) skipping = false;
		if (!skipping) kept.push(line);
	}
	return kept.join("\n");
};
