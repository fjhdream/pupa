import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import { createGuard, type GuardInput } from "./guard.ts";

const rfc1123LabelArb = fc
	.oneof(
		fc.stringMatching(/^[a-z0-9]$/),
		fc
			.tuple(
				fc.stringMatching(/^[a-z0-9]$/),
				fc.stringMatching(/^[a-z0-9-]{0,14}$/),
				fc.stringMatching(/^[a-z0-9]$/),
			)
			.map(([first, mid, last]) => `${first}${mid}${last}`),
	)
	.filter((label) => label.length >= 1 && label.length <= 63);

const portArb = fc.integer({ min: 1, max: 65535 });
const optionalPortArb = fc.option(portArb, { nil: undefined });

const loopbackIpv4Arb = fc
	.tuple(
		fc.integer({ min: 0, max: 255 }),
		fc.integer({ min: 0, max: 255 }),
		fc.integer({ min: 0, max: 255 }),
	)
	.map(([b, c, d]) => `127.${b}.${c}.${d}`);

const publicIpv4Arb = fc
	.integer({ min: 1, max: 254 })
	.map((n) => `192.0.2.${n}`);
const publicIpv6Arb = fc
	.integer({ min: 1, max: 0xffff })
	.map((n) => `2001:db8::${n.toString(16)}`);
const publicFqdnArb = rfc1123LabelArb.map((node) => `${node}.example.org`);

const apiPathArb = fc.constantFrom(
	"/api/session",
	"/api/deliveries",
	"/api/machines",
	"/api/machine/heartbeat",
	"/api/machine/workspaces/wsp_0000000000000001/manifest",
	"/",
);

const webPathArb = fc.constantFrom(
	"/api/session",
	"/api/deliveries",
	"/api/machines",
	"/",
);

const req = (overrides: Partial<GuardInput>): GuardInput => ({
	method: "GET",
	path: "/api/session",
	host: "127.0.0.1:8787",
	origin: undefined,
	contentType: undefined,
	...overrides,
});

test("PBT: loopback hosts and origins (IPv4 127/8, localhost, IPv6 ::1, IPv4-mapped) are always allowed", () => {
	const guard = createGuard(undefined);
	const loopbackHostArb = fc.oneof(
		fc.constant("localhost"),
		fc.constant("LOCALHOST."),
		loopbackIpv4Arb,
		fc.constant("[::1]"),
		fc.constant("::1"),
		loopbackIpv4Arb.map((ip) => `[::ffff:${ip}]`),
	);
	fc.assert(
		fc.property(
			loopbackHostArb,
			optionalPortArb,
			apiPathArb,
			(hostBase, port, path) => {
				const host =
					port !== undefined && !hostBase.includes("::")
						? `${hostBase}:${port}`
						: hostBase.startsWith("[") && port !== undefined
							? `${hostBase}:${port}`
							: hostBase;
				assert.equal(guard(req({ host, path })), null);
			},
		),
		pbtOptions("guard.loopback-allowed", { runs: 150 }),
	);
});

test("PBT: DNS, IPv4, mapped IPv4 and IPv6 hosts and origins must match the public URL", () => {
	const defaultGuard = createGuard(undefined);
	fc.assert(
		fc.property(
			publicFqdnArb,
			publicIpv4Arb,
			publicIpv6Arb,
			optionalPortArb,
			fc.boolean(),
			fc.boolean(),
			webPathArb,
			(fqdn, ip4, ip6, port, upper, trailingDot, path) => {
				const suffix = port === undefined ? "" : `:${port}`;
				const dns = `${upper ? fqdn.toUpperCase() : fqdn}${trailingDot ? "." : ""}`;
				for (const [configured, variant] of [
					[fqdn, dns],
					[ip4, ip4],
					[ip4, `[::ffff:${ip4}]`],
					[`[${ip6}]`, `[${ip6}]`],
				] as const) {
					const host = variant + suffix;
					const guard = createGuard(new URL(`https://${configured}`));
					const origin = `https://${host}`;
					assert.equal(guard(req({ host, origin, path })), null);
					assert.equal(defaultGuard(req({ host, path }))?.status, 403);
					assert.equal(defaultGuard(req({ origin, path }))?.status, 403);
					assert.equal(
						guard(req({ host: `${fqdn}.invalid`, path }))?.status,
						403,
					);
					assert.equal(
						guard(req({ host, origin: `https://${fqdn}.invalid`, path }))
							?.status,
						403,
					);
				}
			},
		),
		pbtOptions("guard.public-hosts-and-origins", { runs: 150 }),
	);
});
