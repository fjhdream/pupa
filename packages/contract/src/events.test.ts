import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AgentConfig,
	EditionSnapshot,
	EventBody,
	handleFromName,
} from "./events.ts";
import { EditionId, idPrefix, newId } from "./ids.ts";
import {
	antigravityNotInstalled,
	MachineJob,
	MachineProgramsReport,
} from "./machine-api.ts";
import {
	AntigravityPermissions,
	defaultAntigravityPermissions,
	defaultClaudePermissions,
	defaultCodexPermissions,
	defaultCursorPermissions,
	loosensAccess,
	runPermissions,
} from "./permissions.ts";
import {
	AddAgentRequest,
	CreateDeliverableRequest,
	Delivery,
	EditionResponse,
	FinalizeEditionRequest,
	MachinePrograms,
	paths,
	ReopenDeliveryRequest,
	RequestReviewRequest,
} from "./web-api.ts";

test("derives a handle from a display name", () => {
	assert.equal(handleFromName("Claude"), "claude");
	assert.equal(handleFromName("Ana Lima"), "ana-lima");
	assert.equal(handleFromName("  Build Bot 2! "), "build-bot-2");
});

test("finds no handle in a name without latin letters or digits", () => {
	assert.equal(handleFromName("小助手"), null);
	assert.equal(handleFromName(""), null);
});

test("keeps the derived handle within 32 characters", () => {
	assert.equal(handleFromName("a".repeat(40))?.length, 32);
});

test("an agent config accepts codex and cursor only on a machine", () => {
	const machine = {
		kind: "machine" as const,
		machineId: newId.machine(),
		machineName: "laptop",
	};
	assert.equal(
		AgentConfig.safeParse({
			runner: "codex",
			model: "gpt-6.2-sol",
			host: machine,
		}).success,
		true,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "cursor",
			model: "grok-4.7",
			host: machine,
		}).success,
		true,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "codex",
			model: "gpt-6.2-sol",
			host: { kind: "server" },
		}).success,
		false,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "cursor",
			model: "not-a-model",
			host: machine,
		}).success,
		false,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		}).success,
		true,
	);
});

test("adding an agent still accepts a claude payload without a runner", () => {
	const machineId = newId.machine();
	const legacy = AddAgentRequest.safeParse({
		handle: "claude",
		displayName: "Claude",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
	});
	assert.equal(legacy.success, true);
	if (!legacy.success) return;
	assert.equal(legacy.data.runner, "claude-code");

	assert.equal(
		AddAgentRequest.safeParse({
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: { kind: "server" },
		}).success,
		false,
	);
	const placed = AddAgentRequest.safeParse({
		handle: "cursor",
		displayName: "Cursor",
		runner: "cursor",
		model: "composer-2.5",
		host: {
			kind: "machine",
			machineId,
			acceptsRoomCommands: true,
		},
	});
	assert.equal(placed.success, true);
});

test("two agents saved without permissions do not share one allow list", () => {
	const saved = () =>
		AgentConfig.parse({
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		});
	const first = saved();
	const second = saved();
	assert.equal(first.runner, "claude-code");
	assert.equal(second.runner, "claude-code");
	if (first.runner !== "claude-code" || second.runner !== "claude-code") return;
	first.permissions.allowRead.push("/tmp/only-the-first");
	assert.deepEqual(second.permissions.allowRead, []);
});

