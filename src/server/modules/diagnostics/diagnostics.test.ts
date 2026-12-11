import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type DiagnosticFault,
	findLeakedSecrets,
} from "../../../../packages/contract/src/diagnostics/index.ts";
import { TraceId } from "../../../../packages/contract/src/ids.ts";
import { runWithRequestTrace } from "../../../runtime/diagnostics/index.ts";
import { createLogger } from "../../../runtime/log.ts";
import { createServerDiagnostics } from "./index.ts";

const quietLog = createLogger(() => {});

const sampleFault: DiagnosticFault = {
	kind: "http",
	visibility: "ui-visible",
	faultClass: "system",
	route: "/api/deliveries",
	method: "POST",
	httpStatus: 500,
	code: "internal",
	surfaceMessage: "Server error",
	primarySlice: "http",
};

const fakeRooms = {
	activeCount: () => 3,
	recoveries: [],
	graces: [],
};

test("server_runtime contributor exposes safe process metadata and isolates throwing contributors", () => {
	const diag = createServerDiagnostics({
		mode: "local",
		appVersion: "0.1.6-test",
		nodeId: "node_test_01",
		log: quietLog,
		rooms: fakeRooms,
		startedAtMs: Date.now() - 2500,
		env: {},
	});

	diag.hub.registerContributor({
		id: "broken_slice",
		priority: 50,
		collectSync: () => {
			throw new Error("slice crashed");
		},
	});
	diag.hub.registerContributor({
		id: "healthy_slice",
		priority: 40,
		collectSync: () => ({ ok: true }),
	});

	const { redacted } = diag.captureServerFault({ fault: sampleFault });
	assert.equal(redacted.surface, "server");
	assert.equal(redacted.runtime.appVersion, "0.1.6-test");
	assert.equal(redacted.runtime.mode, "local");

	const rt = redacted.slices.server_runtime;
	assert.ok(rt !== undefined);
	assert.equal(rt.nodeId, "node_test_01");
	assert.equal(rt.mode, "local");
	assert.equal(rt.identityMode, "strict");
	assert.equal(typeof rt.uptimeMs, "number");
	assert.ok((rt.uptimeMs as number) >= 2000);
	assert.equal(typeof rt.memoryRssMB, "number");
	assert.ok((rt.memoryRssMB as number) > 0);

	assert.deepEqual(redacted.slices.healthy_slice, { ok: true });
	assert.deepEqual(redacted.contributorErrors, [
		{ id: "broken_slice", reason: "Error: slice crashed" },
	]);
});

test("serverHub redaction barrier strips secrets injected into contributors and events", () => {
	const diag = createServerDiagnostics({
		mode: "local",
		nodeId: "node_redact_01",
		log: quietLog,
		env: {},
	});

	const machineToken = `pmt_${"A".repeat(43)}`;
	const sessionToken = `pss_${"B".repeat(43)}`;
	const dbUrl = "postgres://admin:supersecretpw@db.internal:5432/pupa";
	const apiKey = "sk-ant-api03-verysecretvalue1234567890";

	diag.hub.registerContributor({
		id: "leaky_contributor",
		priority: 50,
		collectSync: () => ({
			authorization: `Bearer ${machineToken}`,
			databaseUrl: dbUrl,
			workspace: "/Users/alice/projects/pupa",
			note: `cookie pupa_session=${sessionToken} key=${apiKey}`,
			email: "alice@company.example",
		}),
	});
	diag.hub.recordEvent({
		level: "error",
		domain: "http",
		event: "db.error",
		fields: {
			dsn: dbUrl,
			header: `Authorization: Bearer ${machineToken}`,
		},
	});

	const { redacted } = diag.captureServerFault({ fault: sampleFault });
	const serialized = JSON.stringify(redacted);

	assert.deepEqual(findLeakedSecrets(serialized), []);
	assert.equal(serialized.includes(machineToken), false);
	assert.equal(serialized.includes(sessionToken), false);
	assert.equal(serialized.includes("supersecretpw"), false);
	assert.equal(serialized.includes(apiKey), false);
	assert.equal(serialized.includes("/Users/alice"), false);
	assert.equal(serialized.includes("alice@company.example"), false);
});

test("shared mode enforces multi-tenant isolation while local mode allows local room inspection", async () => {
	const shared = createServerDiagnostics({
		mode: "shared",
		nodeId: "node_shared_01",
		log: quietLog,
		rooms: fakeRooms,
		env: { PUPA_DIAG_IDENTITY_MODE: "internal-team" },
	});
	const local = createServerDiagnostics({
		mode: "local",
		nodeId: "node_local_01",
		log: quietLog,
		rooms: fakeRooms,
		env: {},
	});

	assert.equal(shared.scope, "shared-admin-only");
	assert.equal(shared.allowsClientPull, false);
	assert.equal(shared.identityMode, "internal-team");

	assert.equal(local.scope, "local-single-tenant");
	assert.equal(local.allowsClientPull, true);
	assert.equal(local.identityMode, "strict");

	const traceId = TraceId.parse("trc_diag_shared_001");
	const sharedCapture = await runWithRequestTrace(
		new Request("http://127.0.0.1/api/deliveries"),
		{ incomingTraceId: traceId, route: "/api/deliveries", method: "POST" },
		async () => shared.captureServerFault({ fault: sampleFault }),
	);
	const localCapture = local.captureServerFault({ fault: sampleFault });

	assert.equal(sharedCapture.redacted.causal.traceId, traceId);
	assert.ok(sharedCapture.redacted.causal.requestId !== undefined);
	assert.equal("local_rooms" in sharedCapture.redacted.slices, false);
	assert.deepEqual(Object.keys(sharedCapture.redacted.slices), [
		"server_runtime",
	]);

	assert.deepEqual(localCapture.redacted.slices.local_rooms, {
		activeRooms: 3,
		pendingRecoveries: 0,
		pendingGraces: 0,
	});
});
