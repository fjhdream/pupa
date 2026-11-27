// The folders copied into Pupa.app. Every file the desktop entry imports must
// sit in one of them; scripts/desktop-payload.test.ts checks that.
export const payloadFolders = [
	"src/desktop",
	"src/server",
	"src/contract",
	"src/machine",
	"dist/web",
] as const;
