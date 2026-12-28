// The contract each client speaks, versioned with SemVer. docs/reference.md
//「契约版本」 has the rules:
// - MAJOR: a breaking change. Raise oldestMajor to it only as the last step.
// - MINOR: an addition older clients of the same major can ignore.
// - PATCH: a change that sends nothing new over the wire.
// The page and the machine program move separately, so a breaking change for
// one does not make the other update.
export const contractVersion = { web: "5.3.0", machine: "2.7.0" } as const;

// The oldest major a client may still have and be served. The compat tests
// keep reading samples from every major at or above it.
export const oldestMajor = { web: 5, machine: 2 } as const;

export type ContractClient = keyof typeof contractVersion;

// Every request names the version of the client that sent it. EventSource
// cannot set headers, so the page's event stream uses the query parameter.
export const contractHeader = "x-pupa-contract";
export const contractQuery = "contract";
export const contextSequenceHeader = "x-pupa-context-sequence";
export const traceIdHeader = "x-pupa-trace-id";
export const requestIdHeader = "x-pupa-request-id";
export const railwayTraceIdHeader = "x-railway-trace-id";
export const railwayRequestIdHeader = "x-railway-request-id";
export const traceIdQuery = "trace";
export const fenceReasonHeader = "x-pupa-fence-reason";

export type Version = { major: number; minor: number; patch: number };

const pattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const parseVersion = (text: string): Version | undefined => {
	const match = pattern.exec(text);
	return match === null
		? undefined
		: {
				major: Number(match[1]),
				minor: Number(match[2]),
				patch: Number(match[3]),
			};
};

export const version = (text: string): Version => {
	const parsed = parseVersion(text);
	if (parsed === undefined) {
		throw new Error(`${text} is not a MAJOR.MINOR.PATCH version.`);
	}
	return parsed;
};

export const compareVersions = (left: Version, right: Version) =>
	left.major - right.major ||
	left.minor - right.minor ||
	left.patch - right.patch;

export const formatVersion = ({ major, minor, patch }: Version) =>
	`${major}.${minor}.${patch}`;

// Clients from before 1.1.0 send no version.
export const unversioned: Version = { major: 1, minor: 0, patch: 0 };

export const versionOf = (sent: string | undefined): Version =>
	(sent === undefined ? undefined : parseVersion(sent)) ?? unversioned;

export type ContractWindow = { current: Version; oldestMajor: number };
export type ContractWindows = Record<ContractClient, ContractWindow>;

export const defaultWindows: ContractWindows = {
	web: { current: version(contractVersion.web), oldestMajor: oldestMajor.web },
	machine: {
		current: version(contractVersion.machine),
		oldestMajor: oldestMajor.machine,
	},
};

export type Skew = "ok" | "client-too-old" | "server-too-old";

// A client the server no longer serves is too old. A client newer than the
// server is still served; the server cannot judge what it lacks.
export const skewOf = (client: Version, server: ContractWindow): Skew =>
	client.major < server.oldestMajor
		? "client-too-old"
		: compareVersions(client, server.current) > 0
			? "server-too-old"
			: "ok";

// What a tool from this checkout sends when it calls the API directly.
export const versionHeaders = (client: ContractClient) => ({
	[contractHeader]: contractVersion[client],
});