test("an agent saved before permissions existed still runs with today's flags", () => {
	const parsed = EventBody.parse({
		kind: "member.joined",
		member: {
			id: newId.member(),
			kind: "agent",
			handle: "claude",
			displayName: "Claude",
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				host: { kind: "server" },
			},
		},
	});
	assert.equal(parsed.kind, "member.joined");
	if (parsed.kind !== "member.joined" || parsed.member.kind !== "agent") return;
	assert.deepEqual(parsed.member.agent.permissions, defaultClaudePermissions);
	assert.deepEqual(runPermissions(parsed.member.agent), {
		runner: "claude-code",
		...defaultClaudePermissions,
	});

	const codex = EventBody.parse({
		kind: "member.joined",
		member: {
			id: newId.member(),
			kind: "agent",
			handle: "codex",
			displayName: "Codex",
			agent: {
				runner: "codex",
				model: "gpt-6.2-sol",
				host: {
					kind: "machine",
					machineId: newId.machine(),
					machineName: "laptop",
				},
			},
		},
	});
	assert.equal(codex.kind, "member.joined");
	if (codex.kind !== "member.joined" || codex.member.kind !== "agent") return;
	assert.deepEqual(codex.member.agent.permissions, defaultCodexPermissions);

	const cursor = EventBody.parse({
		kind: "member.joined",
		member: {
			id: newId.member(),
			kind: "agent",
			handle: "cursor",
			displayName: "Cursor",
			agent: {
				runner: "cursor",
				model: "grok-4.7",
				host: {
					kind: "machine",
					machineId: newId.machine(),
					machineName: "laptop",
				},
			},
		},
	});
	assert.equal(cursor.kind, "member.joined");
	if (cursor.kind !== "member.joined" || cursor.member.kind !== "agent") return;
	assert.deepEqual(cursor.member.agent.permissions, defaultCursorPermissions);

	const job = MachineJob.parse({
		runId: newId.run(),
		prompt: "hello",
		systemPrompt: "",
		workspace: {
			id: newId.workspace(),
			backing: { kind: "remote-desk" },
			syncMode: "auto",
			pullBeforeRun: true,
			pushAfterRun: true,
			remoteRevision: 0,
		},
		agent: { runner: "claude-code", model: "claude-haiku-5-5" },
	});
	assert.equal(job.agent.runner, "claude-code");
	if (job.agent.runner !== "claude-code") return;
	assert.deepEqual(job.agent.permissions, defaultClaudePermissions);
});

test("approval prompts that the group cannot answer are not a permission value", () => {
	assert.equal(
		AddAgentRequest.safeParse({
			handle: "claude",
			displayName: "Claude",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: {
				permissionMode: "auto",
				permissionPrompts: "host",
			},
		}).success,
		false,
	);
	assert.equal(
		AddAgentRequest.safeParse({
			handle: "codex",
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: {
				kind: "machine",
				machineId: newId.machine(),
				acceptsRoomCommands: true,
			},
			permissions: { askForApproval: "on-request", sandbox: "read-only" },
		}).success,
		false,
	);
});

test("antigravity stays on a machine, and default and plan are not modes", () => {
	const machine = {
		kind: "machine" as const,
		machineId: newId.machine(),
		machineName: "laptop",
	};
	const placed = AgentConfig.safeParse({
		runner: "antigravity",
		model: "gemini-4-hydrogen",
		host: machine,
	});
	assert.equal(placed.success, true);
	if (!placed.success) return;
	assert.deepEqual(placed.data.permissions, defaultAntigravityPermissions);
	assert.equal(
		AgentConfig.safeParse({
			runner: "antigravity",
			model: "gemini-4-hydrogen",
			host: { kind: "server" },
		}).success,
		false,
	);
	assert.equal(
		AgentConfig.safeParse({
			runner: "claude-code",
			model: "claude-opus-5-5",
			host: { kind: "server" },
			permissions: defaultClaudePermissions,
		}).success,
		true,
	);
	assert.equal(
		AddAgentRequest.safeParse({
			handle: "agy",
			displayName: "Antigravity",
			runner: "antigravity",
			model: "claude-sonnet-5-5",
			host: { kind: "server" },
		}).success,
		false,
	);
	for (const mode of ["default", "plan"]) {
		assert.equal(
			AntigravityPermissions.safeParse({ mode }).success,
			false,
			mode,
		);
	}
	const loose = runPermissions({
		runner: "antigravity",
		permissions: { mode: "accept-edits", dangerouslySkipPermissions: true },
	});
	assert.equal(loosensAccess(loose), true);
	assert.equal(
		loosensAccess(
			runPermissions({
				runner: "antigravity",
				permissions: { mode: "auto", dangerouslySkipPermissions: false },
			}),
		),
		false,
	);
});

