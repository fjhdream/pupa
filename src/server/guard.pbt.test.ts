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

const tailnetIpv4Arb = fc
	.tuple(
		fc.integer({ min: 64, max: 127 }),
		fc.integer({ min: 0, max: 255 }),
		fc.integer({ min: 0, max: 255 }),
	)
	.filter(([b, c, d]) => !(b === 100 && c === 100 && d === 100))
	.map(([b, c, d]) => `100.${b}.${c}.${d}`);

const hex16Arb = fc.integer({ min: 0, max: 0xffff }).map((n) => n.toString(16));

const tailnetIpv6Arb = fc
	.tuple(hex16Arb, hex16Arb, hex16Arb, hex16Arb, hex16Arb)
	.map(
		([h3, h4, h5, h6, h7]) => `fd7a:115c:a1e0:${h3}:${h4}:${h5}:${h6}:${h7}`,
	);

const tailnetFqdnArb = fc
	.tuple(rfc1123LabelArb, rfc1123LabelArb)
	.map(([node, tail]) => `${node}.${tail}.ts.net`);

const foreignFqdnArb = fc
	.tuple(
		rfc1123LabelArb,
		fc.constantFrom("example.com", "evil.org", "ts.net.evil.com"),
	)
	.map(([sub, domain]) => `${sub}.${domain}`);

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

test("PBT: Tailnet FQDNs, IPv4, IPv6 (bracketed/unbracketed), and IPv4-mapped forms are allowed iff configured", () => {
	const randomizeCase = (text: string, upper: boolean) =>
		upper ? text.toUpperCase() : text.toLowerCase();

	fc.assert(
		fc.property(
			tailnetFqdnArb,
			tailnetIpv4Arb,
			tailnetIpv6Arb,
			optionalPortArb,
			fc.boolean(),
			fc.boolean(),
			webPathArb,
			(fqdn, ip4, ip6, port, upper, trailingDot, path) => {
				const tailnetGuard = createGuard(new URL(`https://${fqdn}`), {
					allowedHosts: [fqdn, ip4, ip6],
				});
				const defaultGuard = createGuard(undefined);

				const fqdnVariant = `${randomizeCase(fqdn, upper)}${trailingDot ? "." : ""}${port === undefined ? "" : `:${port}`}`;
				const ip4Variant = port === undefined ? ip4 : `${ip4}:${port}`;
				const mappedIp4Variant =
					port === undefined ? `[::ffff:${ip4}]` : `[::ffff:${ip4}]:${port}`;
				const bracketedIp6 =
					port === undefined ? `[${ip6}]` : `[${ip6}]:${port}`;

				for (const host of [
					fqdnVariant,
					ip4Variant,
					mappedIp4Variant,
					bracketedIp6,
					ip6,
				]) {
					assert.equal(
						tailnetGuard(req({ host, path })),
						null,
						`expected Tailnet host ${host} to be allowed`,
					);
					assert.equal(
						defaultGuard(req({ host, path }))?.status,
						403,
						`expected unconfigured Tailnet host ${host} to be rejected`,
					);
				}

				for (const origin of [
					`https://${fqdn}`,
					`http://${ip4Variant}`,
					`https://${bracketedIp6}`,
				]) {
					assert.equal(
						tailnetGuard(req({ host: fqdn, origin, path })),
						null,
						`expected Tailnet origin ${origin} to be allowed`,
					);
					assert.equal(
						defaultGuard(req({ host: "127.0.0.1:8787", origin, path }))?.status,
						403,
						`expected unconfigured Tailnet origin ${origin} to be rejected`,
					);
				}
			},
		),
		pbtOptions("guard.tailnet-hosts-and-origins", { runs: 150 }),
	);
});

test("PBT: Quad100 (100.100.100.100) is always rejected even if configured", () => {
	const quad100HostArb = fc.oneof(
		fc.constant("100.100.100.100"),
		optionalPortArb.map((p) =>
			p === undefined ? "100.100.100.100" : `100.100.100.100:${p}`,
		),
		fc.constant("[::ffff:100.100.100.100]"),
		portArb.map((p) => `[::ffff:100.100.100.100]:${p}`),
		fc.constant("::ffff:100.100.100.100"),
		fc.constant("[::ffff:6464:6464]"),
	);
	const guard = createGuard(new URL("http://100.100.100.100:8787"), {
		allowedHosts: ["100.100.100.100", "::ffff:100.100.100.100"],
	});

	fc.assert(
		fc.property(quad100HostArb, apiPathArb, (quadHost, path) => {
			const hostRes = guard(req({ host: quadHost, path }));
			assert.equal(hostRes?.status, 403);
			assert.equal(hostRes?.code, "forbidden_origin");

			const originBase =
				quadHost.includes(":") && !quadHost.startsWith("[")
					? `[${quadHost}]`
					: quadHost;
			const originRes = guard(
				req({
					host: "127.0.0.1:8787",
					origin: `http://${originBase}`,
					path: "/api/session",
				}),
			);
			assert.equal(originRes?.status, 403);
			assert.equal(originRes?.code, "forbidden_origin");
		}),
		pbtOptions("guard.quad100-always-rejected", { runs: 120 }),
	);
});

test("PBT: foreign hosts and origins are always rejected; configured short names are isolated", () => {
	fc.assert(
		fc.property(
			tailnetFqdnArb,
			foreignFqdnArb,
			rfc1123LabelArb.filter((s) => s !== "localhost"),
			rfc1123LabelArb.filter((s) => s !== "localhost"),
			optionalPortArb,
			webPathArb,
			(allowedFqdn, foreign, shortA, shortB, port, path) => {
				const guard = createGuard(new URL(`https://${allowedFqdn}`), {
					allowedHosts: [allowedFqdn],
					allowTailnetShortNames: new Set([shortA]),
				});

				const foreignHost = port === undefined ? foreign : `${foreign}:${port}`;
				assert.equal(guard(req({ host: foreignHost, path }))?.status, 403);
				assert.equal(
					guard(
						req({
							host: allowedFqdn,
							origin: `https://${foreignHost}`,
							path,
						}),
					)?.status,
					403,
				);

				const shortAHost = port === undefined ? shortA : `${shortA}:${port}`;
				assert.equal(guard(req({ host: shortAHost, path })), null);
				if (shortB !== shortA) {
					const shortBHost = port === undefined ? shortB : `${shortB}:${port}`;
					assert.equal(guard(req({ host: shortBHost, path }))?.status, 403);
				}
			},
		),
		pbtOptions("guard.foreign-and-short-names", { runs: 150 }),
	);
});

test("PBT: any non-empty Tailscale-Funnel-Request header fails closed with 403 across all paths", () => {
	const funnelValueArb = fc
		.oneof(
			fc.constant("?1"),
			fc.constant("1"),
			fc.constant("true"),
			fc.string({ minLength: 1, maxLength: 24 }),
		)
		.filter((v) => v.trim() !== "");

	fc.assert(
		fc.property(
			tailnetFqdnArb,
			funnelValueArb,
			apiPathArb,
			fc.boolean(),
			(fqdn, funnelHeader, path, useLoopback) => {
				const guard = createGuard(new URL(`https://${fqdn}`), {
					allowedHosts: [fqdn],
				});
				const rejection = guard(
					req({
						host: useLoopback ? "127.0.0.1:8787" : fqdn,
						path,
						funnelHeader,
					}),
				);
				assert.equal(rejection?.status, 403);
				assert.equal(rejection?.code, "forbidden_origin");
			},
		),
		pbtOptions("guard.funnel-header-fail-closed", { runs: 150 }),
	);
});
