import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { z } from "zod";

const policyPath = new URL(
	"../../../docs/security/tailscale-policy.hujson",
	import.meta.url,
);

const stripHujson = (source: string): string => {
	let out = "";
	let i = 0;
	let inString = false;
	while (i < source.length) {
		const ch = source[i] ?? "";
		const next = source[i + 1] ?? "";
		if (inString) {
			out += ch;
			if (ch === "\\" && i + 1 < source.length) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === '"') inString = false;
			i += 1;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "/" && next === "/") {
			i += 2;
			while (i < source.length && source[i] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (
				i < source.length &&
				!(source[i] === "*" && source[i + 1] === "/")
			) {
				i += 1;
			}
			if (i >= source.length) {
				throw new SyntaxError("Unterminated block comment in HuJSON");
			}
			i += 2;
			continue;
		}
		out += ch;
		i += 1;
	}

	let cleaned = "";
	inString = false;
	for (let j = 0; j < out.length; j += 1) {
		const ch = out[j] ?? "";
		if (inString) {
			cleaned += ch;
			if (ch === "\\" && j + 1 < out.length) {
				cleaned += out[j + 1] ?? "";
				j += 1;
				continue;
			}
			if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			cleaned += ch;
			continue;
		}
		if (ch === ",") {
			let k = j + 1;
			while (k < out.length && /\s/.test(out[k] ?? "")) k += 1;
			const peek = out[k];
			if (peek === "}" || peek === "]") continue;
		}
		cleaned += ch;
	}
	return cleaned;
};

const parseHujson = (source: string): unknown =>
	JSON.parse(stripHujson(source));

const GrantSchema = z.object({
	src: z.array(z.string().min(1)).min(1),
	dst: z.array(z.string().min(1)).min(1),
	ip: z.array(z.string().min(1)).optional(),
	app: z.record(z.string(), z.array(z.unknown())).optional(),
});

const PolicyTestSchema = z.object({
	src: z.string().min(1),
	proto: z.string().min(1).optional(),
	accept: z.array(z.string().min(1)).optional(),
	deny: z.array(z.string().min(1)).optional(),
});

const NodeAttrSchema = z.object({
	target: z.array(z.string().min(1)),
	attr: z.array(z.string().min(1)).optional(),
	app: z.record(z.string(), z.array(z.unknown())).optional(),
});

const PolicySchema = z.object({
	groups: z.record(z.string(), z.array(z.string().min(1))).default({}),
	tagOwners: z.record(z.string(), z.array(z.string().min(1))).default({}),
	grants: z.array(GrantSchema).default([]),
	nodeAttrs: z.array(NodeAttrSchema).optional(),
	tests: z.array(PolicyTestSchema).default([]),
});

type TailscalePolicy = z.infer<typeof PolicySchema>;

const hasFunnelNodeAttr = (policy: TailscalePolicy): boolean =>
	(policy.nodeAttrs ?? []).some((entry) =>
		(entry.attr ?? []).some((attr) => {
			const lower = attr.trim().toLowerCase();
			return lower === "funnel" || lower.startsWith("funnel:");
		}),
	);

const matchesPrincipal = (
	policy: TailscalePolicy,
	principal: string,
	selector: string,
	seen = new Set<string>(),
): boolean => {
	if (selector === "*" || selector === principal) return true;
	if (selector === "autogroup:tagged") return principal.startsWith("tag:");
	if (selector === "autogroup:member") {
		return !principal.startsWith("tag:") && principal.includes("@");
	}
	if (selector.startsWith("group:")) {
		if (seen.has(selector)) return false;
		seen.add(selector);
		const members = policy.groups[selector] ?? [];
		return members.some((member) =>
			matchesPrincipal(policy, principal, member, seen),
		);
	}
	return false;
};

const parsePortSpec = (
	spec: string,
): { proto: string | "*"; minPort: number; maxPort: number } => {
	const trimmed = spec.trim().toLowerCase();
	if (trimmed === "*") {
		return { proto: "*", minPort: 0, maxPort: 65535 };
	}
	const colon = trimmed.indexOf(":");
	const proto = colon === -1 ? "*" : trimmed.slice(0, colon);
	const portPart = colon === -1 ? trimmed : trimmed.slice(colon + 1);
	if (portPart === "*" || (colon === -1 && /^[a-z]+$/.test(portPart))) {
		return {
			proto: colon === -1 ? portPart : proto,
			minPort: 0,
			maxPort: 65535,
		};
	}
	const dash = portPart.indexOf("-");
	if (dash !== -1) {
		const minPort = Number(portPart.slice(0, dash));
		const maxPort = Number(portPart.slice(dash + 1));
		if (
			!Number.isInteger(minPort) ||
			!Number.isInteger(maxPort) ||
			minPort < 0 ||
			maxPort > 65535 ||
			minPort > maxPort
		) {
			throw new Error(`Invalid port range in grant ip spec: ${spec}`);
		}
		return { proto, minPort, maxPort };
	}
	const port = Number(portPart);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`Invalid port in grant ip spec: ${spec}`);
	}
	return { proto, minPort: port, maxPort: port };
};

const parseTestDestination = (entry: string): { dst: string; port: number } => {
	const lastColon = entry.lastIndexOf(":");
	if (lastColon === -1) {
		throw new Error(`Policy test destination must include :port: ${entry}`);
	}
	const dst = entry.slice(0, lastColon);
	const port = Number(entry.slice(lastColon + 1));
	if (dst === "" || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`Invalid policy test destination: ${entry}`);
	}
	return { dst, port };
};

