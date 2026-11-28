import type { EntryKey } from "./auth.ts";
import type { LocalComputerConfig } from "./local-computer.ts";

// Whom a server serves. A shared server serves people who sign in with
// accounts, and machines on any computer, from a PostgreSQL database. A local
// server serves one person on the computer it runs on, from one SQLite file
// in its data folder, and that computer is its only machine.
export type ServerMode =
	| {
			kind: "shared";
			databaseUrl: string;
			host: string;
			publicUrl: URL | undefined;
	  }
	| {
			kind: "local";
			person: { displayName: string };
			entryKey: EntryKey;
			computer: LocalComputerConfig;
	  };