test("an old programs report without antigravity still parses", () => {
	const usable = { installed: true, loggedIn: true, hint: null };
	const report = MachineProgramsReport.parse({
		connectionId: newId.machineConnection(),
		programs: {
			"claude-code": usable,
			codex: usable,
			cursor: usable,
		},
	});
	assert.deepEqual(report.programs.antigravity, antigravityNotInstalled());
	assert.equal(report.programs["claude-code"].loggedIn, true);

	const page = MachinePrograms.parse({
		"claude-code": { state: "offline" },
		codex: { state: "offline" },
		cursor: { state: "offline" },
	});
	assert.equal(page.antigravity.state, "not-ready");
	if (page.antigravity.state !== "not-ready") return;
	assert.equal(page.antigravity.installed, false);
	assert.equal(page.antigravity.problem, "missing");
	assert.equal(page.antigravity.hint, antigravityNotInstalled().hint);
});

test("EditionId, EditionSnapshot, edition events, and web-api routes validate cleanly", () => {
	const editionId = newId.edition();
	assert.ok(editionId.startsWith(`${idPrefix.edition}_`));
	assert.equal(EditionId.safeParse(editionId).success, true);
	assert.equal(EditionId.safeParse(newId.artifact()).success, false);

	const memberId = newId.member();
	const deliveryId = newId.delivery();
	const art1 = newId.artifact();

	const snapshot = EditionSnapshot.parse({
		id: editionId,
		number: 1,
		summary: "  Zero-file signoff  ",
		artifactIds: [],
		basedOnEditionId: null,
	});
	assert.equal(snapshot.summary, "Zero-file signoff");
	assert.deepEqual(snapshot.artifactIds, []);

	const reviewReq = EventBody.parse({
		kind: "delivery.review_requested",
		requestedBy: memberId,
		summary: "Ready to review",
	});
	assert.equal(reviewReq.kind, "delivery.review_requested");

	const finalized = EventBody.parse({
		kind: "edition.finalized",
		edition: snapshot,
		finalizedBy: memberId,
		strategy: "manual",
	});
	assert.equal(finalized.kind, "edition.finalized");

	const reopened = EventBody.parse({
		kind: "delivery.reopened",
		reopenedBy: memberId,
		fromEditionId: editionId,
		reason: "Follow-up fix",
	});
	assert.equal(reopened.kind, "delivery.reopened");

	const delivery = Delivery.parse({
		id: deliveryId,
		title: "Ship v3.1",
		brief: "",
		ownerId: memberId,
		createdAt: "2026-12-16T08:00:00.000Z",
		reviewStatus: "final",
		latestEditionNumber: 2,
	});
	assert.equal(delivery.latestEditionNumber, 2);

	const createDeliverable = CreateDeliverableRequest.parse({
		name: "Staging URL",
		source: {
			kind: "link",
			url: "https://staging.pupa.example",
			category: "deploy",
		},
	});
	assert.equal(createDeliverable.lineageKey, undefined);

	const reqReview = RequestReviewRequest.parse({ summary: "Check PR" });
	assert.equal(reqReview.summary, "Check PR");

	const finalizeReq = FinalizeEditionRequest.parse({
		summary: "Edition 1",
		artifactIds: [art1],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [art1],
	});
	assert.equal(finalizeReq.expectedEditionNumber, 0);

	const editionReply = EditionResponse.parse({
		edition: {
			...snapshot,
			finalizedBy: memberId,
			finalizedAt: "2026-12-16T08:05:00.000Z",
			seq: 4,
		},
	});
	assert.equal(editionReply.edition.id, editionId);

	const reopenReq = ReopenDeliveryRequest.parse({
		fromEditionId: editionId,
		reason: "Add regression test",
	});
	assert.equal(reopenReq.fromEditionId, editionId);

	assert.equal(
		paths.createDeliverable(deliveryId),
		`/api/deliveries/${deliveryId}/deliverables`,
	);
	assert.equal(
		paths.requestReview(deliveryId),
		`/api/deliveries/${deliveryId}/review-request`,
	);
	assert.equal(
		paths.finalizeEdition(deliveryId),
		`/api/deliveries/${deliveryId}/editions`,
	);
	assert.equal(
		paths.reopenDelivery(deliveryId),
		`/api/deliveries/${deliveryId}/reopen`,
	);
});
