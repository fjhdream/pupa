import { isIPv4, isIPv6 } from "node:net";

function normalizeHostnameOnce(raw: string): string {
	let host = raw.trim().toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) {
		host = host.slice(1, -1).trim();
	}
	if (host.includes(":")) {
		const zone = host.indexOf("%");
		if (zone !== -1) host = host.slice(0, zone).trim();
		if (isIPv6(host)) {
			const canonical = new URL(`http://[${host}]`).hostname.slice(1, -1);
			const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
			if (!mapped) return canonical;
			return mapped
				.slice(1)
				.flatMap((pair) => {
					const value = Number.parseInt(pair, 16);
					return [value >> 8, value & 0xff];
				})
				.join(".");
		}
	}
	if (host.length > 1 && host.endsWith(".") && !host.endsWith("..")) {
		const withoutDot = host.slice(0, -1).trim();
		if (!/^\d+(?:\.\d+){3}$/.test(withoutDot)) return withoutDot;
	}
	return host;
}

export const normalizeHostname = (raw: string): string => {
	let host = raw;
	for (;;) {
		const next = normalizeHostnameOnce(host);
		if (next === host) return next;
		host = next;
	}
};

export const isLoopbackHostname = (hostname: string): boolean => {
	const host = normalizeHostname(hostname);
	if (host === "localhost") {
		return !hostname.includes("[") && !hostname.includes("]");
	}
	return host === "::1" || (host.startsWith("127.") && isIPv4(host));
};
