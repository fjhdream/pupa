export const loopbackHostnames = ["localhost", "127.0.0.1", "[::1]"];

const STRICT_IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const STRICT_IPV6_HEXTET_RE = /^[0-9a-f]{1,4}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOTTED_QUAD_SHAPE_RE = /^\d+(?:\.\d+){3}$/;

type Ipv4Octets = readonly [number, number, number, number];
type Ipv6Hextets = readonly [
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
];

const parseStrictIpv4 = (input: string): Ipv4Octets | undefined => {
	const parts = input.split(".");
	if (parts.length !== 4) return undefined;
	const octets: number[] = [];
	for (const part of parts) {
		if (!STRICT_IPV4_OCTET_RE.test(part)) return undefined;
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
		octets.push(value);
	}
	const [a, b, c, d] = octets;
	if (
		a === undefined ||
		b === undefined ||
		c === undefined ||
		d === undefined
	) {
		return undefined;
	}
	return [a, b, c, d];
};

const parseIpv6GroupList = (
	raw: string,
	allowIpv4Tail: boolean,
): number[] | undefined => {
	if (raw === "") return [];
	const tokens = raw.split(":");
	const groups: number[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === undefined) return undefined;
		if (i === tokens.length - 1 && allowIpv4Tail && token.includes(".")) {
			const v4 = parseStrictIpv4(token);
			if (v4 === undefined) return undefined;
			groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
			continue;
		}
		if (!STRICT_IPV6_HEXTET_RE.test(token)) return undefined;
		groups.push(Number.parseInt(token, 16));
	}
	return groups;
};

const parseStrictIpv6 = (input: string): Ipv6Hextets | undefined => {
	if (!input.includes(":") || input.includes("[") || input.includes("]")) {
		return undefined;
	}
	const halves = input.split("::");
	if (halves.length > 2) return undefined;

	let groups: number[];
	const firstHalf = halves[0];
	if (firstHalf === undefined) return undefined;

	if (halves.length === 1) {
		const parsed = parseIpv6GroupList(firstHalf, true);
		if (parsed === undefined || parsed.length !== 8) return undefined;
		groups = parsed;
	} else {
		const secondHalf = halves[1];
		if (secondHalf === undefined) return undefined;
		const left = parseIpv6GroupList(firstHalf, false);
		const right = parseIpv6GroupList(secondHalf, true);
		if (left === undefined || right === undefined) return undefined;
		const missing = 8 - left.length - right.length;
		if (missing < 1) return undefined;
		groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
	}

	const [h0, h1, h2, h3, h4, h5, h6, h7] = groups;
	if (
		h0 === undefined ||
		h1 === undefined ||
		h2 === undefined ||
		h3 === undefined ||
		h4 === undefined ||
		h5 === undefined ||
		h6 === undefined ||
		h7 === undefined
	) {
		return undefined;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7];
};

export const normalizeHostname = (raw: string): string => {
	let host = raw.trim().toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) {
		host = host.slice(1, -1);
	}
	if (host.includes(":")) {
		const zoneIdx = host.indexOf("%");
		if (zoneIdx !== -1) {
			host = host.slice(0, zoneIdx);
		}
		const v6 = parseStrictIpv6(host);
		if (
			v6 !== undefined &&
			v6[0] === 0 &&
			v6[1] === 0 &&
			v6[2] === 0 &&
			v6[3] === 0 &&
			v6[4] === 0 &&
			v6[5] === 0xffff
		) {
			return `${v6[6] >> 8}.${v6[6] & 0xff}.${v6[7] >> 8}.${v6[7] & 0xff}`;
		}
		return host;
	}
	if (host.length > 1 && host.endsWith(".") && !host.endsWith("..")) {
		const withoutDot = host.slice(0, -1);
		if (!DOTTED_QUAD_SHAPE_RE.test(withoutDot)) {
			host = withoutDot;
		}
	}
	return host;
};

export const isLoopbackHostname = (hostname: string): boolean => {
	const trimmed = hostname.trim();
	const norm = normalizeHostname(trimmed);
	if (norm === "localhost") {
		return !trimmed.includes("[") && !trimmed.includes("]");
	}
	const v4 = parseStrictIpv4(norm);
	if (v4 !== undefined) return v4[0] === 127;
	const v6 = parseStrictIpv6(norm);
	if (v6 !== undefined) {
		return (
			v6[0] === 0 &&
			v6[1] === 0 &&
			v6[2] === 0 &&
			v6[3] === 0 &&
			v6[4] === 0 &&
			v6[5] === 0 &&
			v6[6] === 0 &&
			v6[7] === 1
		);
	}
	return false;
};

export const isTailscaleQuad100 = (hostname: string): boolean =>
	normalizeHostname(hostname) === "100.100.100.100";

