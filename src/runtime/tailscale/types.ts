import { z } from "zod";

export const TailscaleNodeIdentitySchema = z.object({
	stableId: z.string().min(1),
	nodeKey: z.string().min(1),
	tags: z.array(z.string()).readonly(),
	isTagged: z.boolean(),
	dnsName: z.string().min(1).optional(),
	tailnetId: z.string().min(1).optional(),
	userLogin: z.string().min(1).optional(),
	tailscaleIps: z.array(z.string()).readonly(),
});
export type TailscaleNodeIdentity = z.infer<typeof TailscaleNodeIdentitySchema>;

export const TailscaleBindingMode = z.enum(["off", "tofu", "manual"]);
export type TailscaleBindingMode = z.infer<typeof TailscaleBindingMode>;

export const TailscaleMachineBindingSchema = z.object({
	mode: TailscaleBindingMode,
	stableId: z.string().min(1).nullable(),
	nodeKey: z.string().min(1).nullable(),
	boundAt: z.string().nullable(),
});
export type TailscaleMachineBinding = z.infer<
	typeof TailscaleMachineBindingSchema
>;

export type PeerIdentityChannel =
	| "kernel-tailnet"
	| "tsnet"
	| "loopback-proxy"
	| "loopback-direct";

export type PeerIdentityResolver = {
	readonly channel: PeerIdentityChannel;
	readonly trustable: boolean;
	resolve(
		remoteAddress: string | undefined,
		remotePort?: number,
	): Promise<TailscaleNodeIdentity | undefined>;
};

export const TailscalePathKindSchema = z.enum([
	"direct",
	"derp",
	"peer-relay",
	"idle",
	"offline",
	"unknown",
]);
export type TailscalePathKind = z.infer<typeof TailscalePathKindSchema>;

export const TailscalePathStateSchema = z.object({
	kind: TailscalePathKindSchema,
	derpRegionId: z.number().int().positive().optional(),
	derpRegionCode: z.string().min(1).optional(),
	customDerpName: z.string().min(1).optional(),
	isCustomDerp: z.boolean(),
	latencyMs: z.number().nonnegative().optional(),
	probedVia: z.enum(["status", "ping", "none"]),
	observedAt: z.string(),
});
export type TailscalePathState = z.infer<typeof TailscalePathStateSchema>;

export const TailscaleServeTcpPortHandlerSchema = z.looseObject({
	HTTPS: z.boolean().optional(),
	HTTP: z.boolean().optional(),
	TCPForward: z.string().optional(),
	TerminateTLS: z.string().optional(),
});
export type TailscaleServeTcpPortHandler = z.infer<
	typeof TailscaleServeTcpPortHandlerSchema
>;

export const TailscaleServeHttpHandlerSchema = z.looseObject({
	Path: z.string().optional(),
	Proxy: z.string().optional(),
	Text: z.string().optional(),
});
export type TailscaleServeHttpHandler = z.infer<
	typeof TailscaleServeHttpHandlerSchema
>;

export const TailscaleServeWebServerConfigSchema = z.looseObject({
	Handlers: z.record(z.string(), TailscaleServeHttpHandlerSchema).optional(),
});
export type TailscaleServeWebServerConfig = z.infer<
	typeof TailscaleServeWebServerConfigSchema
>;

export type TailscaleServeConfig = {
	TCP?: Record<string, TailscaleServeTcpPortHandler>;
	Web?: Record<string, TailscaleServeWebServerConfig>;
	AllowFunnel?: Record<string, boolean>;
	Foreground?: Record<string, TailscaleServeConfig>;
	[key: string]: unknown;
};

const nullableOptional = <T extends z.ZodType>(schema: T) =>
	schema
		.nullable()
		.transform((v) => (v === null ? undefined : v))
		.optional();

export const TailscaleServeConfigSchema: z.ZodType<TailscaleServeConfig> =
	z.lazy(() =>
		z.looseObject({
			TCP: nullableOptional(
				z.record(z.string(), TailscaleServeTcpPortHandlerSchema),
			),
			Web: nullableOptional(
				z.record(z.string(), TailscaleServeWebServerConfigSchema),
			),
			AllowFunnel: nullableOptional(z.record(z.string(), z.boolean())),
			Foreground: nullableOptional(
				z.record(z.string(), TailscaleServeConfigSchema),
			),
		}),
	);

export const LocalApiPeerStatusSchema = z.looseObject({
	ID: z.string().optional(),
	PublicKey: z.string().optional(),
	HostName: z.string().optional(),
	DNSName: z.string().optional(),
	TailscaleIPs: nullableOptional(z.array(z.string())),
	Tags: nullableOptional(z.array(z.string())),
	CurAddr: z.string().optional(),
	Relay: z.string().optional(),
	PeerRelay: z.string().optional(),
	Active: z.boolean().optional(),
	Online: z.boolean().optional(),
	UserID: z.number().optional(),
});
export type LocalApiPeerStatus = z.infer<typeof LocalApiPeerStatusSchema>;

