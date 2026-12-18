import type {
	LocalApiClient,
	ServerExposure,
} from "../runtime/tailscale/index.ts";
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

export interface ServerMode {
	databaseUrl: string;
	host: string;
	publicUrl: URL | undefined;
	role?: CoordinatorRole;
	s3?: S3ObjectStoreOptions;
	orgSignup?: boolean;
	serverAgents?: boolean;
	pgPoolMax?: number;
	pgStreamPoolMax?: number;
	reconcileIntervalMs?: number;
	shutdownDrainMs?: number;
	signupRateLimitPerHour?: number;
	trustProxy?: boolean;
	tailscale?: TailscaleOverlayConfig;
	exposure?: ServerExposure;
}
