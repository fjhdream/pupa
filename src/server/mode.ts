import type { LocalComputerConfig } from "./local-computer.ts";
import type { EntryKey } from "./modules/accounts/index.ts";
import type { S3ObjectStoreOptions } from "./modules/images/index.ts";
import type { CoordinatorRole } from "./modules/runs/index.ts";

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
