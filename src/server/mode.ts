import type { EntryKey } from "./auth.ts";
import type { LocalComputerConfig } from "./local-computer.ts";

// Whom a server serves. A shared server serves people who sign in with
// accounts, and machines on any computer. A local server serves one person
// on the computer it runs on, and that computer is its only machine.
// createApp turns the mode into the server's behavior in one place.
export type ServerMode =
	| { kind: "shared"; host: string; publicUrl: URL | undefined }
	| {
			kind: "local";
			person: { displayName: string };
			entryKey: EntryKey;
			computer: LocalComputerConfig;
	  };