export const LocalApiStatusSchema = z.looseObject({
	Version: z.string().optional(),
	BackendState: z.string(),
	Self: nullableOptional(LocalApiPeerStatusSchema),
	Peer: nullableOptional(z.record(z.string(), LocalApiPeerStatusSchema)),
	MagicDNSSuffix: z.string().optional(),
	CurrentTailnet: z
		.looseObject({
			Name: z.string().optional(),
			MagicDNSSuffix: z.string().optional(),
		})
		.nullable()
		.optional(),
});
export type LocalApiStatus = z.infer<typeof LocalApiStatusSchema>;

export const LocalApiWhoIsResponseSchema = z.looseObject({
	Node: z
		.looseObject({
			ID: z.number().optional(),
			StableID: z.string().optional(),
			Key: z.string().optional(),
			Name: z.string().optional(),
			Addresses: nullableOptional(z.array(z.string())),
			Tags: nullableOptional(z.array(z.string())),
			StableTailnetID: z.string().optional(),
		})
		.nullable()
		.optional(),
	UserProfile: z
		.looseObject({
			ID: z.number().optional(),
			LoginName: z.string().optional(),
			DisplayName: z.string().optional(),
		})
		.nullable()
		.optional(),
	CapMap: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type LocalApiWhoIsResponse = z.infer<typeof LocalApiWhoIsResponseSchema>;

export const LocalApiDerpRegionSchema = z.looseObject({
	RegionID: z.number().int(),
	RegionCode: z.string(),
	RegionName: z.string(),
	Nodes: nullableOptional(
		z.array(
			z.looseObject({
				Name: z.string().optional(),
				HostName: z.string().optional(),
				DERPPort: z.number().optional(),
			}),
		),
	),
});
export type LocalApiDerpRegion = z.infer<typeof LocalApiDerpRegionSchema>;

export const LocalApiDerpMapSchema = z.looseObject({
	Regions: nullableOptional(z.record(z.string(), LocalApiDerpRegionSchema)),
});
export type LocalApiDerpMap = z.infer<typeof LocalApiDerpMapSchema>;

export const LocalApiPingResponseSchema = z.looseObject({
	IP: z.string().optional(),
	NodeIP: z.string().optional(),
	NodeName: z.string().optional(),
	Err: z.string().optional(),
	LatencySeconds: z.number().optional(),
	Endpoint: z.string().optional(),
	DERPRegionID: z.number().int().optional(),
	DERPRegionCode: z.string().optional(),
	PeerRelay: z.string().optional(),
});
export type LocalApiPingResponse = z.infer<typeof LocalApiPingResponseSchema>;

export const LocalApiCertPairSchema = z.object({
	cert: z.string().min(1),
	key: z.string().min(1),
});
export type LocalApiCertPair = z.infer<typeof LocalApiCertPairSchema>;

export type ServerExposureMode =
	| "loopback"
	| "tailscale-serve"
	| "tailscale-direct";

export type ServerExposure = {
	readonly kind: ServerExposureMode | "tsnet";
	readonly bindHost: string;
	readonly publicUrl: URL | undefined;
	readonly allowedHosts: readonly string[];
	readonly peerIdentityResolver: PeerIdentityResolver;
	readonly tls?: { cert: string; key: string };
	activate?(localAddress: { host: string; port: number }): Promise<void>;
	checkHealth?(): Promise<{ ok: boolean; reason?: string }>;
	refreshTls?(): Promise<{ cert: string; key: string } | undefined>;
	close(): Promise<void>;
};

export type TailscaleLocalApiErrorCode =
	| "unavailable"
	| "http_error"
	| "invalid_response"
	| "daemon_error"
	| "aborted";

export class TailscaleLocalApiError extends Error {
	override readonly name = "TailscaleLocalApiError";
	readonly code: TailscaleLocalApiErrorCode;
	readonly status?: number;
	readonly detail?: string;

	constructor(
		code: TailscaleLocalApiErrorCode,
		message: string,
		options?: { status?: number; detail?: string; cause?: unknown },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : {},
		);
		this.code = code;
		this.status = options?.status;
		this.detail = options?.detail;
	}
}

export type FunnelExposureMatch = {
	readonly scope: string;
	readonly hostPort: string;
};

export class TailscaleFunnelForbiddenError extends Error {
	override readonly name = "TailscaleFunnelForbiddenError";
	readonly exposures: readonly FunnelExposureMatch[];

	constructor(exposures: readonly FunnelExposureMatch[]) {
		const summary = exposures
			.map((entry) => `${entry.scope}:${entry.hostPort}`)
			.join(", ");
		super(
			`Tailscale Funnel is active (${summary}). Pupa refuses to serve through public Funnel endpoints.`,
		);
		this.exposures = exposures;
	}
}

export type TailscaleExposureErrorCode =
	| "daemon_not_running"
	| "missing_dns_name"
	| "missing_tailnet_ip"
	| "cert_unavailable"
	| "serve_failed"
	| "health_failed";

export class TailscaleExposureError extends Error {
	override readonly name = "TailscaleExposureError";
	readonly code: TailscaleExposureErrorCode;

	constructor(
		code: TailscaleExposureErrorCode,
		message: string,
		options?: { cause?: unknown },
	) {
		super(
			message,
			options?.cause !== undefined ? { cause: options.cause } : {},
		);
		this.code = code;
	}
}