export const isTailnetIpv4 = (
	hostname: string,
	options?: { allowQuad100?: boolean },
): boolean => {
	const norm = normalizeHostname(hostname);
	const v4 = parseStrictIpv4(norm);
	if (v4 === undefined) return false;
	if (v4[0] !== 100 || v4[1] < 64 || v4[1] > 127) return false;
	if (
		!(options?.allowQuad100 ?? false) &&
		v4[1] === 100 &&
		v4[2] === 100 &&
		v4[3] === 100
	) {
		return false;
	}
	return true;
};

export const isTailnetIpv6 = (hostname: string): boolean => {
	const norm = normalizeHostname(hostname);
	const v6 = parseStrictIpv6(norm);
	if (v6 === undefined) return false;
	return v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0;
};

export const isTailnetIp = (
	hostname: string,
	options?: { allowQuad100?: boolean },
): boolean => isTailnetIpv4(hostname, options) || isTailnetIpv6(hostname);

export const isTailnetFqdn = (hostname: string): boolean => {
	const trimmed = hostname.trim();
	if (trimmed.includes("[") || trimmed.includes("]")) return false;
	const norm = normalizeHostname(trimmed);
	if (norm.length === 0 || norm.length > 253) return false;
	const labels = norm.split(".");
	if (labels.length < 3) return false;
	if (
		labels[labels.length - 1] !== "net" ||
		labels[labels.length - 2] !== "ts"
	) {
		return false;
	}
	return labels.every((label) => DNS_LABEL_RE.test(label));
};

export const isTailnetShortName = (
	hostname: string,
	allowedShortNames?: ReadonlySet<string>,
): boolean => {
	const trimmed = hostname.trim();
	if (trimmed.includes("[") || trimmed.includes("]")) return false;
	const norm = normalizeHostname(trimmed);
	if (
		norm.length === 0 ||
		norm === "localhost" ||
		norm.includes(".") ||
		!DNS_LABEL_RE.test(norm)
	) {
		return false;
	}
	if (allowedShortNames === undefined) return true;
	if (allowedShortNames.has(norm)) return true;
	for (const allowed of allowedShortNames) {
		if (normalizeHostname(allowed) === norm) return true;
	}
	return false;
};

export type HostKind =
	| "loopback"
	| "tailnet-quad100"
	| "tailnet-ipv4"
	| "tailnet-ipv6"
	| "tailnet-fqdn"
	| "tailnet-short"
	| "other";

export const classifyHost = (
	hostname: string,
	options?: { allowedTailnetShortNames?: ReadonlySet<string> },
): HostKind => {
	if (isLoopbackHostname(hostname)) return "loopback";
	if (isTailscaleQuad100(hostname)) return "tailnet-quad100";
	if (isTailnetIpv4(hostname)) return "tailnet-ipv4";
	if (isTailnetIpv6(hostname)) return "tailnet-ipv6";
	if (isTailnetFqdn(hostname)) return "tailnet-fqdn";
	if (
		options?.allowedTailnetShortNames !== undefined &&
		isTailnetShortName(hostname, options.allowedTailnetShortNames)
	) {
		return "tailnet-short";
	}
	return "other";
};

export const isTailnetHost = (
	hostname: string,
	options?: { allowedTailnetShortNames?: ReadonlySet<string> },
): boolean => {
	const kind = classifyHost(hostname, options);
	return (
		kind === "tailnet-ipv4" ||
		kind === "tailnet-ipv6" ||
		kind === "tailnet-fqdn" ||
		kind === "tailnet-short"
	);
};

export type TailnetHttpVerdict =
	| { allowed: true; secureCookie: boolean; wireguardOnlyHttp: boolean }
	| { allowed: false; reason: "tailnet_https_required" | "quad100_forbidden" };

export const evaluateTailnetUrlPolicy = (
	url: URL,
	options?: {
		allowTailnetHttp?: boolean;
		allowedTailnetShortNames?: ReadonlySet<string>;
	},
): TailnetHttpVerdict => {
	const kind = classifyHost(url.hostname, {
		allowedTailnetShortNames: options?.allowedTailnetShortNames,
	});
	if (kind === "tailnet-quad100") {
		return { allowed: false, reason: "quad100_forbidden" };
	}
	if (url.protocol === "https:") {
		return { allowed: true, secureCookie: true, wireguardOnlyHttp: false };
	}
	if (kind === "loopback") {
		return { allowed: true, secureCookie: false, wireguardOnlyHttp: false };
	}
	if (
		kind === "tailnet-ipv4" ||
		kind === "tailnet-ipv6" ||
		kind === "tailnet-fqdn" ||
		kind === "tailnet-short"
	) {
		if (options?.allowTailnetHttp === true) {
			return { allowed: true, secureCookie: false, wireguardOnlyHttp: true };
		}
		return { allowed: false, reason: "tailnet_https_required" };
	}
	return { allowed: true, secureCookie: false, wireguardOnlyHttp: false };
};
