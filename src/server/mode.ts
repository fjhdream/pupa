import type {
	LocalApiClient,
	ServerExposure,
} from "../runtime/tailscale/index.ts";
import type { LocalComputerConfig } from "./local-computer.ts";
import type { EntryKey } from "./modules/accounts/index.ts";
import type { S3ObjectStoreOptions } from "./modules/images/index.ts";
import type { CoordinatorRole } from "./modules/runs/index.ts";

export type TailscaleOverlayConfig =
	| {
			mode: "serve";
			httpsPort: number;
			forbidAnyFunnel?: boolean;
			localApi?: LocalApiClient;
	  }
	| {
			mode: "direct";
			port?: number;
			allowTailnetHttp?: boolean;
			preferIpv6?: boolean;
			localApi?: LocalApiClient;
	  };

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
			tailscale?: TailscaleOverlayConfig;
			exposure?: ServerExposure;
	  }
	| {
			kind: "local";
			person: { displayName: string };
			entryKey: EntryKey;
			computer: LocalComputerConfig;
			tailscale?: TailscaleOverlayConfig;
			exposure?: ServerExposure;
	  };
