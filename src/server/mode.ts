import type { EntryKey } from "./auth.ts";
import type { CoordinatorRole } from "./durable-runs.ts";
import type { LocalComputerConfig } from "./local-computer.ts";
import type { S3ObjectStoreOptions } from "./modules/images/index.ts";

export type ServerMode =
	| {
			kind: "shared";
			databaseUrl: string;
			host: string;
			publicUrl: URL | undefined;
			role?: CoordinatorRole;
			s3?: S3ObjectStoreOptions;
			computer?: LocalComputerConfig;
			orgSignup?: boolean;
	  }
	| {
			kind: "local";
			person: { displayName: string };
			entryKey: EntryKey;
			computer: LocalComputerConfig;
	  };