const isAllowedByGrants = (
	policy: TailscalePolicy,
	src: string,
	destination: string,
	proto = "tcp",
): boolean => {
	const { dst, port } = parseTestDestination(destination);
	const wantedProto = proto.toLowerCase();
	for (const grant of policy.grants) {
		const ipRules = grant.ip ?? [];
		if (ipRules.length === 0) continue;
		const srcMatches = grant.src.some((selector) =>
			matchesPrincipal(policy, src, selector),
		);
		if (!srcMatches) continue;
		const dstMatches = grant.dst.some((selector) =>
			matchesPrincipal(policy, dst, selector),
		);
		if (!dstMatches) continue;
		for (const rawRule of ipRules) {
			const rule = parsePortSpec(rawRule);
			const protoMatches = rule.proto === "*" || rule.proto === wantedProto;
			if (protoMatches && port >= rule.minPort && port <= rule.maxPort) {
				return true;
			}
		}
	}
	return false;
};

const evaluatePolicyTests = (policy: TailscalePolicy): string[] => {
	const failures: string[] = [];
	for (const entry of policy.tests) {
		const proto = entry.proto ?? "tcp";
		for (const target of entry.accept ?? []) {
			if (!isAllowedByGrants(policy, entry.src, target, proto)) {
				failures.push(
					`expected ACCEPT for ${entry.src} -> ${target} (${proto})`,
				);
			}
		}
		for (const target of entry.deny ?? []) {
			if (isAllowedByGrants(policy, entry.src, target, proto)) {
				failures.push(`expected DENY for ${entry.src} -> ${target} (${proto})`);
			}
		}
	}
	return failures;
};

test("HuJSON parser strips comments and trailing commas while preserving strings", () => {
	const parsed = parseHujson(`
		// Leading comment
		{
			"url": "https://pupa.tail.ts.net/*not-a-comment*/",
			/* Block comment */
			"list": [
				"a", // trailing item comment
				"b",
			],
		}
	`) as { url: string; list: string[] };
	assert.deepEqual(parsed, {
		url: "https://pupa.tail.ts.net/*not-a-comment*/",
		list: ["a", "b"],
	});
});

test("docs/security/tailscale-policy.hujson is valid least-privilege HuJSON with zero Funnel attrs and all policy tests pass", () => {
	const source = readFileSync(policyPath, "utf8");
	const raw = parseHujson(source);
	const policy = PolicySchema.parse(raw);

	assert.ok(
		(policy.groups["group:pupa-users"] ?? []).includes("alice@example.com"),
		"group:pupa-users must include alice@example.com for policy tests",
	);
	assert.ok(
		Array.isArray(policy.tagOwners["tag:pupa-server"]) &&
			policy.tagOwners["tag:pupa-server"].length > 0,
		"tagOwners must define tag:pupa-server",
	);
	assert.ok(
		Array.isArray(policy.tagOwners["tag:pupa-machine"]) &&
			policy.tagOwners["tag:pupa-machine"].length > 0,
		"tagOwners must define tag:pupa-machine",
	);
	assert.equal(
		hasFunnelNodeAttr(policy),
		false,
		"policy must never enable Tailscale Funnel in nodeAttrs",
	);
	assert.ok(policy.tests.length >= 4, "policy must contain built-in tests");

	const failures = evaluatePolicyTests(policy);
	assert.deepEqual(failures, []);
});

test("policy evaluator catches over-broad grants and forbidden Funnel attributes", () => {
	const policy = PolicySchema.parse(
		parseHujson(readFileSync(policyPath, "utf8")),
	);

	// Lateral movement between machines must fail policy.tests
	const withMachineLateral: TailscalePolicy = {
		...policy,
		grants: [
			...policy.grants,
			{
				src: ["tag:pupa-machine"],
				dst: ["tag:pupa-machine"],
				ip: ["tcp:443"],
			},
		],
	};
	assert.ok(
		evaluatePolicyTests(withMachineLateral).some((msg) =>
			msg.includes("tag:pupa-machine -> tag:pupa-machine:443"),
		),
	);

	// Wildcard port to server must fail SSH/Postgres deny tests
	const withWildcardPort: TailscalePolicy = {
		...policy,
		grants: [
			...policy.grants,
			{
				src: ["tag:pupa-machine"],
				dst: ["tag:pupa-server"],
				ip: ["*"],
			},
		],
	};
	assert.ok(
		evaluatePolicyTests(withWildcardPort).some((msg) =>
			msg.includes("tag:pupa-machine -> tag:pupa-server:5432"),
		),
	);

	// Server initiating outbound connections to machines must fail pull-only tests
	const withServerPush: TailscalePolicy = {
		...policy,
		grants: [
			...policy.grants,
			{
				src: ["tag:pupa-server"],
				dst: ["tag:pupa-machine"],
				ip: ["tcp:8787"],
			},
		],
	};
	assert.ok(
		evaluatePolicyTests(withServerPush).some((msg) =>
			msg.includes("tag:pupa-server -> tag:pupa-machine:8787"),
		),
	);

	// Unlisted user access must fail guest deny tests
	const withWildcardSrc: TailscalePolicy = {
		...policy,
		grants: [
			...policy.grants,
			{
				src: ["*"],
				dst: ["tag:pupa-server"],
				ip: ["tcp:443"],
			},
		],
	};
	assert.ok(
		evaluatePolicyTests(withWildcardSrc).some((msg) =>
			msg.includes("guest@example.com -> tag:pupa-server:443"),
		),
	);

	// Adding Funnel nodeAttrs is detected
	const withFunnel: TailscalePolicy = {
		...policy,
		nodeAttrs: [{ target: ["tag:pupa-server"], attr: ["funnel"] }],
	};
	assert.equal(hasFunnelNodeAttr(withFunnel), true);
});
