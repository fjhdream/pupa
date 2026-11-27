// The folders copied into Pupa.app. Every file the desktop entry imports must
// sit in one of them; scripts/desktop-payload.test.ts checks that.
export const payloadFolders = [
	"src/desktop",
	"src/server",
	"packages/contract",
	"src/machine",
	"src/runtime",
	"dist/web",
] as const;
